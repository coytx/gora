/**
 * Deploy drain of the project task runner, against a real SQLite database (all
 * drizzle migrations applied) with a fake engine. better-sqlite3 is built for
 * Electron, so this file runs through `npm test` (Electron's Node).
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ dir: "" }))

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
    // A throwaway database: no fsync per write (a slow CI disk made every task step take seconds and the waits below time out).
    sqlite.pragma("synchronous = OFF")
    sqlite.pragma("journal_mode = MEMORY")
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
import {
  createProjectTask,
  ensureProjectChat,
  getTask,
  getTaskByChat,
  updateTask,
} from "../repository"
import { kv } from "../../db/kv"
import { INTERRUPTED_BY_RESTART, recoverInterruptedRunsOnStartup } from "../../runs/recovery"
import {
  ProjectTaskRunner,
  type EngineTurnHandle,
  type EngineTurnInput,
} from "../runner"
import { TASK_UPDATE_PREFIX } from "../brief"
import { installRuntime } from "../../../runtime"
import { createTestRuntime } from "../../../runtime/testing"
import { registerHeadroomSource } from "../concurrency"

// The usage-limits runtime is up by the time a restart pass runs: scheduling does not wait for its readings.
registerHeadroomSource(async () => new Map())

let projectId = ""
let orchestratorChatId = ""

/** Stand-in for createWorkspaceChat: no git, no windows. */
async function fakeCreateWorkspace(input: any, context: any) {
  const db = getDatabase()
  const chat = db
    .insert(chats)
    .values({ id: context.workspaceId, name: input.name, projectId: input.projectId, kind: "workspace", worktreePath: state.dir })
    .returning()
    .get()
  const sub = db
    .insert(subChats)
    .values({
      chatId: chat.id,
      mode: input.mode,
      messages: JSON.stringify([{ id: "m1", role: "user", parts: [{ type: "text", text: input.initialMessage }] }]),
    })
    .returning()
    .get()
  return { ...chat, subChats: [sub] } as any
}

/** What a real agent does at the end of a good turn: it submits its report (without one the task is parked, not done). */
function deliver(chatId: string, summary = "Done.", status: "completed" | "partial" = "completed") {
  const task = getTaskByChat(chatId)!
  updateTask(task.id, { report: { status, summary, filesChanged: [], tests: [], nextSteps: [] } })
}

function append(subChatId: string, role: "user" | "assistant", text: string) {
  const db = getDatabase()
  const row = db.select().from(subChats).where(eq(subChats.id, subChatId)).get()!
  const messages = JSON.parse(row.messages)
  messages.push({ id: crypto.randomUUID(), role, parts: [{ type: "text", text }] })
  db.update(subChats).set({ messages: JSON.stringify(messages) }).where(eq(subChats.id, subChatId)).run()
}

type Outcome = { failed: boolean; errorText: string | null }
type TaskBehavior = (input: EngineTurnInput) => Promise<Outcome> | Outcome

/** A fake engine: task turns run `behavior`; orchestrator turns only record the update they were given. */
function fakeEngine(behavior: TaskBehavior) {
  const orchestratorPrompts: string[] = []
  const taskTurns: EngineTurnInput[] = []
  const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
    if (input.chatId === orchestratorChatId) {
      orchestratorPrompts.push(input.prompt)
      return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
    }
    taskTurns.push(input)
    return { done: Promise.resolve(behavior(input)), cancel: () => {} }
  }
  const runner = new ProjectTaskRunner({ startTurn, coalesceMs: 0, isStreaming: async () => false })
  return { runner, orchestratorPrompts, taskTurns, updates: () => orchestratorPrompts.join("\n\n") }
}

