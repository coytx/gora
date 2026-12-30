/**
 * Crash recovery, retention and lease fencing of durable runs
 * (lib/runs/recovery.ts + registry.ts, server-runtime S14) against a real
 * profile database with fake engines — never a provider. better-sqlite3 is
 * built for Electron's ABI, so run this file with Electron's Node:
 *
 *   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron node_modules/vitest/vitest.mjs \
 *     run src/main/lib/runs/__tests__/recovery.test.ts
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TRPCError } from "@trpc/server"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { UIMessageChunk } from "../../claude/types"
import type { RunEngineContext, RunOutcome, RunRegistry, RunViewerEvent } from "../registry"

type Db = typeof import("../../db")
type RegistryModule = typeof import("../registry")
type RecoveryModule = typeof import("../recovery")
type Repository = typeof import("../../project-orchestrator/repository")

const DAY = 24 * 60 * 60 * 1000
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

function collect() {
  const events: RunViewerEvent[] = []
  let completed = false
  return {
    events,
    get completed() {
      return completed
    },
    viewer: {
      next: (event: RunViewerEvent) => {
        events.push(event)
      },
      complete: () => {
        completed = true
      },
    },
    snapshot: () => events.find((e) => e.type === "snapshot") as Extract<RunViewerEvent, { type: "snapshot" }> | undefined,
    seqs: () => events.filter((e) => e.type === "event").map((e) => (e as { seq: number }).seq),
    types: () =>
      events.filter((e) => e.type === "event").map((e) => (e as { event: UIMessageChunk }).event.type),
  }
}

describe.skipIf(!process.versions.electron)("durable run recovery, retention and fencing", () => {
  let profileRoot: string
  let db: Db
  let registryModule: RegistryModule
  let recovery: RecoveryModule
  let repository: Repository
  let counter = 0
  const T0 = 1_800_000_000_000
  const chatId = "chat-1"
  const subChatId = "sub-chat-1"

  const sqlite = () => db.getSqlite()
  const readRun = (runId: string) =>
    sqlite().prepare("SELECT * FROM runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined
  const readEvents = (runId: string) =>
    (
      sqlite()
        .prepare("SELECT seq, type, payload FROM run_events WHERE run_id = ? ORDER BY seq")
        .all(runId) as Array<{ seq: number; type: string; payload: string }>
    ).map((row) => ({ seq: row.seq, type: row.type, chunk: JSON.parse(row.payload) as UIMessageChunk }))
  const readStreamId = (id = subChatId) =>
    (sqlite().prepare("SELECT stream_id FROM sub_chats WHERE id = ?").get(id) as { stream_id: string | null }).stream_id

  interface FakeRun {
    id?: string
    subChatId?: string
    chatId?: string
    target?: string
    provider?: string
    status: string
    ownerEpoch?: number
    finishedAt?: number | null
    updatedAt?: number
    events?: UIMessageChunk[]
    /** Point `sub_chats.stream_id` at this run (what the registry does for a live run). */
    claimStream?: boolean
  }

  /** A run row as a crashed process would leave it, with its persisted events. */
  function insertRun(input: FakeRun): string {
    counter += 1
    const id = input.id ?? `run-${counter}`
    const sub = input.subChatId ?? subChatId
    const events = input.events ?? []
    const updatedAt = input.updatedAt ?? T0
    sqlite()
      .prepare(
        `INSERT INTO runs (id, client_message_id, request_hash, sub_chat_id, chat_id, target, provider, status, owner_epoch,
                           last_seq, input_json, accepted_at, started_at, finished_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        `msg-${counter}`,
        `hash-${counter}`,
        sub,
        input.chatId ?? chatId,
        input.target ?? "workspace",
        input.provider ?? "claude-code",
        input.status,
        input.ownerEpoch ?? 0,
        events.length,
        JSON.stringify({ runtimeKind: "test", input: { prompt: "p" } }),
        updatedAt,
        input.status === "accepted" ? null : updatedAt,
        input.finishedAt ?? null,
        updatedAt,
        updatedAt,
      )
    const insert = sqlite().prepare(
      "INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    events.forEach((chunk, index) => insert.run(id, index + 1, chunk.type, JSON.stringify(chunk), updatedAt))
    if (input.claimStream ?? ["accepted", "running"].includes(input.status)) {
      sqlite().prepare("UPDATE sub_chats SET stream_id = ? WHERE id = ?").run(id, sub)
    }
    return id
  }

  const toolStarted = (toolCallId: string, toolName: string): UIMessageChunk => ({
    type: "tool-input-available",
    toolCallId,
    toolName,
    input: { command: "rm -rf build" },
  })
  const toolDone = (toolCallId: string): UIMessageChunk => ({ type: "tool-output-available", toolCallId, output: "ok" })

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-runs-recovery-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    registryModule = await import("../registry")
    recovery = await import("../recovery")
    repository = await import("../../project-orchestrator/repository")

    const now = new Date()
    db.getDatabase().insert(db.projects).values({ id: "project-1", name: "P", path: "/tmp/project", createdAt: now, updatedAt: now }).run()
    db.getDatabase().insert(db.chats).values({ id: chatId, name: "C", projectId: "project-1", createdAt: now, updatedAt: now }).run()
    db.getDatabase()
      .insert(db.subChats)
      .values({
        id: subChatId,
        name: "S",
        chatId,
        messages: JSON.stringify([{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }]),
        createdAt: now,
        updatedAt: now,
      })
      .run()
  })

  afterAll(() => {
    db.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    sqlite().prepare("DELETE FROM runs").run()
    sqlite().prepare("DELETE FROM project_tasks").run()
    sqlite().prepare("UPDATE sub_chats SET stream_id = NULL").run()
  })

  // ── recovery ──────────────────────────────────────────────────────────────

  it("a running run with a tool call that never got a result becomes uncertain, naming the tool", () => {
    const runId = insertRun({
      status: "running",
      events: [
        { type: "start" },
        { type: "text-start", id: "t1" },
        toolStarted("toolu_bash_1", "Bash"),
      ],
    })
    expect(readStreamId()).toBe(runId)

    const result = recovery.recoverInterruptedRuns({ db: sqlite(), epoch: 0, now: () => T0 + 1000, log: () => {} })

    expect(result).toMatchObject({ scanned: 1, interrupted: 0, uncertain: 1, skippedNewerEpoch: 0, failed: 0, streamIdsCleared: 1 })
    expect(result.runs[0]).toMatchObject({
      runId,
      status: "uncertain",
      previousStatus: "running",
      danglingToolCalls: [{ toolCallId: "toolu_bash_1", toolName: "Bash", seq: 3 }],
    })
    const row = readRun(runId)!
    expect(row.status).toBe("uncertain")
    expect(row.uncertainty).toContain("Bash")
    expect(row.uncertainty).toContain("toolCallId=toolu_bash_1")
    expect(row.uncertainty).toMatch(/whether the effect completed is unknown/)
    expect(row.error_text).toBe(`${recovery.INTERRUPTED_BY_RESTART}: ${row.uncertainty}`)
    expect(row.finished_at).toBe(T0 + 1000)
    expect(row.last_seq).toBe(5)
    expect(readStreamId()).toBeNull()

    // A viewer attaching later finds a terminal stream: the engine's events, then error + finish.
    const events = readEvents(runId)
    expect(events.map((e) => e.type)).toEqual(["start", "text-start", "tool-input-available", "error", "finish"])
    expect(events[3].chunk).toEqual({ type: "error", errorText: row.error_text })
    expect(events[4]).toMatchObject({ seq: 5, chunk: { type: "finish" } })
  })

  it("a running run whose tool calls all have results, and an accepted run with no events, become interrupted", () => {
    const running = insertRun({
      status: "running",
      events: [{ type: "start" }, toolStarted("toolu_1", "Read"), toolDone("toolu_1"), { type: "text-end", id: "t1" }],
    })
    const subChat2 = insertSubChat("sub-chat-accepted")
    const accepted = insertRun({ status: "accepted", subChatId: subChat2 })

    const result = recovery.recoverInterruptedRuns({ db: sqlite(), epoch: 0, now: () => T0 + 5, log: () => {} })

    expect(result).toMatchObject({ scanned: 2, interrupted: 2, uncertain: 0, streamIdsCleared: 2 })
    for (const runId of [running, accepted]) {
      const row = readRun(runId)!
      expect(row.status).toBe("interrupted")
      expect(row.uncertainty).toBeNull()
      expect(row.error_text).toBe(recovery.INTERRUPTED_BY_RESTART)
      expect(row.finished_at).toBe(T0 + 5)
    }
    expect(readEvents(running).map((e) => e.type)).toEqual([
      "start", "tool-input-available", "tool-output-available", "text-end", "error", "finish",
    ])
    expect(readEvents(accepted).map((e) => [e.seq, e.type])).toEqual([[1, "error"], [2, "finish"]])
    expect(readRun(accepted)!.last_seq).toBe(2)
    expect(readStreamId()).toBeNull()
    expect(readStreamId(subChat2)).toBeNull()
  })

  it("a tool error is a result and a streaming tool input alone is not a started tool", () => {
    const runId = insertRun({
      status: "running",
      events: [
        toolStarted("toolu_err", "Write"),
        { type: "tool-output-error", toolCallId: "toolu_err", errorText: "denied" },
        { type: "tool-input-start", toolCallId: "toolu_streaming", toolName: "Bash" },
        { type: "tool-input-delta", toolCallId: "toolu_streaming", inputTextDelta: "{\"comm" },
      ],
    })
    recovery.recoverInterruptedRuns({ db: sqlite(), epoch: 0, log: () => {} })
    expect(readRun(runId)).toMatchObject({ status: "interrupted", uncertainty: null })
  })

  it("names every dangling tool when several never returned", () => {
    const dangling = recovery.findDanglingToolCalls([
      { seq: 1, type: "tool-input-available", payload: JSON.stringify(toolStarted("a", "Bash")) },
      { seq: 2, type: "tool-input-available", payload: JSON.stringify(toolStarted("b", "Write")) },
      { seq: 3, type: "tool-output-available", payload: JSON.stringify(toolDone("a")) },
      { seq: 4, type: "tool-input-available", payload: JSON.stringify(toolStarted("c", "Edit")) },
      { seq: 5, type: "tool-input-available", payload: "not json" },
    ])
    expect(dangling.map((d) => d.toolCallId)).toEqual(["b", "c"])
    expect(recovery.describeUncertainty(dangling)).toBe(
      "tools Write (toolCallId=b), Edit (toolCallId=c) had no result before the runtime restarted; whether the effect completed is unknown",
    )
  })

  it("leaves terminal runs, and non-terminal runs owned by a newer epoch, alone", () => {
    const completed = insertRun({ status: "completed", finishedAt: T0, events: [{ type: "start" }, { type: "finish" }] })
    const newer = insertRun({ status: "running", ownerEpoch: 5, events: [toolStarted("x", "Bash")] })

    const result = recovery.recoverInterruptedRuns({ db: sqlite(), epoch: 3, log: () => {} })

    expect(result).toMatchObject({ scanned: 1, interrupted: 0, uncertain: 0, skippedNewerEpoch: 1, streamIdsCleared: 0 })
    expect(readRun(completed)).toMatchObject({ status: "completed", last_seq: 2 })
    expect(readEvents(completed)).toHaveLength(2)
    expect(readRun(newer)).toMatchObject({ status: "running", owner_epoch: 5 })
    expect(readStreamId()).toBe(newer)
  })

  it("never starts an engine or a tool: recovery is pure bookkeeping, and runs again as a no-op", () => {
    const start = vi.spyOn(registryModule.RunRegistry.prototype, "start")
    insertRun({ status: "running", events: [toolStarted("toolu_1", "Bash")] })

    // The startup entry reads the open profile database and the lease epoch itself.
    const first = recovery.recoverInterruptedRunsOnStartup({ log: () => {} })
    expect(first).toMatchObject({ scanned: 1, uncertain: 1 })
    const second = recovery.recoverInterruptedRunsOnStartup({ log: () => {} })
    expect(second).toMatchObject({ scanned: 0, interrupted: 0, uncertain: 0 })

    expect(start).not.toHaveBeenCalled()
    expect(new registryModule.RunRegistry({ log: () => {} }).listActive()).toEqual([])
    expect(
      (sqlite().prepare("SELECT COUNT(*) AS c FROM runs WHERE status IN ('accepted', 'running')").get() as { c: number }).c,
    ).toBe(0)
    // No engine module is reachable from the recovery module.
    const source = readFileSync(join(__dirname, "..", "recovery.ts"), "utf8")
    expect(source).not.toMatch(/from "\.\.\/trpc\/routers/)
    expect(source).not.toMatch(/claude-agent-sdk|codex|acp-engine|subagents/)
    start.mockRestore()
  })

  it("attach after recovery returns the terminal snapshot and replays through finish", () => {
    const runId = insertRun({
      status: "running",
      events: [{ type: "start" }, toolStarted("toolu_1", "Bash")],
    })
    recovery.recoverInterruptedRuns({ db: sqlite(), epoch: 0, log: () => {} })

    // A fresh registry (new process): the run is only known from the database.
    const registry = new registryModule.RunRegistry({ log: () => {} })
    const view = collect()
    const attachment = registry.attach(runId, 0, view.viewer)
    expect(attachment.run).toMatchObject({ id: runId, status: "uncertain" })
    expect(view.snapshot()?.run).toMatchObject({
      status: "uncertain",
      uncertainty: expect.stringContaining("Bash (toolCallId=toolu_1)"),
      errorText: expect.stringContaining(recovery.INTERRUPTED_BY_RESTART),
      finishedAt: expect.any(Number),
    })
    expect(view.types()).toEqual(["start", "tool-input-available", "error", "finish"])
    expect(view.seqs()).toEqual([1, 2, 3, 4])
    expect(view.completed).toBe(true)
    expect(registry.get(runId)).toMatchObject({ status: "uncertain" })
    expect(registry.activeForSubChat(subChatId)).toBeNull()

    // Reconnecting with a cursor gets only the synthetic terminal events.
    const resumed = collect()
    registry.attach(runId, 2, resumed.viewer)
    expect(resumed.types()).toEqual(["error", "finish"])
    expect(resumed.completed).toBe(true)
  })

  // ── project orchestrator ──────────────────────────────────────────────────

  it("a project-orchestrator task driven by an interrupted run is parked as needs_input, not re-run", () => {
    const now = new Date(T0)
    const drizzle = db.getDatabase()
    drizzle.insert(db.chats).values({ id: "orchestrator-chat", name: "Project", projectId: "project-1", kind: "project", createdAt: now, updatedAt: now }).run()
    drizzle.insert(db.chats).values({ id: "task-chat", name: "Task", projectId: "project-1", kind: "workspace", parentChatId: "orchestrator-chat", createdAt: now, updatedAt: now }).run()
    drizzle.insert(db.subChats).values({ id: "task-sub-chat", chatId: "task-chat", messages: "[]", createdAt: now, updatedAt: now }).run()
    drizzle.insert(db.chats).values({ id: "done-task-chat", name: "Done", projectId: "project-1", kind: "workspace", parentChatId: "orchestrator-chat", createdAt: now, updatedAt: now }).run()
    drizzle.insert(db.subChats).values({ id: "done-task-sub-chat", chatId: "done-task-chat", messages: "[]", createdAt: now, updatedAt: now }).run()
    const taskBase = {
      projectId: "project-1",
      orchestratorChatId: "orchestrator-chat",
      title: "Implement thing",
      brief: JSON.stringify({ objective: "do it" }),
      provider: "claude-code",
      createdAt: now,
      updatedAt: now,
    }
    drizzle.insert(db.projectTasks).values({ ...taskBase, id: "task-running", taskChatId: "task-chat", taskSubChatId: "task-sub-chat", status: "running", idempotencyKey: "k1", startedAt: now }).run()
    drizzle.insert(db.projectTasks).values({ ...taskBase, id: "task-done", taskChatId: "done-task-chat", taskSubChatId: "done-task-sub-chat", status: "done", idempotencyKey: "k2", finishedAt: now }).run()

    const taskRun = insertRun({ status: "running", subChatId: "task-sub-chat", chatId: "task-chat", target: "project-task", events: [toolStarted("toolu_1", "Bash")] })
    // The orchestrator's own turn is a project-task run too; it drives no task row.
    insertRun({ status: "running", subChatId, chatId, target: "project-task" })

    const result = recovery.recoverInterruptedRuns({ db: sqlite(), epoch: 0, now: () => T0 + 60_000, log: () => {} })

    expect(result.blockedTaskIds).toEqual(["task-running"])
    expect(result.runs.find((r) => r.runId === taskRun)?.blockedTaskIds).toEqual(["task-running"])
    const parked = repository.getTask("task-running")!
    expect(parked.status).toBe(repository.INTERRUPTED_RUN_TASK_STATUS)
    expect(parked.status).toBe("needs_input")
    expect(db.PROJECT_TASK_STATUSES).toContain(parked.status)
    expect(parked.lastError).toContain(recovery.INTERRUPTED_BY_RESTART)
    expect(parked.lastError).toContain("Bash")
    expect(parked.revision).toBe(2)
    expect(parked.finishedAt).toBeNull()
    expect(parked.updatedAt).toBe(Math.floor((T0 + 60_000) / 1000) * 1000)
    expect(repository.getTask("task-done")).toMatchObject({ status: "done", revision: 1, lastError: null })
    // The runner's restart recovery re-queues only running/stalled tasks: nothing to re-run.
    expect(repository.listTasksWithStatus(["running", "stalled"])).toEqual([])
    expect(repository.listTasksWithStatus(["needs_input"]).map((t) => t.id)).toEqual(["task-running"])
    expect(readStreamId("task-sub-chat")).toBeNull()

    sqlite().prepare("DELETE FROM chats WHERE id IN ('orchestrator-chat', 'task-chat', 'done-task-chat')").run()
  })

  it("cancelled tasks stay cancelled through restart recovery, the stall watchdog and every task view", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(T0 + 10_000)
    const { ProjectTaskRunner } = await import("../../project-orchestrator/runner")
    const { getTaskExecutionViews } = await import("../../project-orchestrator/execution-view")
    const { ACTIVE_TASK_STATUSES } = await import("../../project-orchestrator/types")
    const runner = new ProjectTaskRunner({
      startTurn: async () => { throw new Error("no engine in this test") },
      isStreaming: async () => false,
    })
    const now = new Date(T0)
    const drizzle = db.getDatabase()
    drizzle.insert(db.chats).values({ id: "orders-orchestrator", name: "orders", projectId: "project-1", kind: "project", createdAt: now, updatedAt: now }).run()
    const taskBase = {
      projectId: "project-1",
      orchestratorChatId: "orders-orchestrator",
      title: "Task",
      brief: JSON.stringify({ objective: "do it" }),
      provider: "claude-code",
      createdAt: now,
      updatedAt: now,
      startedAt: now,
    }
    for (const [id, status] of [["uncertain", "running"], ["failed", "failed"], ["stalled", "running"]] as const) {
      drizzle.insert(db.chats).values({ id: `chat-${id}`, name: id, projectId: "project-1", kind: "workspace", parentChatId: "orders-orchestrator", createdAt: now, updatedAt: now }).run()
      drizzle.insert(db.subChats).values({ id: `sub-${id}`, chatId: `chat-${id}`, messages: "[]", createdAt: now, updatedAt: now }).run()
      drizzle.insert(db.projectTasks).values({ ...taskBase, id: `task-${id}`, taskChatId: `chat-${id}`, taskSubChatId: `sub-${id}`, status, idempotencyKey: `rt-${id}` }).run()
    }
    // A turn left running by the process that is about to die (recovery → uncertain).
    insertRun({ status: "running", subChatId: "sub-uncertain", chatId: "chat-uncertain", target: "project-task", events: [toolStarted("toolu_rt", "Bash")] })
    // A turn that failed before the cancel ("model unavailable").
    insertRun({ status: "failed", subChatId: "sub-failed", chatId: "chat-failed", target: "project-task", finishedAt: T0 + 1_000 })
    // A live but silent turn the stall watchdog will fail after the cancel.
    let clock = T0 + 10_000
    const registry = new registryModule.RunRegistry({
      log: () => {}, now: () => clock, cancelGraceMs: 10, stallTimeoutMs: 60_000, watchdogIntervalMs: 3_600_000,
    })
    const silent = registry.start({
      clientMessageId: "orders-silent",
      subChatId: "sub-stalled",
      chatId: "chat-stalled",
      target: "project-task" as const,
      provider: "claude-code",
      input: { prompt: "p" },
      userMessage: { id: "orders-silent", role: "user" as const, parts: [{ type: "text", text: "p" }] },
      engine: async () => new Promise<RunOutcome>(() => {}),
    })
    await tick()

    const ids = ["task-uncertain", "task-failed", "task-stalled"]
    for (const id of ids) {
      expect((await runner.cancelTask(id)).status).toBe("cancelled")
    }
    const revisions = Object.fromEntries(ids.map((id) => [id, repository.getTask(id)!.revision]))

    // The watchdog fails the silent turn; restart recovery marks the leftover one uncertain.
    clock += 61_000
    expect(registry.sweepStalled()).toBe(1)
    expect((await registry.whenFinished(silent.runId)).status).toBe("failed")
    const recovered = recovery.recoverInterruptedRuns({ db: sqlite(), epoch: 0, now: () => T0 + 60_000, log: () => {} })
    expect(recovered.runs.map((r) => r.status)).toEqual(["uncertain"])
    expect(recovered.blockedTaskIds).toEqual([])
    // A second pass (watchdog restart, next boot) is a no-op for the tasks too.
    expect(recovery.recoverInterruptedRuns({ db: sqlite(), epoch: 0, now: () => T0 + 120_000, log: () => {} }).blockedTaskIds).toEqual([])

    for (const id of ids) {
      const stored = repository.getTask(id)!
      expect(stored).toMatchObject({ status: "cancelled", revision: revisions[id] })
      expect(stored.finishedAt).not.toBeNull()
    }
    // What overview / tasks / the sidebar counters / the "Tasks · N needs input" strip read.
    const views = getTaskExecutionViews(repository.listTasks("orders-orchestrator", { limit: -1 }))
    expect(views.map((v) => [v.id, v.status]).sort()).toEqual(ids.map((id) => [id, "cancelled"]).sort())
    expect(views.filter((v) => ACTIVE_TASK_STATUSES.includes(v.status))).toEqual([])
    expect(views.filter((v) => v.status === "needs_input" || v.status === "failed" || v.status === "running")).toEqual([])
    expect(repository.listTasksWithStatus([...ACTIVE_TASK_STATUSES])).toEqual([])

    vi.useRealTimers()
    sqlite().prepare("DELETE FROM chats WHERE id IN ('orders-orchestrator', 'chat-uncertain', 'chat-failed', 'chat-stalled')").run()
  })

  // ── retention ─────────────────────────────────────────────────────────────

  it("the retention sweep deletes only the events of old terminal runs, oldest first, in bounded batches", () => {
    const now = T0 + 30 * DAY
    const twoEvents: UIMessageChunk[] = [{ type: "start" }, { type: "finish" }]
    const oldCompleted = insertRun({ status: "completed", finishedAt: now - 8 * DAY, updatedAt: now - 8 * DAY, events: [{ type: "start" }, { type: "text-start", id: "t" }, { type: "finish" }] })
    const olderFailed = insertRun({ status: "failed", finishedAt: now - 9 * DAY, updatedAt: now - 9 * DAY, events: twoEvents })
    const oldUncertain = insertRun({ status: "uncertain", finishedAt: now - 7 * DAY - 1, updatedAt: now - 7 * DAY - 1, events: twoEvents })
    const recentCompleted = insertRun({ status: "completed", finishedAt: now - DAY, updatedAt: now - DAY, events: twoEvents })
    const oldRunning = insertRun({ status: "running", updatedAt: now - 10 * DAY, events: twoEvents, claimStream: false })
    const justInsideWindow = insertRun({ status: "cancelled", finishedAt: now - 7 * DAY, updatedAt: now - 7 * DAY, events: twoEvents })
    const messagesBefore = (sqlite().prepare("SELECT messages FROM sub_chats WHERE id = ?").get(subChatId) as { messages: string }).messages

    const sweep = () => recovery.sweepRunEvents({ db: sqlite(), now: () => now, batchRuns: 1 })
    expect(sweep()).toEqual({ runsSwept: 1, eventsDeleted: 2, more: true })
    expect(readEvents(olderFailed)).toEqual([])
    expect(readEvents(oldCompleted)).toHaveLength(3)
    expect(sweep()).toEqual({ runsSwept: 1, eventsDeleted: 3, more: true })
    expect(readEvents(oldCompleted)).toEqual([])
    expect(sweep()).toEqual({ runsSwept: 1, eventsDeleted: 2, more: false })
    expect(readEvents(oldUncertain)).toEqual([])
    expect(sweep()).toEqual({ runsSwept: 0, eventsDeleted: 0, more: false })

    // Kept: recent terminal runs, anything inside the window and non-terminal rows.
    expect(readEvents(recentCompleted)).toHaveLength(2)
    expect(readEvents(justInsideWindow)).toHaveLength(2)
    expect(readEvents(oldRunning)).toHaveLength(2)
    // Run rows stay (with their final status/uncertainty) and so does the transcript.
    expect((sqlite().prepare("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c).toBe(6)
    expect(readRun(oldUncertain)).toMatchObject({ status: "uncertain" })
    expect((sqlite().prepare("SELECT messages FROM sub_chats WHERE id = ?").get(subChatId) as { messages: string }).messages).toBe(messagesBefore)
  })

  it("a sweep batch is bounded in events: a long run goes over several batches", () => {
    const now = T0 + 30 * DAY
    const chunk: UIMessageChunk = { type: "start" }
    const long = insertRun({ status: "completed", finishedAt: now - 8 * DAY, updatedAt: now - 8 * DAY, events: [chunk, chunk, chunk] })

    const sweep = () => recovery.sweepRunEvents({ db: sqlite(), now: () => now, batchRows: 2 })
    expect(sweep()).toEqual({ runsSwept: 0, eventsDeleted: 2, more: true })
    expect(readEvents(long)).toHaveLength(1)
    expect(sweep()).toEqual({ runsSwept: 1, eventsDeleted: 1, more: false })
    expect(readEvents(long)).toEqual([])
  })

  it("the sweeper runs a pass at startup and stops cleanly", () => {
    const now = T0 + 30 * DAY
    const old = insertRun({ status: "completed", finishedAt: now - 20 * DAY, updatedAt: now - 20 * DAY, events: [{ type: "start" }, { type: "finish" }] })
    const logs: string[] = []
    const stop = recovery.startRunRetentionSweeper({
      sqlite,
      isDatabaseOpen: () => db.isDatabaseOpen(),
      now: () => now,
      intervalMs: 60 * 60 * 1000,
      log: (message) => logs.push(message),
    })
    expect(readEvents(old)).toEqual([])
    expect(readRun(old)).toMatchObject({ status: "completed" })
    expect(logs).toEqual([expect.stringContaining("deleted 2 event(s) of 1 run(s) older than 7d")])
    stop()
    stop() // idempotent
  })

  // ── lease fencing ─────────────────────────────────────────────────────────

  it("records the owner epoch, refuses to start once fenced, and fenced runs stop persisting", async () => {
    let fenced = false
    const registry: RunRegistry = new registryModule.RunRegistry({
      log: () => {},
      ownerEpoch: () => 7,
      isFenced: () => fenced,
    })
    const g = gate()
    const emitResults: boolean[] = []
    const engine = vi.fn(async (run: RunEngineContext): Promise<RunOutcome> => {
      emitResults.push(run.sink.emit({ type: "text-start", id: "t1" }))
      await g.opened
      emitResults.push(run.sink.emit({ type: "text-delta", id: "t1", delta: "after the fence" }))
      return { status: run.signal.aborted ? "cancelled" : "completed" }
    })
    const spec = {
      clientMessageId: "fence-1",
      subChatId,
      chatId,
      target: "workspace" as const,
      provider: "claude-code",
      input: { prompt: "p" },
      userMessage: { id: "fence-1", role: "user" as const, parts: [{ type: "text", text: "p" }] },
      engine,
    }
    const started = registry.start(spec)
    expect(readRun(started.runId)).toMatchObject({ status: "accepted", owner_epoch: 7 })
    await tick()
    expect(readRun(started.runId)).toMatchObject({ status: "running" })
    expect(readEvents(started.runId).map((e) => e.type)).toEqual(["text-start"])
    const view = collect()
    registry.attach(started.runId, 0, view.viewer)

    // The heartbeat found another owner.
    fenced = true
    expect(registry.isFenced()).toBe(true)
    expect(() => registry.start({ ...spec, clientMessageId: "fence-2" })).toThrowError(TRPCError)
    try {
      registry.start({ ...spec, clientMessageId: "fence-2" })
    } catch (error) {
      expect((error as TRPCError).code).toBe("PRECONDITION_FAILED")
    }
    expect(readRun(started.runId) && sqlite().prepare("SELECT COUNT(*) AS c FROM runs").get()).toEqual({ c: 1 })

    expect(registry.fence("lease taken by instance-b")).toBe(1)
    expect(engine.mock.calls[0]![0].signal.aborted).toBe(true)
    g.open()
    const finished = await registry.whenFinished(started.runId)
    expect(finished.status).toBe("cancelled")
    expect(emitResults).toEqual([true, false])
    // Nothing was written after the fence: the row is the new owner's to reconcile…
    expect(readRun(started.runId)).toMatchObject({ status: "running", last_seq: 1 })
    expect(readEvents(started.runId).map((e) => e.type)).toEqual(["text-start"])
    expect(readStreamId()).toBe(started.runId)
    // …while the viewers of this process still saw it end.
    expect(view.types()).toEqual(["text-start", "finish"])
    expect(view.completed).toBe(true)
    expect(registry.isActive(subChatId)).toBe(false)

    // The new owner (epoch 8) reconciles what the fenced runtime left.
    const result = recovery.recoverInterruptedRuns({ db: sqlite(), epoch: 8, log: () => {} })
    expect(result).toMatchObject({ scanned: 1, interrupted: 1 })
    expect(readRun(started.runId)).toMatchObject({ status: "interrupted", owner_epoch: 7 })
    expect(readStreamId()).toBeNull()
  })

  it("without a lease the owner epoch defaults to 0 and nothing is fenced (local behaviour)", async () => {
    const registry = new registryModule.RunRegistry({ log: () => {} })
    expect(registry.isFenced()).toBe(false)
    const started = registry.start({
      clientMessageId: "local-1",
      subChatId,
      chatId,
      target: "workspace",
      provider: "claude-code",
      input: { prompt: "p" },
      userMessage: null,
      engine: async () => ({ status: "completed" }),
    })
    expect(readRun(started.runId)).toMatchObject({ owner_epoch: 0 })
    await registry.whenFinished(started.runId)
    expect(readRun(started.runId)).toMatchObject({ status: "completed" })
  })

  function insertSubChat(id: string): string {
    const now = new Date()
    db.getDatabase().insert(db.subChats).values({ id, chatId, messages: "[]", createdAt: now, updatedAt: now }).run()
    return id
  }
})
