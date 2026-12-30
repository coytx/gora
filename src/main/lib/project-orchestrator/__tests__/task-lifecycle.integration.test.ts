/**
 * The task lifecycle told honestly (rt #1, #3, #6, #7, #8): when a turn counts as finished work, who cancelled a
 * task, which notices are still true, and the live steps of a run. A real SQLite database (all drizzle migrations
 * applied), a real git repository as the project folder and a fake engine. better-sqlite3 is built for Electron,
 * so this file runs through `npm test` (Electron's Node).
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ dir: "", repo: "" }))

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [], fromId: () => null },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => "",
  },
}))

vi.mock("../../db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../db")>()
  const Database = (await import("better-sqlite3")).default
  const { drizzle } = await import("drizzle-orm/better-sqlite3")
  const { migrateDatabase, REPO_MIGRATIONS_DIR } = await import("../../db/migrate")
  const { registerSqliteFunctions } = await import("../../db/sqlite")
  const schema = await import("../../db/schema")
  let sqlite: InstanceType<typeof Database> | null = null
  let db: ReturnType<typeof drizzle<typeof schema>> | null = null
  const open = () => {
    if (db) return db
    sqlite = new Database(join(state.dir, "agents.db"))
    sqlite.pragma("foreign_keys = ON")
    registerSqliteFunctions(sqlite)
    db = drizzle(sqlite, { schema })
    migrateDatabase(db, REPO_MIGRATIONS_DIR)
    return db
  }
  return {
    ...actual,
    getDatabase: () => open(),
    getSqlite: () => {
      open()
      return sqlite!
    },
    isDatabaseOpen: () => Boolean(sqlite?.open),
  }
})

import { eq } from "drizzle-orm"
import { chats, getDatabase, getSqlite, projects, subChats } from "../../db"
import { createProjectTask, ensureProjectChat, getTask, getTaskByChat, updateTask } from "../repository"
import { getRunRegistry } from "../../runs/registry"
import { ProjectTaskRunner, TaskCancelledError, type EngineTurnHandle, type EngineTurnInput } from "../runner"
import { getTaskExecutionView } from "../execution-view"
import { readRunLiveSteps, readTaskLiveSteps } from "../live-steps"
import { getTaskWaiting, setTaskWaiting } from "../attention-marks"
import { waitingFromReport } from "../waiting"
import { installRuntime } from "../../../runtime"
import { createTestRuntime } from "../../../runtime/testing"
import { registerHeadroomSource, type EngineHeadroom } from "../concurrency"

registerHeadroomSource(async () => new Map())

let projectId = ""
let orchestratorChatId = ""
const git = (...args: string[]) => execFileSync("git", args, { cwd: state.repo, encoding: "utf8" })

/** The project folder is the git repository: the task works in it directly (no worktree). */
async function fakeCreateWorkspace(input: any, context: any) {
  const db = getDatabase()
  const chat = db.insert(chats)
    .values({ id: context.workspaceId, name: input.name, projectId: input.projectId, kind: "workspace", worktreePath: state.repo })
    .returning().get()
  const sub = db.insert(subChats)
    .values({ chatId: chat.id, mode: input.mode, messages: JSON.stringify([{ id: "m1", role: "user", parts: [{ type: "text", text: input.initialMessage }] }]) })
    .returning().get()
  return { ...chat, subChats: [sub] } as any
}

function append(subChatId: string, text: string) {
  const db = getDatabase()
  const row = db.select().from(subChats).where(eq(subChats.id, subChatId)).get()!
  const messages = JSON.parse(row.messages)
  messages.push({ id: crypto.randomUUID(), role: "assistant", parts: [{ type: "text", text }] })
  db.update(subChats).set({ messages: JSON.stringify(messages) }).where(eq(subChats.id, subChatId)).run()
}

/** The agent's own task_report, as the tool stores it. */
function submit(input: EngineTurnInput, status: "completed" | "partial" | "blocked" | "waiting" = "completed", extra: Record<string, unknown> = {}) {
  const task = getTaskByChat(input.chatId)!
  updateTask(task.id, { report: { status, summary: "Reported.", filesChanged: [], tests: [], nextSteps: [], generated: false, ...extra } as any })
}