async function waitFor<T>(read: () => T, ok: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = read()
    if (ok(value)) return value
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

let keys = 0
async function makeTask(title: string, provider: "claude-code" | "codex" | "kimi" = "claude-code") {
  keys += 1
  const { task } = await createProjectTask(
    {
      orchestratorChatId,
      title,
      brief: { objective: title, inputFiles: [], constraints: [], successCriteria: [] },
      provider,
      model: provider === "claude-code" ? "sonnet" : null,
      idempotencyKey: `drain-${keys}`,
    },
    { createWorkspace: fakeCreateWorkspace as any },
  )
  return task
}


beforeAll(() => {
  if (!process.versions.electron) return
  state.dir = mkdtempSync(join(tmpdir(), "gora-drain-"))
  installRuntime(createTestRuntime({ profileRoot: state.dir }))
  const db = getDatabase()
  projectId = db.insert(projects).values({ name: "Demo", path: state.dir }).returning().get().id
  orchestratorChatId = ensureProjectChat(projectId, { provider: "kimi", model: null }).chat.id
})

afterAll(() => {
  if (!state.dir) return
  rmSync(state.dir, { recursive: true, force: true })
})

/**
 * An engine whose task turns stay open until they are cancelled (a long run), except a turn that carries the drain's
 * message or a continuation: those end at once (the agent saved its work and stopped).
 */
function longRunningEngine(options: { hang?: boolean; runRegistry?: () => any; activeRuns?: () => any[] } = {}) {
  const prompts: Array<{ chatId: string; prompt: string }> = []
  const orchestratorPrompts: string[] = []
  const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
    if (input.chatId === orchestratorChatId) {
      orchestratorPrompts.push(input.prompt)
      return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
    }
    prompts.push({ chatId: input.chatId, prompt: input.prompt })
    const hangs = options.hang !== false && !input.prompt.includes("Server update in progress") && !input.prompt.includes("paused for it") && !input.prompt.includes("without a task_report")
    if (!hangs) {
      append(input.subChatId, "assistant", "Saved.")
      return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
    }
    let cancel!: () => void
    const done = new Promise<{ failed: boolean; errorText: string | null; cancelled?: boolean }>((resolve) => {
      cancel = () => resolve({ failed: true, errorText: "Cancelled", cancelled: true })
    })
    return { done, cancel }
  }
  const runner = new ProjectTaskRunner({
    startTurn, coalesceMs: 0, isStreaming: async () => false,
    activeRuns: options.activeRuns ?? (() => []), processGroups: () => [],
    ...(options.runRegistry ? { runRegistry: options.runRegistry } : {}),
  })
  return { runner, prompts, orchestratorPrompts }
}

const turns = (engine: { prompts: Array<{ chatId: string; prompt: string }> }, task: { taskChatId: string }) =>
  engine.prompts.filter((p) => p.chatId === task.taskChatId)

