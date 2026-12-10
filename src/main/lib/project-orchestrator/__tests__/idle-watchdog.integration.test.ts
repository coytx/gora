/**
 * The idle watchdog and the queueing of a message behind a running turn, against a real SQLite database and a fake
 * engine: an idle task is nudged and reported once, a task that waits for something is left alone, a task parked
 * for a day is told to the owner, and a message for a task chat that already runs a turn waits for it instead of
 * failing the task.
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
import { listPendingMessages, listUndeliveredInbox } from "../question-store"
import { QuestionBroker } from "../question-broker"
import { setTaskWaiting } from "../attention-marks"
import { installRuntime } from "../../../runtime"
import { createTestRuntime } from "../../../runtime/testing"

let projectId = ""
let orchestratorChatId = ""
let seq = 0
const MIN = 60_000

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
    provider: "claude-code", idempotencyKey: `idle-${seq}-${title}`,
  } as any, { createWorkspace: fakeCreateWorkspace as any })
  return task
}

function fakeEngine() {
  const taskInputs: EngineTurnInput[] = []
  const orchestratorPrompts: string[] = []
  const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
    if (input.chatId === orchestratorChatId) {
      orchestratorPrompts.push(input.prompt)
      return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
    }
    taskInputs.push(input)
    return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
  }
  return { startTurn, taskInputs, orchestratorPrompts }
}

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
  state.dir = mkdtempSync(join(tmpdir(), "gora-idle-"))
  installRuntime(createTestRuntime({ profileRoot: state.dir }))
  projectId = getDatabase().insert(projects).values({ name: "Idle", path: state.dir }).returning().get().id
  orchestratorChatId = ensureProjectChat(projectId, { provider: "codex", model: "gpt-5.3-codex/high" }).chat.id
})
afterAll(() => {
  if (state.dir) rmSync(state.dir, { recursive: true, force: true })
})

const origin = { kind: "agent" as const, from: "main chat", status: "info" as const }
const turnsOf = (engine: ReturnType<typeof fakeEngine>, task: { taskChatId: string }) => engine.taskInputs.filter((input) => input.chatId === task.taskChatId)
const stalledRows = (taskId: string) => listUndeliveredInbox(orchestratorChatId).filter((row) => row.kind === "stalled" && row.taskId === taskId)

describe.skipIf(!process.versions.electron)("the idle watchdog", () => {
  const newRunner = (engine = fakeEngine(), streaming: () => boolean = () => false) =>
    ({ engine, runner: new ProjectTaskRunner({ startTurn: engine.startTurn, coalesceMs: 0, isStreaming: async () => streaming(), broker: new QuestionBroker() }) })

  it("nudges a task idle for more than 15 minutes and leaves a stalled row for the main agent", async () => {
    const { engine, runner } = newRunner()
    const task = await makeTask("Forgotten task")
    updateTask(task.id, { status: "needs_input", startedAt: new Date() })
    await (runner as any).idleSweep(Date.now() + 20 * MIN)
    await waitFor(() => turnsOf(engine, task).length, (n) => n >= 1)
    expect(turnsOf(engine, task)[0]!.prompt).toContain("no active turn for 20 minutes")
    expect(turnsOf(engine, task)[0]!.prompt).toContain("task_report")
    const rows = stalledRows(task.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ decision: false })
    expect(rows[0]!.text).toContain("[Stalled]")
    expect(rows[0]!.text).toContain("Forgotten task")
  })

  it("does nothing to a task that went quiet only a few minutes ago", async () => {
    const { engine, runner } = newRunner()
    const task = await makeTask("Just paused")
    updateTask(task.id, { status: "needs_input", startedAt: new Date() })
    await (runner as any).idleSweep(Date.now() + 5 * MIN)
    await new Promise((r) => setTimeout(r, 50))
    expect(turnsOf(engine, task)).toEqual([])
    expect(stalledRows(task.id)).toEqual([])
  })

  it("leaves a task with a durable wait alone: Gora wakes it itself", async () => {
    const { engine, runner } = newRunner()
    const task = await makeTask("Waits for a deploy")
    updateTask(task.id, { status: "needs_input", startedAt: new Date() })
    setTaskWaiting(task.id, { reason: "deploy", until: Date.now() + 3_600_000, durable: true, since: Date.now(), wake: { at: Date.now() + 3_600_000 } })
    await (runner as any).idleSweep(Date.now() + 20 * MIN)
    await new Promise((r) => setTimeout(r, 50))
    expect(turnsOf(engine, task)).toEqual([])
    expect(stalledRows(task.id)).toEqual([])
  })

  it("does not nudge a task that is running a turn", async () => {
    const { engine, runner } = newRunner()
    const task = await makeTask("Busy")
    updateTask(task.id, { status: "running", startedAt: new Date() })
    ;(runner as any).running.set(task.id, { taskId: task.id })
    await (runner as any).idleSweep(Date.now() + 60 * MIN)
    expect(turnsOf(engine, task)).toEqual([])
    expect(stalledRows(task.id)).toEqual([])
  })

  it("tells the owner about a task parked for input over a day, once", async () => {
    const { runner } = newRunner()
    const task = await makeTask("Parked for days")
    updateTask(task.id, { status: "needs_input", startedAt: new Date() })
    const actions = vi.spyOn(runner as any, "emitTasksChanged")
    await (runner as any).idleSweep(Date.now() + 25 * 3_600_000)
    expect((runner as any).idleTold.has(`owner-wait:${task.id}`)).toBe(true)
    expect(actions).toHaveBeenCalled()
    const told = (runner as any).idleTold.get(`owner-wait:${task.id}`)
    await (runner as any).idleSweep(Date.now() + 25 * 3_600_000 + MIN)
    expect((runner as any).idleTold.get(`owner-wait:${task.id}`)).toBe(told)
  })
})

describe.skipIf(!process.versions.electron)("a message for a task chat that already runs a turn", () => {
  it("waits for that turn and then starts: no failed run, no false failed update", async () => {
    const engine = fakeEngine()
    let streaming = true
    const runner = new ProjectTaskRunner({
      startTurn: engine.startTurn, coalesceMs: 0, isStreaming: async () => streaming, broker: new QuestionBroker(), turnWait: { pollMs: 5, maxMs: 5_000 },
    })
    const task = await makeTask("Owner typing in the chat")
    updateTask(task.id, { status: "needs_input", startedAt: new Date() })
    await runner.sendToTask(task.id, "please also add the footer", "after_turn", origin)
    await new Promise((r) => setTimeout(r, 80))
    expect(turnsOf(engine, task)).toEqual([])
    expect(getTask(task.id)!.status).toBe("running")
    expect(getTask(task.id)!.lastError).toBeNull()
    streaming = false
    await waitFor(() => turnsOf(engine, task).length, (n) => n >= 1)
    expect(turnsOf(engine, task)[0]!.prompt).toContain("please also add the footer")
    await waitFor(() => getTask(task.id)!.status, (status) => status !== "running")
    expect(getTask(task.id)!.lastError ?? "").not.toContain("already running a turn")
    expect(engine.orchestratorPrompts.join("\n")).not.toContain("already running a turn")
    expect(engine.orchestratorPrompts.join("\n")).not.toMatch(/Opening page.*is failed/)
  })

  it("a second message sent while it waits is queued behind the first, not refused", async () => {
    const engine = fakeEngine()
    let streaming = true
    const runner = new ProjectTaskRunner({
      startTurn: engine.startTurn, coalesceMs: 0, isStreaming: async () => streaming, broker: new QuestionBroker(), turnWait: { pollMs: 5, maxMs: 5_000 },
    })
    const task = await makeTask("Two messages")
    updateTask(task.id, { status: "needs_input", startedAt: new Date() })
    await runner.sendToTask(task.id, "first", "after_turn", origin)
    const second = await runner.sendToTask(task.id, "second", "after_turn", origin)
    expect(second.delivery).toMatchObject({ mode: "after_turn", queued: true })
    streaming = false
    await waitFor(() => engine.taskInputs.map((input) => input.prompt).join("\n"), (text) => text.includes("first") && text.includes("second"))
  })

  it("parks the task and keeps the message when that turn never ends, still without a failure", async () => {
    const engine = fakeEngine()
    const runner = new ProjectTaskRunner({
      startTurn: engine.startTurn, coalesceMs: 0, isStreaming: async () => true, broker: new QuestionBroker(), turnWait: { pollMs: 5, maxMs: 40 },
    })
    const task = await makeTask("Endless turn")
    updateTask(task.id, { status: "needs_input", startedAt: new Date() })
    await runner.sendToTask(task.id, "do not lose me", "after_turn", origin)
    await waitFor(() => listPendingMessages(task.id).length, (n) => n === 1)
    await waitFor(() => (runner as any).running.has(task.id), (running) => !running)
    expect(getTask(task.id)).toMatchObject({ status: "needs_input", lastError: null })
    expect(turnsOf(engine, task)).toEqual([])
    expect(listPendingMessages(task.id)[0]!.text).toBe("do not lose me")
  })
})