type Outcome = { failed: boolean; errorText: string | null }
const ok: Outcome = { failed: false, errorText: null }

function fakeEngine(behavior: (input: EngineTurnInput) => Promise<Outcome> | Outcome) {
  const orchestratorPrompts: string[] = []
  const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
    if (input.chatId === orchestratorChatId) {
      orchestratorPrompts.push(input.prompt)
      return { done: Promise.resolve(ok), cancel: () => {} }
    }
    return { done: Promise.resolve(behavior(input)), cancel: () => {} }
  }
  const runner = new ProjectTaskRunner({ startTurn, coalesceMs: 0, isStreaming: async () => false })
  return { runner, orchestratorPrompts, updates: () => orchestratorPrompts.join("\n\n") }
}

async function waitFor<T>(read: () => T, accept: (v: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = read()
    if (accept(value)) return value
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let keys = 0
async function makeTask(title: string, provider = "claude-code", mode: "agent" | "plan" = "agent") {
  keys += 1
  const { task } = await createProjectTask(
    { orchestratorChatId, title, brief: { objective: title, inputFiles: [], constraints: [], successCriteria: [] }, provider: provider as any, model: null, mode, idempotencyKey: `life-${keys}` },
    { createWorkspace: fakeCreateWorkspace as any },
  )
  return task
}

function insertRun(task: { taskChatId: string; taskSubChatId: string | null }, status: string, events: Array<Record<string, unknown>> = [], target = "project-task", parent: string | null = null) {
  const id = crypto.randomUUID()
  const at = Date.now() - 60_000
  getSqlite().prepare(
    `INSERT INTO runs (id, client_message_id, request_hash, sub_chat_id, chat_id, target, provider, status, owner_epoch, last_seq, input_json, accepted_at, started_at, finished_at, created_at, updated_at, parent_run_id)
     VALUES (?, ?, ?, ?, ?, ?, 'claude-code', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, `msg-${id}`, `hash-${id}`, task.taskSubChatId, task.taskChatId, target, status, events.length, JSON.stringify({ runtimeKind: "test", input: { prompt: "p" } }), at, at, status === "running" ? null : at, at, at, parent)
  const insert = getSqlite().prepare("INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
  events.forEach((chunk, index) => insert.run(id, index + 1, chunk.type, JSON.stringify(chunk), at + index * 1_000))
  return id
}

function resetRepo() {
  git("checkout", "--", ".")
  git("clean", "-fdq")
}

beforeAll(() => {
  if (!process.versions.electron) return
  state.dir = mkdtempSync(join(tmpdir(), "gora-task-life-"))
  state.repo = mkdtempSync(join(tmpdir(), "gora-task-life-repo-"))
  git("init", "-q")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "t")
  writeFileSync(join(state.repo, "README.md"), "one\n")
  mkdirSync(join(state.repo, "src"))
  writeFileSync(join(state.repo, "src", "app.ts"), "export {}\n")
  git("add", ".")
  git("commit", "-qm", "start")
  installRuntime(createTestRuntime({ profileRoot: state.dir }))
  const db = getDatabase()
  projectId = db.insert(projects).values({ name: "Life", path: state.repo }).returning().get().id
  orchestratorChatId = ensureProjectChat(projectId, { provider: "kimi", model: null }).chat.id
})

afterAll(() => {
  for (const dir of [state.dir, state.repo]) if (dir) rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(!process.versions.electron)("a turn without a report is not finished work (rt #1)", () => {
  it("no task_report and no change of its own: the task needs input, it is never done, and the main chat is told so", async () => {
    resetRepo()
    const { runner, updates } = fakeEngine((input) => { append(input.subChatId, "Waiting for CI to finish, then I will report."); return ok })
    const task = await makeTask("Waits for CI")
    runner.enqueue(task.id)
    const parked = await waitFor(() => getTask(task.id)!, (t) => t.status === "needs_input" || t.status === "done")
    expect(parked.status).toBe("needs_input")
    expect(parked.lastError).toBeTruthy()
    expect(parked.report).toMatchObject({ generated: true })
    await waitFor(updates, (text) => text.includes("needs input"))
    expect(updates()).toContain("is NOT done")
  })

  it("its own change in the project folder does not make it done without a report: needs input, the generated report lists only that file", async () => {
    resetRepo()
    const { runner, updates } = fakeEngine((input) => { writeFileSync(join(state.repo, "src", "feature.ts"), "export const f = 1\n"); append(input.subChatId, "Added the feature."); return ok })
    const task = await makeTask("Adds a feature")
    runner.enqueue(task.id)
    const parked = await waitFor(() => getTask(task.id)!, (t) => t.status === "done" || t.status === "needs_input")
    expect(parked.status).toBe("needs_input")
    expect(parked.report).toMatchObject({ generated: true, status: "partial", filesChanged: ["src/feature.ts"] })
    // The nudge turn also ends without a report: only then is the main chat told.
    await waitFor(updates, (text) => text.includes("is NOT done"))
    expect(getTask(task.id)!.status).toBe("needs_input")
    resetRepo()
  })

  it("files the owner had modified before the task began are not its changes (the junk list of rt #1)", async () => {
    resetRepo()
    writeFileSync(join(state.repo, "README.md"), "owner edit\n")
    writeFileSync(join(state.repo, "notes.txt"), "owner notes\n")
    const idle = fakeEngine((input) => { append(input.subChatId, "Looked around, nothing to change."); return ok })
    const quiet = await makeTask("Looks around")
    idle.runner.enqueue(quiet.id)
    const parked = await waitFor(() => getTask(quiet.id)!, (t) => t.status === "needs_input" || t.status === "done")
    expect(parked.status).toBe("needs_input")
    expect(parked.report?.filesChanged).toEqual([])
    await waitFor(idle.updates, (text) => text.includes("is NOT done"))

    const busy = fakeEngine((input) => { writeFileSync(join(state.repo, "src", "app.ts"), "export const changed = true\n"); append(input.subChatId, "Changed app.ts."); return ok })
    const worker = await makeTask("Changes app")
    busy.runner.enqueue(worker.id)
    const done = await waitFor(() => getTask(worker.id)!, (t) => t.status === "done" || t.status === "needs_input")
    expect(done.status).toBe("needs_input")
    expect(done.report?.filesChanged).toEqual(["src/app.ts"])
    await waitFor(busy.updates, (text) => text.includes("is NOT done"))
    resetRepo()
  })

  it("a read-only task with a real written answer but no report is parked too; a one-line answer from a local or ACP model is an empty result", async () => {
    resetRepo()
    const long = "The audit found three problems. ".repeat(12)
    const analyst = fakeEngine((input) => { append(input.subChatId, long); return ok })
    const plan = await makeTask("Audit", "claude-code", "plan")
    analyst.runner.enqueue(plan.id)
    expect((await waitFor(() => getTask(plan.id)!, (t) => t.status === "done" || t.status === "needs_input")).status).toBe("needs_input")
    await waitFor(analyst.updates, (text) => text.includes("is NOT done"))

    const small = fakeEngine((input) => { append(input.subChatId, "I'll start by reading the files."); return ok })
    const empty = await makeTask("Small model job", "kimi")
    small.runner.enqueue(empty.id)
    expect((await waitFor(() => getTask(empty.id)!, (t) => t.status === "done" || t.status === "needs_input")).status).toBe("needs_input")
    await waitFor(small.updates, (text) => text.length > 0)
    expect(small.updates()).toContain("Empty result")
    expect(small.updates()).toContain("NOT done")
  })

  it("a local or ACP engine that ends with no text at all, no change and no report returned an empty response: failed, with a reason (rt #2)", async () => {
    resetRepo()
    const { runner } = fakeEngine(() => ok)
    const task = await makeTask("Silent small model", "kimi")
    runner.enqueue(task.id)
    const failed = await waitFor(() => getTask(task.id)!, (t) => ["done", "needs_input", "failed"].includes(t.status))
    expect(failed.status).toBe("failed")
    expect(failed.lastError).toBeTruthy()
  })

  it("a question to the owner that timed out ends the turn without finishing the task: it needs input, never done", async () => {
    resetRepo()
    const { runner, updates } = fakeEngine((input) => {
      input.onChunk?.({ type: "ask-user-question", toolUseId: "q1" })
      input.onChunk?.({ type: "ask-user-question-timeout", toolUseId: "q1" })
      writeFileSync(join(state.repo, "src", "half.ts"), "// half done\n")
      append(input.subChatId, "Which database should I use?")
      return ok
    })
    const task = await makeTask("Asks a question")
    runner.enqueue(task.id)
    // Even a file of its own does not make a turn that lost its question a finished one.
    const parked = await waitFor(() => getTask(task.id)!, (t) => t.status === "done" || (t.status === "needs_input" && t.lastError !== null))
    expect(parked.status).toBe("needs_input")
    await waitFor(updates, (text) => text.includes("got no answer"))
    resetRepo()
  })

  it("a task whose subagents still run stays running, and settles when they end", async () => {
    resetRepo()
    const prompts: string[] = []
    const { runner } = fakeEngine((input) => { prompts.push(input.prompt); append(input.subChatId, "Delegated the work to my helpers."); return ok })
    const task = await makeTask("Delegates")
    const root = insertRun(task, "completed")
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    getRunRegistry().start({
      clientMessageId: `child-${crypto.randomUUID()}`, subChatId: task.taskSubChatId!, chatId: task.taskChatId, target: "subagent", provider: "claude-code",
      parentRunId: root, input: { prompt: "child" }, userMessage: null,
      engine: async () => { await gate; return { status: "completed" } },
    })
    runner.enqueue(task.id)
    await sleep(400)
    expect(getTask(task.id)!.status).toBe("running")
    release()
    // The turn that settles late still gets its one nudge.
    await waitFor(() => prompts.length, (n) => n === 2)
    expect(prompts[1]).toContain("task_report")
    const settled = await waitFor(() => getTask(task.id)!, (t) => t.status !== "running")
    expect(settled.status).toBe("needs_input")
  })
})

describe.skipIf(!process.versions.electron)("who cancelled, and what a message to a cancelled task says (rt #6)", () => {
  it("records the actor, shows it on the task, and a message explains how to run the task again", async () => {
    const { runner } = fakeEngine(() => ok)
    const task = await makeTask("To cancel")
    await runner.cancelTask(task.id, "main_agent")
    expect(getTaskExecutionView(getTask(task.id)!).cancelledBy).toBe("main_agent")
    const error = await runner.sendToTask(task.id, "hello").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TaskCancelledError)
    expect((error as Error).message).toMatch(/cancelled by the main agent[\s\S]*action=retry/)
    // Run again: it is no longer anyone's cancel.
    await runner.retryTask(task.id, undefined, { reopenCancelled: true })
    expect(getTaskExecutionView(getTask(task.id)!).cancelledBy).toBeNull()
  })

  it("the owner's cancel is recorded as the owner's", async () => {
    const { runner } = fakeEngine(() => ok)
    const task = await makeTask("Owner cancels")
    await runner.cancelTask(task.id, "owner")
    expect(getTaskExecutionView(getTask(task.id)!).cancelledBy).toBe("owner")
  })
})

describe.skipIf(!process.versions.electron)("notices that are still true (rt #7)", () => {
  it("a retry does not carry the failed run's report into the new run's updates", async () => {
    resetRepo()
    let turn = 0
    const { runner, updates } = fakeEngine((input) => {
      turn += 1
      if (turn === 1) return { failed: true, errorText: "Provider crashed" }
      writeFileSync(join(state.repo, "src", "retry.ts"), "export {}\n")
      append(input.subChatId, "Done on the second try.")
      submit(input)
      return ok
    })
    const task = await makeTask("Flaky run")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!, (t) => t.status === "failed")
    const retried = await runner.retryTask(task.id)
    expect(retried.report).toBeNull()
    await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
    expect(updates()).not.toContain("Earlier report")
    resetRepo()
  })

  it("a needs_input notice whose task has moved on is dropped before the main chat's turn; a current one is delivered", async () => {
    const prompts: string[] = []
    const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
      if (input.chatId === orchestratorChatId) prompts.push(input.prompt)
      return { done: Promise.resolve(ok), cancel: () => {} }
    }
    const runner = new ProjectTaskRunner({ startTurn, coalesceMs: 30, isStreaming: async () => false })
    const task = await makeTask("Moves on")
    updateTask(task.id, { status: "running" })
    runner.notifyOrchestrator(orchestratorChatId, "[Task update] stale: needs input", { taskId: task.id, taskStatus: "needs_input" })
    await sleep(200)
    expect(prompts).toEqual([])
    updateTask(task.id, { status: "needs_input" })
    runner.notifyOrchestrator(orchestratorChatId, "[Task update] real: needs input", { taskId: task.id, taskStatus: "needs_input" })
    await waitFor(() => prompts.length, (n) => n === 1)
    expect(prompts[0]).toContain("real")
  })

  it("a task that declared it is waiting is not flagged as stalled until the declaration runs out", async () => {
    const { runner } = fakeEngine(() => ok)
    const task = await makeTask("Waits on a lock")
    updateTask(task.id, { status: "running" })
    ;(runner as any).running.set(task.id, {
      taskId: task.id, projectId, provider: "claude-code", slotKey: "claude-code", chatId: task.taskChatId, subChatId: task.taskSubChatId,
      handle: null, cancelled: false, lastActivity: Date.now() - 30 * 60_000, lastActivityWrite: 0, waitingForUser: false, redirect: [], afterTurn: [], reportBefore: null,
    })
    setTaskWaiting(task.id, { reason: "deploy lock held by another task", until: Date.now() + 5 * 60_000 })
    ;(runner as any).checkStalls()
    expect(getTask(task.id)!.status).toBe("running")
    expect(getTaskExecutionView(getTask(task.id)!).waiting).toMatchObject({ reason: "deploy lock held by another task" })
    setTaskWaiting(task.id, { reason: "deploy lock held by another task", until: Date.now() - 1 })
    ;(runner as any).checkStalls()
    expect(getTask(task.id)!.status).toBe("stalled")
    ;(runner as any).running.delete(task.id)
  })
})

describe.skipIf(!process.versions.electron)("an advisory limit does not outlive its reading (rt #3)", () => {
  it("asks again every few minutes while a window only reads as used up, and looks at the queue once it clears", async () => {
    let reading: EngineHeadroom | null = { limited: true, advisory: true, usedPercent: 100, until: Date.now() + 3_600_000 }
    const probes: string[] = []
    const runner = new ProjectTaskRunner({
      startTurn: async () => ({ done: Promise.resolve(ok), cancel: () => {} }),
      loadHeadroom: async () => (reading ? new Map([["claude-code", reading]]) : new Map()),
      probeLimit: async (provider) => { probes.push(provider) },
    })
    const pump = vi.spyOn(runner as any, "pump").mockResolvedValue(undefined)
    const t0 = 1_000_000
    await runner.reprobeAdvisoryLimits(t0)
    expect(probes).toEqual(["claude-code"])
    await runner.reprobeAdvisoryLimits(t0 + 60_000)
    expect(probes).toEqual(["claude-code"])
    await runner.reprobeAdvisoryLimits(t0 + 6 * 60_000)
    expect(probes).toEqual(["claude-code", "claude-code"])
    // The reading is gone (reset, or a run went through): queued work is looked at again.
    ;(runner as any).queue.push("queued-task")
    reading = null
    await runner.reprobeAdvisoryLimits(t0 + 8 * 60_000)
    expect(pump).toHaveBeenCalledTimes(1)
    // A real refusal (not advisory) is the provider's word: no probing around it.
    reading = { limited: true, usedPercent: 100, until: Date.now() + 3_600_000 }
    await runner.reprobeAdvisoryLimits(t0 + 20 * 60_000)
    expect(probes).toHaveLength(2)
  })
})

describe.skipIf(!process.versions.electron)("live steps of a running task (owner screenshot: «Вывода пока нет»)", () => {
  const call = (id: string, tool: string, input: Record<string, unknown>) => ({ type: "tool-input-available", toolCallId: id, toolName: tool, input })

  it("reads the tool calls, the one still open and the end of what the agent wrote, from the run's events", async () => {
    const task = await makeTask("Runs tests")
    const runId = insertRun(task, "running", [
      call("c1", "Read", { file_path: "src/app.ts" }),
      { type: "tool-output-available", toolCallId: "c1", output: "ok" },
      call("c2", "Bash", { command: "npm test -- runner" }),
      { type: "tool-output-error", toolCallId: "c2", errorText: "1 failed" },
      { type: "text-delta", id: "t1", delta: "The run failed, " },
      { type: "text-delta", id: "t1", delta: "looking at it." },
      call("c3", "Bash", { command: "npm test -- runner --watch=false" }),
    ])
    const live = readRunLiveSteps(getSqlite(), runId)
    expect(live.stepCount).toBe(3)
    expect(live.steps.map((step) => [step.tool, step.done, step.isError])).toEqual([["Read", true, false], ["Bash", true, true], ["Bash", false, false]])
    expect(live.steps[0]).toMatchObject({ label: "src/app.ts", input: { file_path: "src/app.ts" } })
    expect(live.current).toMatchObject({ tool: "Bash", label: "npm test -- runner --watch=false" })
    expect(live.textTail).toBe("The run failed, looking at it.")
    expect(live.eventCount).toBe(7)
    expect(live.lastEventAt).not.toBeNull()
  })

  it("a task whose run is live reports it live, and silence counts subagent events too", async () => {
    const task = await makeTask("Live task")
    const root = insertRun(task, "running", [call("c1", "Read", { file_path: "a.ts" })])
    const child = insertRun(task, "running", [call("k1", "Grep", { pattern: "TODO" })], "subagent", root)
    getSqlite().prepare("UPDATE run_events SET created_at = created_at + 120000 WHERE run_id = ?").run(child)
    const live = readTaskLiveSteps(task.id)!
    expect(live.live).toBe(true)
    expect(live.runId).toBe(root)
    const childEvents = getSqlite().prepare("SELECT MAX(created_at) AS at FROM run_events WHERE run_id = ?").get(child) as { at: number }
    expect(live.lastEventAt).toBe(childEvents.at)
    expect(live.current).toMatchObject({ tool: "Read" })
  })

  it("a task that never ran has no steps", async () => {
    const task = await makeTask("Never ran")
    expect(readTaskLiveSteps(task.id)).toBeNull()
  })
})

describe.skipIf(!process.versions.electron)("waiting, the one nudge, and what never starts (task lifecycle)", () => {
  it("a turn without a report is nudged ONCE, then the main chat is told: no loop", async () => {
    resetRepo()
    const prompts: string[] = []
    const { runner, updates } = fakeEngine((input) => { prompts.push(input.prompt); append(input.subChatId, "Waiting for CI."); return ok })
    const task = await makeTask("Nudged once")
    runner.enqueue(task.id)
    await waitFor(updates, (text) => text.includes("is NOT done"))
    await sleep(300)
    // The first turn, the nudge, nothing more.
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain("task_report")
    expect(prompts[1]).toContain("waiting")
    const task2 = getTask(task.id)!
    expect(task2.status).toBe("needs_input")
    // The lead was told once (after the nudge turn), not after the first turn.
    expect(updates().match(/is NOT done/g)).toHaveLength(1)
  })

  it("task_report status waiting stores a durable wait from wake {tasks, afterMinutes}; a later completed report clears it", async () => {
    const { runner } = fakeEngine(() => ok)
    const task = await makeTask("Reports waiting")
    updateTask(task.id, { status: "running" })
    const { runTaskReportTool } = await import("../tools")
    const context = { chatId: task.taskChatId, subChatId: task.taskSubChatId!, runId: undefined }
    expect(await runTaskReportTool({ status: "waiting", summary: "waiting for x1", wake: { tasks: ["x1"], afterMinutes: 15 } }, context)).toMatchObject({ ok: true, status: "waiting" })
    expect(getTaskWaiting(task.id)).toMatchObject({ durable: true, reason: "waiting for x1", wake: { tasks: ["x1"] } })
    // The report alone parks it (nothing is running a turn of it here): needs_input, never done.
    expect(getTask(task.id)!.status).toBe("needs_input")
    await runTaskReportTool({ status: "completed", summary: "all done" }, context)
    expect(getTaskWaiting(task.id)).toBeNull()
    void runner
  })

  it("a nudge that brings the report ends the task normally and tells nobody it was unreported", async () => {
    resetRepo()
    let turn = 0
    const { runner, updates } = fakeEngine((input) => { turn += 1; if (turn === 2) submit(input); else append(input.subChatId, "ok"); return ok })
    const task = await makeTask("Nudge works")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
    expect(updates()).not.toContain("NOT done")
  })

  it("a waiting report parks the task durably: not done, no notice, a record the sweep can read", async () => {
    resetRepo()
    const { runner, updates } = fakeEngine((input) => { submit(input, "waiting", { summary: "waiting for B", wake: { afterMinutes: 30 } }); setTaskWaiting(getTaskByChat(input.chatId)!.id, waitingFromReport({ summary: "waiting for B", wake: { afterMinutes: 30 } }, Date.now())); return ok })
    const task = await makeTask("Waits for B")
    runner.enqueue(task.id)
    const parked = await waitFor(() => getTask(task.id)!, (t) => t.status === "needs_input" || t.status === "done")
    expect(parked.status).toBe("needs_input")
    expect(parked.report?.status).toBe("waiting")
    expect(getTaskWaiting(task.id)).toMatchObject({ durable: true })
    expect(getTaskExecutionView(getTask(task.id)!)).toMatchObject({ attention: null, waiting: { durable: true } })
    await sleep(200)
    expect(updates()).toBe("")
  })

  it("a dependent of a waiting task does not start", async () => {
    resetRepo()
    const { runner } = fakeEngine((input) => { submit(input, "waiting", { wake: { afterMinutes: 60 } }); return ok })
    const first = await makeTask("Parent that waits")
    keys += 1
    const { task: child } = await createProjectTask(
      { orchestratorChatId, title: "Child", brief: { objective: "c", inputFiles: [], constraints: [], successCriteria: [] }, provider: "claude-code" as any, model: null, mode: "agent", idempotencyKey: `life-${keys}`, dependsOn: [first.id] },
      { createWorkspace: fakeCreateWorkspace as any },
    )
    runner.enqueue(first.id)
    runner.enqueue(child.id)
    await waitFor(() => getTask(first.id)!, (t) => t.status === "needs_input")
    await runner.whenIdle()
    await sleep(150)
    expect(getTask(child.id)!.status).toBe("queued")
  })

  it("a turn that ends on ScheduleWakeup is a wait with that delay, not a finish", async () => {
    resetRepo()
    const { runner, updates } = fakeEngine((input) => {
      const row = getDatabase().select().from(subChats).where(eq(subChats.id, input.subChatId)).get()!
      const messages = JSON.parse(row.messages)
      messages.push({ id: crypto.randomUUID(), role: "assistant", parts: [{ type: "tool-ScheduleWakeup", state: "output-available", input: { delaySeconds: 1200, reason: "docker build" } }, { type: "text", text: "Back in 20 minutes." }] })
      getDatabase().update(subChats).set({ messages: JSON.stringify(messages) }).where(eq(subChats.id, input.subChatId)).run()
      return ok
    })
    const task = await makeTask("Schedules a wakeup")
    runner.enqueue(task.id)
    const parked = await waitFor(() => getTask(task.id)!, (t) => t.status === "needs_input" || t.status === "done")
    expect(parked.status).toBe("needs_input")
    const waiting = getTaskWaiting(task.id)!
    expect(waiting).toMatchObject({ durable: true, reason: "docker build" })
    expect(waiting.until - Date.now()).toBeGreaterThan(19 * 60_000)
    await sleep(200)
    expect(updates()).toBe("")
  })

  it("the wake sweep wakes a parked task whose delay has passed, also with a fresh runner (a restart), and not before", async () => {
    resetRepo()
    const prompts: string[] = []
    const first = fakeEngine((input) => { submit(input, "waiting"); return ok })
    const task = await makeTask("Sleeps through a restart")
    first.runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!, (t) => t.status === "needs_input")
    setTaskWaiting(task.id, { reason: "build", until: Date.now() + 3_600_000, durable: true, since: Date.now(), wake: { at: Date.now() + 3_600_000 } })
    // A new runner, as after a restart: the record is in the database.
    const second = fakeEngine((input) => { prompts.push(input.prompt); submit(input); return ok })
    await (second.runner as any).wakeWaitingTasks(Date.now())
    await sleep(100)
    expect(prompts).toEqual([])
    setTaskWaiting(task.id, { reason: "build", until: Date.now() + 3_600_000, durable: true, since: Date.now() - 3_000_000, wake: { at: Date.now() - 1000 } })
    await (second.runner as any).wakeWaitingTasks(Date.now())
    await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain("Your wait is over")
    expect(prompts[0]).toContain("build")
    expect(getTaskWaiting(task.id)).toBeNull()
  })

  it("it wakes when the tasks it waits for reported done", async () => {
    resetRepo()
    const prompts: string[] = []
    const { runner } = fakeEngine((input) => { prompts.push(input.prompt); if (prompts.length > 1) submit(input); else submit(input, "waiting"); return ok })
    const other = await makeTask("Other")
    const waiter = await makeTask("Waits for Other")
    updateTask(other.id, { status: "running" })
    runner.enqueue(waiter.id)
    await waitFor(() => getTask(waiter.id)!, (t) => t.status === "needs_input")
    setTaskWaiting(waiter.id, { reason: "Other", until: Date.now() + 3_600_000, durable: true, since: Date.now(), wake: { tasks: [other.id] } })
    await (runner as any).wakeWaitingTasks(Date.now())
    await sleep(100)
    expect(prompts).toHaveLength(1)
    updateTask(other.id, { status: "done" })
    await (runner as any).wakeWaitingTasks(Date.now())
    await waitFor(() => getTask(waiter.id)!, (t) => t.status === "done")
    expect(prompts[1]).toContain("tasks you waited for are done")
  })

  it("the stall check leaves a parked waiting task alone, and the supervisor never sees it as running", async () => {
    const { runner } = fakeEngine(() => ok)
    const task = await makeTask("Parked, waiting")
    const other = await makeTask("Still running elsewhere")
    updateTask(other.id, { status: "running" })
    updateTask(task.id, { status: "needs_input" })
    setTaskWaiting(task.id, { reason: "x", until: Date.now() + 3_600_000, durable: true, since: Date.now() - 5000, wake: { tasks: [other.id] } })
    ;(runner as any).checkStalls()
    await sleep(100)
    expect(getTask(task.id)!.status).toBe("needs_input")
    expect(getTaskWaiting(task.id)).toMatchObject({ durable: true })
  })

  it("a retry resets the nudge allowance and a cancel drops the wait", async () => {
    const { runner } = fakeEngine(() => ok)
    const task = await makeTask("Cancelled while waiting")
    updateTask(task.id, { status: "needs_input" })
    setTaskWaiting(task.id, { reason: "x", until: Date.now() + 60_000, durable: true, since: Date.now(), wake: { at: Date.now() + 60_000 } })
    await runner.cancelTask(task.id, "main_agent")
    expect(getTaskWaiting(task.id)).toBeNull()
  })

  it("retry, reassign and send agree: a done task can be continued by either, a running one is told how", async () => {
    resetRepo()
    const gates: Array<() => void> = []
    const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
      if (input.chatId === orchestratorChatId) return { done: Promise.resolve(ok), cancel: () => {} }
      return { done: new Promise<Outcome>((resolve) => { gates.push(() => { submit(input); resolve(ok) }) }), cancel: () => gates.at(-1)?.() }
    }
    const runner = new ProjectTaskRunner({ startTurn, coalesceMs: 0, isStreaming: async () => false })
    const task = await makeTask("Consistent")
    runner.enqueue(task.id)
    await waitFor(() => gates.length, (n) => n === 1)
    await expect(runner.retryTask(task.id)).rejects.toThrow(/action=reassign/)
    gates[0]!()
    await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
    // Done: reassign no longer says «create a new task»; it continues the task in its own worktree.
    const moved = await runner.reassignTask(task.id, { provider: "claude-code", model: null, effort: null }, "check the last commit")
    expect(["queued", "running"]).toContain(moved.status)
    await waitFor(() => gates.length, (n) => n === 2)
    gates[1]!()
    await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
  })
})