describe.skipIf(!process.versions.electron)("deploy drain (fake engine, real SQLite)", () => {
  it("tells a running task to save and stop, parks it, holds new turns and continues it once after the restart", async () => {
    const { resetDrainForTests, DRAIN_MESSAGE, DRAIN_RESUME_NOTE } = await import("../drain")
    resetDrainForTests()
    const running = await makeTask("Long e2e run")
    const first = longRunningEngine()
    first.runner.start()
    try {
      await waitFor(() => turns(first, running).length, (n) => n === 1)

      const status = first.runner.startDrain({ reason: "test", ttlMs: 5 * 60_000 })
      expect(status.expiresAt).toBeGreaterThan(Date.now())
      // The running turn was stopped and continued with the drain's message: save the work and end.
      await waitFor(() => getTask(running.id)!, (t) => t.status === "queued")
      expect(turns(first, running)).toHaveLength(2)
      expect(turns(first, running)[1]!.prompt).toContain(DRAIN_MESSAGE)
      expect(first.runner.drainStatus()).toMatchObject({ active: true, idle: true, parked: [running.id] })
      expect(kv.get(`task_auto_resume:${running.id}`)).toContain("paused for it")

      // Held: nothing in the queue starts, a message to a task is stored instead of starting a turn, the inbox keeps its rows.
      const other = await makeTask("Waits in the queue")
      first.runner.enqueue(other.id)
      const sent = await first.runner.sendToTask(running.id, "Use the staging DB for the next step.", "interrupt")
      expect(sent.delivery).toMatchObject({ mode: "after_turn", queued: true })
      ;(first.runner as any).notifyOrchestrator(orchestratorChatId, `${TASK_UPDATE_PREFIX} something to decide`)
      await new Promise((r) => setTimeout(r, 150))
      expect(turns(first, running)).toHaveLength(2)
      expect(turns(first, other)).toEqual([])
      expect(first.orchestratorPrompts).toEqual([])
    } finally {
      first.runner.stop()
    }

    // The restart: a new process has no drain, queues the parked task and runs it once, with the note and the held message.
    resetDrainForTests()
    const second = longRunningEngine({ hang: false })
    second.runner.start()
    try {
      await waitFor(() => turns(second, running).length, (n) => n >= 1)
      const resumed = turns(second, running)[0]!
      expect(resumed.prompt).toContain(DRAIN_RESUME_NOTE)
      expect(resumed.prompt).toContain("Use the staging DB for the next step.")
      expect(kv.get(`task_auto_resume:${running.id}`) ?? "").toBe("")
      // The inbox row the drain held is told after it.
      await waitFor(() => second.orchestratorPrompts.join("\n"), (text) => text.includes("something to decide"))
      // The fake turn ends without a report: the task gets its one nudge and settles before this engine stops.
      await waitFor(() => getTask(running.id)!, (t) => t.status !== "running")
    } finally {
      second.runner.stop()
    }

    // Once: a further start finds nothing to continue.
    const third = longRunningEngine({ hang: false })
    third.runner.start()
    try {
      await new Promise((r) => setTimeout(r, 200))
      expect(turns(third, running)).toEqual([])
    } finally {
      third.runner.stop()
    }
  })

  it("a drain that ends without a restart puts the parked tasks back to work and delivers what it held", async () => {
    const { resetDrainForTests } = await import("../drain")
    resetDrainForTests()
    const task = await makeTask("Parked then released")
    const engine = longRunningEngine()
    engine.runner.start()
    try {
      await waitFor(() => turns(engine, task).length, (n) => n === 1)
      engine.runner.startDrain({ ttlMs: 5 * 60_000 })
      await waitFor(() => getTask(task.id)!, (t) => t.status === "queued")
      const ended = engine.runner.endDrain()
      expect(ended).toMatchObject({ ended: true, resumed: 1 })
      await waitFor(() => turns(engine, task).filter((p) => p.prompt.includes("paused for it")).length, (n) => n === 1)
      // The fake turn reports nothing: let the nudge and the settling finish before the engine stops.
      await waitFor(() => getTask(task.id)!, (t) => t.status !== "running")
    } finally {
      engine.runner.stop()
    }
  })

  it("a task the owner cancelled during the drain is not continued", async () => {
    const { resetDrainForTests } = await import("../drain")
    resetDrainForTests()
    const task = await makeTask("Stopped by the owner")
    const engine = longRunningEngine()
    engine.runner.start()
    try {
      await waitFor(() => turns(engine, task).length, (n) => n === 1)
      engine.runner.startDrain({ ttlMs: 5 * 60_000 })
      await waitFor(() => getTask(task.id)!, (t) => t.status === "queued")
      await engine.runner.cancelTask(task.id, "owner")
      expect(kv.get(`task_auto_resume:${task.id}`) ?? "").toBe("")
      expect(engine.runner.endDrain().resumed).toBe(0)
      await new Promise((r) => setTimeout(r, 150))
      expect(getTask(task.id)!.status).toBe("cancelled")
      expect(turns(engine, task).filter((p) => p.prompt.includes("paused for it"))).toEqual([])
    } finally {
      engine.runner.stop()
    }
  })

  it("keeps a question the stopped turn left open: the continuation does not cancel it", async () => {
    const { resetDrainForTests } = await import("../drain")
    const { listQuestions } = await import("../question-store")
    resetDrainForTests()
    const task = await makeTask("Asked something")
    getSqlite().prepare(
      `INSERT INTO task_questions (id, task_id, project_id, orchestrator_chat_id, sub_chat_id, tool_use_id, source, questions_json, state, routed_to, created_at)
       VALUES ('q-drain-1', ?, ?, ?, ?, 'tool-1', 'ask_user', '[{"question":"Which region?"}]', 'orphaned', 'main', ?)`,
    ).run(task.id, projectId, orchestratorChatId, task.taskSubChatId, Date.now())
    const engine = longRunningEngine({ hang: false })
    updateTask(task.id, { status: "queued" })
    kv.set(`task_auto_resume:${task.id}`, JSON.stringify({ note: "paused for it, continue" }))
    engine.runner.start()
    try {
      await waitFor(() => turns(engine, task).length, (n) => n >= 1)
      expect(listQuestions({ taskId: task.id }).map((q) => q.state)).toEqual(["orphaned"])
    } finally {
      engine.runner.stop()
    }
  })

  it("a task whose process tree is busy, or whose tool call is in flight, is not silent", async () => {
    const engine = longRunningEngine()
    const now = Date.now()
    const runner = engine.runner as any
    runner.processGroups = () => [
      { chatId: "chat-a", kind: "short", startedAt: now - 60_000 },
      { chatId: "chat-b", kind: "engine", startedAt: now - 60_000 },
      { chatId: "chat-c", kind: "short", startedAt: now - 3 * 3_600_000 },
    ]
    expect(runner.processTreeBusy("chat-a", now)).toBe(true)
    expect(runner.processTreeBusy("chat-b", now)).toBe(false)
    expect(runner.processTreeBusy("chat-c", now)).toBe(false)
    expect(runner.processTreeBusy("chat-none", now)).toBe(false)
    runner.processGroups = () => { throw new Error("proc table unreadable") }
    expect(runner.processTreeBusy("chat-a", now)).toBe(false)
  })
  it("is not idle while a task told to save has not started its WIP-commit turn, and ignoreRuns skips known stuck runs", async () => {
    const { resetDrainForTests } = await import("../drain")
    resetDrainForTests()
    const task = await makeTask("Slow to save")
    const prompts: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
      if (input.chatId === orchestratorChatId) return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      prompts.push(input.prompt)
      if (input.prompt.includes("Server update in progress")) {
        await gate // the redirect turn is being set up: no run row yet
        append(input.subChatId, "assistant", "Saved.")
        return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      }
      let cancel!: () => void
      const done = new Promise<{ failed: boolean; errorText: string | null; cancelled?: boolean }>((resolve) => {
        cancel = () => resolve({ failed: true, errorText: "Cancelled", cancelled: true })
      })
      return { done, cancel }
    }
    const runner = new ProjectTaskRunner({
      startTurn, coalesceMs: 0, isStreaming: async () => false,
      activeRuns: () => [{ id: "stuck-1", status: "running", target: "x" }], processGroups: () => [],
    })
    runner.start()
    try {
      await waitFor(() => prompts.length, (n) => n === 1)
      runner.startDrain({ ttlMs: 5 * 60_000 })
      await waitFor(() => prompts.length, (n) => n === 2)
      // The runs table is empty, but the task is still saving: not idle.
      const during = runner.drainStatus({ ignoreRuns: ["stuck-1"] })
      expect(during.activeRuns).toEqual([])
      expect(during.tasks).toEqual([{ taskId: task.id, state: "saving" }])
      expect(during.idle).toBe(false)
      expect(runner.drainStatus().idle).toBe(false)
      release()
      await waitFor(() => getTask(task.id)!, (t) => t.status === "queued")
      expect(runner.drainStatus({ ignoreRuns: ["stuck-1"] }).idle).toBe(true)
      // Without the ignore list the stuck run keeps it busy.
      expect(runner.drainStatus().idle).toBe(false)
    } finally {
      release()
      runner.stop()
    }
  })

  it("a turn that starts with a message consumes the resume note, so it cannot fire later", async () => {
    const { resetDrainForTests } = await import("../drain")
    resetDrainForTests()
    const task = await makeTask("Note overtaken by a message")
    updateTask(task.id, { status: "queued" })
    kv.set(`task_auto_resume:${task.id}`, JSON.stringify({ note: "paused for it, continue" }))
    const engine = longRunningEngine({ hang: false })
    engine.runner.start()
    try {
      await waitFor(() => turns(engine, task).length, (n) => n >= 1)
    } finally {
      engine.runner.stop()
    }
    // Simulate: the note is set again, then a held message starts the turn.
    kv.set(`task_auto_resume:${task.id}`, JSON.stringify({ note: "paused for it, continue" }))
    const runner = engine.runner as any
    await runner.runTask(getTask(task.id)!, "A held message.", undefined)
    expect(kv.get(`task_auto_resume:${task.id}`) ?? "").toBe("")
  })

  it("a follow-up turn of a task that already reported is not re-opened by the drain: it stays done, the follow-up is stored", async () => {
    const { resetDrainForTests, DRAIN_FOLLOWUP_NOTE } = await import("../drain")
    const { listPendingMessages } = await import("../question-store")
    resetDrainForTests()
    const task = await makeTask("Finished, then asked more")
    const prompts: string[] = []
    const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
      // Also the turn of a task an earlier test left queued: this runner starts it too, and it must not be counted here.
      if (input.chatId !== task.taskChatId) return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      prompts.push(input.prompt)
      if (prompts.length === 1) {
        deliver(input.chatId)
        return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      }
      if (input.prompt.includes("Server update in progress")) {
        return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      }
      let cancel!: () => void
      const done = new Promise<{ failed: boolean; errorText: string | null; cancelled?: boolean }>((resolve) => {
        cancel = () => resolve({ failed: true, errorText: "Cancelled", cancelled: true })
      })
      return { done, cancel }
    }
    const runner = new ProjectTaskRunner({ startTurn, coalesceMs: 0, isStreaming: async () => false, activeRuns: () => [], processGroups: () => [] })
    runner.start()
    try {
      await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
      await runner.sendToTask(task.id, "One more question about the result.", "interrupt")
      await waitFor(() => prompts.length, (n) => n === 2)
      runner.startDrain({ ttlMs: 5 * 60_000 })
      await waitFor(() => prompts.length, (n) => n === 3)
      await waitFor(() => runner.drainStatus().tasks.length, (n) => n === 0)
      expect(getTask(task.id)!.status).toBe("done")
      expect(kv.get(`task_auto_resume:${task.id}`) ?? "").toBe("")
      expect(listPendingMessages(task.id).map((m) => m.text)).toContain(DRAIN_FOLLOWUP_NOTE)
    } finally {
      runner.stop()
    }
  })

  it("a task returned to work after a partial report is parked by the drain, not forced to done (its dependents stay held)", async () => {
    const { resetDrainForTests } = await import("../drain")
    resetDrainForTests()
    // Messages an earlier test stored would start their own task's turn when this runner starts (replayDurableState).
    const store = await import("../question-store")
    for (const id of store.taskIdsWithPendingMessages()) store.removePendingMessages(store.listPendingMessages(id).map((m) => m.id))
    const task = await makeTask("Partial, then reworked")
    const prompts: string[] = []
    const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
      // Also the turn of a task an earlier test left queued: this runner starts it too, and it must not be counted here.
      if (input.chatId !== task.taskChatId) return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      prompts.push(input.prompt)
      if (prompts.length === 1) {
        deliver(input.chatId, "Half done.", "partial")
        return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      }
      if (input.prompt.includes("Server update in progress")) return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      let cancel!: () => void
      const done = new Promise<{ failed: boolean; errorText: string | null; cancelled?: boolean }>((resolve) => {
        cancel = () => resolve({ failed: true, errorText: "Cancelled", cancelled: true })
      })
      return { done, cancel }
    }
    const runner = new ProjectTaskRunner({ startTurn, coalesceMs: 0, isStreaming: async () => false, activeRuns: () => [], processGroups: () => [] })
    runner.start()
    try {
      await waitFor(() => getTask(task.id)!, (t) => t.status !== "queued" && t.status !== "running")
      await runner.sendToTask(task.id, "Please finish the rest.", "interrupt")
      await waitFor(() => prompts.length, (n) => n === 2)
      runner.startDrain({ ttlMs: 5 * 60_000 })
      await waitFor(() => prompts.length, (n) => n === 3)
      await waitFor(() => runner.drainStatus().tasks.length, (n) => n === 0)
      expect(getTask(task.id)!.status).toBe("queued")
    } finally {
      runner.stop()
    }
  })

  it("the main agent's turn cut by the drain is told so on its next turn, once", async () => {
    const { markOrchestratorCut, takeOrchestratorCut } = await import("../drain")
    expect(takeOrchestratorCut("chat-x")).toBe(false)
    markOrchestratorCut("chat-x", true)
    expect(takeOrchestratorCut("chat-x")).toBe(true)
    expect(takeOrchestratorCut("chat-x")).toBe(false)
  })
})

