/**
 * Orchestrator gaps against a real SQLite database (all migrations) and a fake engine: messages queued for a task
 * survive a reassign and a restart, the restart is recorded on the task, a task kept running for its subagents is
 * watched for silence, and the question-routing choices (global, per project, deadline).
 *
 *   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron node_modules/vitest/vitest.mjs run <this file>
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ dir: "" }))

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [], fromId: () => null },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" },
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
  return { ...actual, getDatabase: () => open(), getSqlite: () => { open(); return sqlite! }, isDatabaseOpen: () => Boolean(sqlite?.open) }
})

import { eq } from "drizzle-orm"
import { chats, getDatabase, projects, subChats } from "../../db"
import { createProjectTask, ensureProjectChat, getTask, updateTask } from "../repository"
import { ProjectTaskRunner, type EngineTurnHandle, type EngineTurnInput } from "../runner"
import { addPendingMessage, listPendingMessages } from "../question-store"
import { QuestionBroker, type BrokerHost } from "../question-broker"
import { clearQuestionRouting, getOwnQuestionPolicy, getQuestionDeadlineMinutes, getQuestionRouting, setQuestionDeadlineMinutes, setQuestionRouting } from "../question-risk"
import { taskCancelActors } from "../attention-marks"
import { getTaskExecutionView } from "../execution-view"
import { getRunRegistry } from "../../runs/registry"
import { installRuntime } from "../../../runtime"
import { createTestRuntime } from "../../../runtime/testing"

let projectId = ""
let orchestratorChatId = ""
let seq = 0

async function fakeCreateWorkspace(input: any, context: any) {
  const db = getDatabase()
  const existing = db.select().from(chats).where(eq(chats.id, context.workspaceId)).get()
  if (existing) return { ...existing, subChats: db.select().from(subChats).where(eq(subChats.chatId, existing.id)).all() }
  const chat = db.insert(chats).values({ id: context.workspaceId, name: input.name, projectId: input.projectId, kind: "workspace", worktreePath: state.dir }).returning().get()
  const sub = db.insert(subChats).values({
    chatId: chat.id, mode: input.mode,
    messages: JSON.stringify([{ id: "m1", role: "user", parts: [{ type: "text", text: input.initialMessage }] }]),
  }).returning().get()
  return { ...chat, subChats: [sub] } as any
}

async function makeTask(title: string) {
  seq += 1
  const { task } = await createProjectTask({
    orchestratorChatId, title, brief: { objective: title, inputFiles: [], constraints: [], successCriteria: [] },
    provider: "claude-code", idempotencyKey: `gap-${seq}-${title}`,
  } as any, { createWorkspace: fakeCreateWorkspace as any })
  return task
}

type Behavior = (input: EngineTurnInput, signal: AbortSignal) => Promise<{ failed: boolean; errorText: string | null; cancelled?: boolean }>
function fakeEngine(task?: Behavior) {
  const taskInputs: EngineTurnInput[] = []
  const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
    const controller = new AbortController()
    if (input.chatId === orchestratorChatId) return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
    taskInputs.push(input)
    const behavior = task ?? (async () => ({ failed: false, errorText: null }))
    return { done: behavior(input, controller.signal), cancel: () => controller.abort() }
  }
  return { startTurn, taskInputs }
}
const hangUntilAbort: Behavior = (_input, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ failed: true, errorText: "Cancelled" })))
const newRunner = (engine: ReturnType<typeof fakeEngine>) =>
  new ProjectTaskRunner({ startTurn: engine.startTurn, coalesceMs: 0, isStreaming: async () => false, broker: new QuestionBroker() })

async function waitFor<T>(read: () => T, ok: (v: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = read()
    if (ok(value)) return value
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

beforeAll(() => {
  if (!process.versions.electron) return
  state.dir = mkdtempSync(join(tmpdir(), "gora-gap-orch-"))
  installRuntime(createTestRuntime({ profileRoot: state.dir }))
  projectId = getDatabase().insert(projects).values({ name: "Gap", path: state.dir }).returning().get().id
  orchestratorChatId = ensureProjectChat(projectId, { provider: "codex", model: "gpt-5.3-codex/high" }).chat.id
})
afterAll(() => {
  if (state.dir) rmSync(state.dir, { recursive: true, force: true })
})

const origin = { kind: "agent" as const, from: "main chat", status: "info" as const }

describe.skipIf(!process.versions.electron)("queued messages survive a reassign and a restart", () => {
  it("reassign carries a message queued with after_turn to the first turn on the new engine", async () => {
    const engine = fakeEngine((input, signal) => (engine.taskInputs.length === 1 ? hangUntilAbort(input, signal) : Promise.resolve({ failed: false, errorText: null })))
    const runner = newRunner(engine)
    const task = await makeTask("Reassign keeps messages")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!.status, (status) => status === "running")
    await runner.sendToTask(task.id, "also cover the empty list", "after_turn", origin)
    expect(listPendingMessages(task.id)).toHaveLength(1)
    await runner.reassignTask(task.id, { provider: "codex", model: null }, "tests are in tests/unit")
    await waitFor(() => engine.taskInputs.length, (n) => n >= 2)
    expect(engine.taskInputs[1]!.provider).toBe("codex")
    expect(engine.taskInputs[1]!.prompt).toContain("also cover the empty list")
    // They are follow-ups, not a correction that interrupted anything.
    expect(engine.taskInputs[1]!.prompt).not.toContain("interrupted only to deliver")
    await waitFor(() => listPendingMessages(task.id).length, (n) => n === 0)
  })

  it("a task put back in the queue after a restart takes its stored after_turn messages with its first turn", async () => {
    const engine = fakeEngine()
    const runner = newRunner(engine)
    const task = await makeTask("Queued across restart")
    updateTask(task.id, { status: "queued" })
    addPendingMessage({ taskId: task.id, delivery: "after_turn", text: "remember the migration", origin })
    runner.enqueue(task.id)
    await waitFor(() => engine.taskInputs.length, (n) => n >= 1)
    expect(engine.taskInputs[0]!.prompt).toContain("remember the migration")
    await waitFor(() => listPendingMessages(task.id).length, (n) => n === 0)
  })
})

describe.skipIf(!process.versions.electron)("a turn that could not start", () => {
  it("keeps the stored messages for the next one", async () => {
    const runner = new ProjectTaskRunner({ startTurn: async () => { throw new Error("model unavailable") }, coalesceMs: 0, isStreaming: async () => false, broker: new QuestionBroker() })
    const task = await makeTask("Cannot start")
    addPendingMessage({ taskId: task.id, delivery: "after_turn", text: "keep me", origin })
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!.status, (status) => status === "failed")
    expect(listPendingMessages(task.id).map((message) => message.text)).toEqual(["keep me"])
  })
})

describe.skipIf(!process.versions.electron)("a restart is recorded where it interrupts a task", () => {
  it("recovery puts a running task back in the queue and marks the restart; running it again clears the mark", async () => {
    const engine = fakeEngine()
    const runner = newRunner(engine)
    const pump = vi.spyOn(runner as any, "pump").mockResolvedValue(undefined)
    const task = await makeTask("Interrupted by restart")
    updateTask(task.id, { status: "running" })
    ;(runner as any).recover()
    expect(getTask(task.id)!.status).toBe("queued")
    expect(taskCancelActors([task.id]).get(task.id)).toBe("restart")
    expect(getTaskExecutionView(getTask(task.id)!)).toMatchObject({ interruptedByRestart: true, cancelledBy: null })
    pump.mockRestore()
    runner.enqueue(task.id)
    await waitFor(() => engine.taskInputs.length, (n) => n >= 1)
    await waitFor(() => getTask(task.id)!.status, (status) => status !== "running" && status !== "queued")
    expect(taskCancelActors([task.id]).has(task.id)).toBe(false)
    expect(getTaskExecutionView(getTask(task.id)!).interruptedByRestart).toBe(false)
  })

  it("a turn stopped by the shutdown carries the restart as its actor", async () => {
    const engine = fakeEngine(hangUntilAbort)
    const runner = newRunner(engine)
    const task = await makeTask("Stopped by shutdown")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!.status, (status) => status === "running")
    runner.stop()
    expect(((runner as any).running.get(task.id) ?? {}).cancelActor).toBe("restart")
  })
})

describe.skipIf(!process.versions.electron)("a task kept running for its subagents has a stall check of its own", () => {
  const keep = async (title: string, ageMs: number) => {
    const runner = newRunner(fakeEngine())
    const task = await makeTask(title)
    updateTask(task.id, { status: "running" })
    const at = Date.now() - ageMs
    ;(runner as any).keptForChildren.set(task.id, { runIds: ["child-run"], since: at, lastActivity: at, stalled: false })
    return { runner, task }
  }

  it("is flagged when neither the task nor any child has produced anything for the stall window", async () => {
    const { runner, task } = await keep("Silent family", 30 * 60_000)
    vi.spyOn(getRunRegistry(), "latestActivityForRuns").mockReturnValue(null)
    vi.spyOn(getRunRegistry(), "oldestLiveToolCallAgeForRuns").mockReturnValue(null)
    ;(runner as any).checkStalls()
    expect(getTask(task.id)!.status).toBe("stalled")
    expect((runner as any).keptForChildren.get(task.id).stalled).toBe(true)
    vi.restoreAllMocks()
  })

  it("is left alone while a child is still producing events, or a child's tool call is in flight", async () => {
    const { runner, task } = await keep("Busy child", 30 * 60_000)
    const activity = vi.spyOn(getRunRegistry(), "latestActivityForRuns").mockReturnValue(Date.now() - 60_000)
    vi.spyOn(getRunRegistry(), "oldestLiveToolCallAgeForRuns").mockReturnValue(null)
    ;(runner as any).checkStalls()
    expect(getTask(task.id)!.status).toBe("running")
    activity.mockReturnValue(Date.now() - 30 * 60_000)
    vi.spyOn(getRunRegistry(), "oldestLiveToolCallAgeForRuns").mockReturnValue(5 * 60_000)
    ;(runner as any).checkStalls()
    expect(getTask(task.id)!.status).toBe("running")
    vi.restoreAllMocks()
  })
})

describe.skipIf(!process.versions.electron)("question routing settings: global, per project, deadline", () => {
  it("the deadline is the project's own, else the global one, else ten minutes; null drops the override", () => {
    expect(getQuestionDeadlineMinutes(orchestratorChatId)).toBe(10)
    setQuestionDeadlineMinutes(30)
    expect(getQuestionDeadlineMinutes(orchestratorChatId)).toBe(30)
    setQuestionDeadlineMinutes(5, orchestratorChatId)
    expect(getQuestionDeadlineMinutes(orchestratorChatId)).toBe(5)
    expect(getQuestionDeadlineMinutes()).toBe(30)
    expect(getOwnQuestionPolicy(orchestratorChatId).deadlineMinutes).toBe(5)
    setQuestionDeadlineMinutes(null, orchestratorChatId)
    expect(getQuestionDeadlineMinutes(orchestratorChatId)).toBe(30)
    expect(getOwnQuestionPolicy(orchestratorChatId).deadlineMinutes).toBeNull()
    setQuestionDeadlineMinutes(99_999)
    expect(getQuestionDeadlineMinutes()).toBe(240)
    setQuestionDeadlineMinutes(null)
    expect(getQuestionDeadlineMinutes(orchestratorChatId)).toBe(10)
  })

  it("a project's own routing wins, and «as everywhere» clears it", () => {
    setQuestionRouting("always-owner")
    expect(getQuestionRouting(orchestratorChatId)).toBe("always-owner")
    setQuestionRouting("main-first", orchestratorChatId)
    expect(getQuestionRouting(orchestratorChatId)).toBe("main-first")
    expect(getOwnQuestionPolicy(orchestratorChatId).routing).toBe("main-first")
    clearQuestionRouting(orchestratorChatId)
    expect(getQuestionRouting(orchestratorChatId)).toBe("always-owner")
    expect(getOwnQuestionPolicy(orchestratorChatId).routing).toBeNull()
    setQuestionRouting("main-first")
  })

  it("the broker gives the main agent the project's deadline", async () => {
    const task = await makeTask("Deadline")
    setQuestionDeadlineMinutes(3, orchestratorChatId)
    const broker = new QuestionBroker({ now: () => 2_000_000 })
    const host: BrokerHost = { enqueueForMain: () => {}, sendToTask: async () => {}, taskChanged: () => {}, postStatus: () => {} }
    broker.bind(host)
    const question = broker.open({ taskId: task.id, source: "ask_user", toolUseId: `tu-${++seq}`, questions: [{ question: "Tabs or spaces?", header: "Q", options: [] }] } as any)!
    expect(question.mainDeadlineAt).toBe(2_000_000 + 3 * 60_000)
    setQuestionDeadlineMinutes(null, orchestratorChatId)
  })
})