/** A run registry with helper runs we control: cancel ends the run (it leaves the active list). */
function fakeRegistry(initial: Array<{ id: string; chatId: string; target?: string; parentRunId?: string | null }> = []) {
  const runs = initial.map((run) => ({ target: "subagent", parentRunId: "parent-run", subChatId: "sub", ...run })) as any[]
  const cancelled: Array<{ id: string; reason: string }> = []
  return {
    runs, cancelled,
    registry: {
      listActive: () => [...runs],
      cancel: (id: string, reason: string) => {
        const at = runs.findIndex((run) => run.id === id)
        if (at < 0) return false
        runs.splice(at, 1)
        cancelled.push({ id, reason })
        return true
      },
      oldestLiveToolCallAgeForRuns: () => null,
      getInput: (id: string) => ({ agentName: "researcher", prompt: `Look into ${id}` }),
    },
  }
}

describe.skipIf(!process.versions.electron)("deploy drain stops helper runs with their task", () => {
  it("a subagent of a task told to save is cancelled with it, listed apart in the status, and the resumed task is told", async () => {
    const { resetDrainForTests, DRAIN_CHILD_REASON } = await import("../drain")
    resetDrainForTests()
    const task = await makeTask("Task with a helper")
    const fake = fakeRegistry([{ id: "child-1", chatId: task.taskChatId }])
    const engine = longRunningEngine({ runRegistry: () => fake.registry, activeRuns: () => fake.runs.map((run) => ({ id: run.id, status: "running", target: run.target, parentRunId: run.parentRunId, chatId: run.chatId })) })
    engine.runner.start()
    try {
      await waitFor(() => turns(engine, task).length, (n) => n === 1)
      // Before the drain the helper is listed as a child run of the task.
      expect(engine.runner.drainStatus().childRuns).toEqual([
        { id: "child-1", status: "running", target: "subagent", parentRunId: "parent-run", taskId: task.id, state: "running" },
      ])
      engine.runner.startDrain({ ttlMs: 5 * 60_000 })
      await waitFor(() => getTask(task.id)!, (t) => t.status === "queued")
      expect(fake.cancelled).toEqual([{ id: "child-1", reason: DRAIN_CHILD_REASON }])
      expect(kv.get(`task_drain_children:${task.id}`)).toContain("child-1")
      expect(engine.runner.drainStatus()).toMatchObject({ idle: true, childRuns: [] })
      // The drain ends without a restart: the parked task continues and hears about its helper once.
      engine.runner.endDrain()
      await waitFor(() => turns(engine, task).length, (n) => n >= 3)
      const resumed = turns(engine, task)[2]!.prompt
      expect(resumed).toContain("helpers (subagents) were stopped by the server update")
      expect(resumed).toContain("child-1")
      expect(resumed).toContain("researcher: Look into child-1")
      expect(kv.get(`task_drain_children:${task.id}`) ?? "").toBe("")
    } finally {
      engine.runner.stop()
    }
  })

  it("helpers of a project chat are recorded per chat and read once; a done task's helper is stopped without a note", async () => {
    const { resetDrainForTests, addDrainStoppedChatChild, takeDrainStoppedChatChildren } = await import("../drain")
    resetDrainForTests()
    expect(takeDrainStoppedChatChildren("hub-chat")).toEqual([])
    addDrainStoppedChatChild("hub-chat", { id: "h1", label: "researcher: x" })
    addDrainStoppedChatChild("hub-chat", { id: "h1", label: "researcher: x" })
    addDrainStoppedChatChild("hub-chat", { id: "h2", label: "helper" })
    expect(takeDrainStoppedChatChildren("hub-chat").map((c) => c.id)).toEqual(["h1", "h2"])
    expect(takeDrainStoppedChatChildren("hub-chat")).toEqual([])

    const task = await makeTask("Finished task with a helper")
    const fake = fakeRegistry()
    const engine = longRunningEngine({ runRegistry: () => fake.registry })
    engine.runner.start()
    try {
      await waitFor(() => turns(engine, task).length, (n) => n === 1)
      engine.runner.startDrain({ ttlMs: 5 * 60_000 })
      await waitFor(() => getTask(task.id)!, (t) => t.status === "queued")
      const { updateTask } = await import("../repository")
      updateTask(task.id, { status: "done" })
      fake.runs.push({ id: "done-child", chatId: task.taskChatId, target: "subagent", parentRunId: null, subChatId: "sub" })
      await waitFor(() => fake.cancelled.map((c) => c.id), (ids) => ids.includes("done-child"), 10_000)
      expect(kv.get(`task_drain_children:${task.id}`) ?? "").not.toContain("done-child")
    } finally {
      engine.runner.stop()
    }
  })

  it("a helper that outlives its parked task is stopped too, so the deploy gate does not wait for it", async () => {
    const { resetDrainForTests } = await import("../drain")
    resetDrainForTests()
    const task = await makeTask("Parked, helper still running")
    const fake = fakeRegistry()
    const engine = longRunningEngine({ runRegistry: () => fake.registry })
    engine.runner.start()
    try {
      await waitFor(() => turns(engine, task).length, (n) => n === 1)
      engine.runner.startDrain({ ttlMs: 5 * 60_000 })
      await waitFor(() => getTask(task.id)!, (t) => t.status === "queued")
      // A background helper that is still alive after its parent turn parked (queued behind a limit, started late).
      fake.runs.push({ id: "late-child", chatId: task.taskChatId, target: "subagent", parentRunId: null, subChatId: "sub" })
      // A helper of an unrelated chat (no task, no project chat) is not the drain's business.
      fake.runs.push({ id: "foreign-child", chatId: "some-hub-chat", target: "subagent", parentRunId: "x", subChatId: "sub2" })
      await waitFor(() => fake.cancelled.map((c) => c.id), (ids) => ids.includes("late-child"), 10_000)
      expect(fake.runs.map((run) => run.id)).toEqual(["foreign-child"])
      expect(kv.get(`task_drain_children:${task.id}`)).toContain("late-child")
    } finally {
      engine.runner.stop()
    }
  })

  it("marks a child run as stopping in the status while it winds down, and a workflow child with a parent run counts too", async () => {
    const { resetDrainForTests } = await import("../drain")
    resetDrainForTests()
    const task = await makeTask("Winding down")
    // A cancel that does not end the run at once (the engine is closing it).
    const fake = fakeRegistry([{ id: "wf-child", chatId: task.taskChatId, target: "workflow", parentRunId: "parent-run" }])
    fake.registry.cancel = (id: string, reason: string) => { fake.cancelled.push({ id, reason }); return true }
    const engine = longRunningEngine({ runRegistry: () => fake.registry, activeRuns: () => fake.runs.map((run) => ({ id: run.id, status: "running", target: run.target, parentRunId: run.parentRunId, chatId: run.chatId })) })
    engine.runner.start()
    try {
      await waitFor(() => turns(engine, task).length, (n) => n === 1)
      engine.runner.startDrain({ ttlMs: 5 * 60_000 })
      await waitFor(() => engine.runner.drainStatus().childRuns[0]?.state, (state) => state === "stopping")
      expect(engine.runner.drainStatus().idle).toBe(false)
      expect(fake.cancelled).toHaveLength(1)
    } finally {
      engine.runner.stop()
    }
  })
})
