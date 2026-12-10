/**
 * What the project's main chat is spared: automatic orchestrator turns that
 * decide nothing, updates arriving one by one, a turn that takes the chat from
 * the owner, and a stop Gora asked for being reported as a failure. Real SQLite
 * (all migrations), fake engine; runs through `npm test` (Electron's Node).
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
import { createProjectTask, ensureProjectChat, getOrchestratorSubChat, getTask, getTaskByChat, updateTask } from "../repository"
import { ProjectTaskRunner, type EngineTurnHandle, type EngineTurnInput, requestWakeOnDone } from "../runner"
import { SubChatBusyError } from "../../runs/registry"
import { clearCancelIntent, hasCancelIntent, markCancelIntent } from "../../runs/cancel-intent"
import { installRuntime } from "../../../runtime"
import { createTestRuntime } from "../../../runtime/testing"
import { registerHeadroomSource } from "../concurrency"

registerHeadroomSource(async () => new Map())

let projectId = ""
let orchestratorChatId = ""

async function fakeCreateWorkspace(input: any, context: any) {
  const db = getDatabase()
  const chat = db.insert(chats).values({ id: context.workspaceId, name: input.name, projectId: input.projectId, kind: "workspace", worktreePath: state.dir }).returning().get()
  const sub = db.insert(subChats).values({
    chatId: chat.id, mode: input.mode,
    messages: JSON.stringify([{ id: "m1", role: "user", parts: [{ type: "text", text: input.initialMessage }] }]),
  }).returning().get()
  return { ...chat, subChats: [sub] } as any
}

function append(subChatId: string, role: "user" | "assistant", text: string) {
  const db = getDatabase()
  const row = db.select().from(subChats).where(eq(subChats.id, subChatId)).get()!
  const messages = JSON.parse(row.messages)
  messages.push({ id: crypto.randomUUID(), role, parts: [{ type: "text", text }] })
  db.update(subChats).set({ messages: JSON.stringify(messages) }).where(eq(subChats.id, subChatId)).run()
}

async function waitFor<T>(read: () => T, ok: (v: T) => boolean, timeoutMs = 4_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = read()
    if (ok(value)) return value
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

let keys = 0
async function makeTask(title: string) {
  keys += 1
  const { task } = await createProjectTask({
    orchestratorChatId, title,
    brief: { objective: title, inputFiles: [], constraints: [], successCriteria: [] },
    provider: "claude-code", model: "sonnet", idempotencyKey: `relay-${keys}`,
  }, { createWorkspace: fakeCreateWorkspace as any })
  return task
}

const CLEAN = { status: "completed" as const, summary: "Added the pagination tests", filesChanged: ["a.test.ts"], tests: [{ command: "npm test", result: "pass" as const }], nextSteps: [] }

type Outcome = { failed: boolean; errorText: string | null; cancelled?: boolean }

interface Engine {
  runner: ProjectTaskRunner
  prompts: string[]
  taskTurns: EngineTurnInput[]
}

function engine(options: {
  task: (input: EngineTurnInput, turn: number) => Promise<Outcome> | Outcome
  orchestrator?: (input: EngineTurnInput, call: number) => Promise<EngineTurnHandle>
  /** Is this sub-chat running a turn (the owner talking in it)? */
  streaming?: (subChatId: string) => boolean
  coalesceMs?: number
  busyRetryMs?: number
}): Engine {
  const prompts: string[] = []
  const taskTurns: EngineTurnInput[] = []
  let orchestratorCalls = 0
  const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
    if (input.chatId === orchestratorChatId) {
      orchestratorCalls += 1
      if (options.orchestrator) return options.orchestrator(input, orchestratorCalls)
      prompts.push(input.prompt)
      return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
    }
    taskTurns.push(input)
    const turn = taskTurns.length
    return { done: Promise.resolve(options.task(input, turn)), cancel: () => {} }
  }
  const runner = new ProjectTaskRunner({
    startTurn, isStreaming: async (subChatId) => options.streaming?.(subChatId) ?? false,
    coalesceMs: options.coalesceMs ?? 0, busyRetryMs: options.busyRetryMs ?? 30,
  })
  return { runner, prompts, taskTurns }
}

function orchestratorTranscript(): string {
  const sub = getOrchestratorSubChat(orchestratorChatId)!
  return getDatabase().select().from(subChats).where(eq(subChats.id, sub.id)).get()!.messages
}

beforeAll(() => {
  if (!process.versions.electron) return
  state.dir = mkdtempSync(join(tmpdir(), "gora-orchestrator-relay-"))
  installRuntime(createTestRuntime({ profileRoot: state.dir }))
  const db = getDatabase()
  projectId = db.insert(projects).values({ name: "Demo", path: state.dir }).returning().get().id
  orchestratorChatId = ensureProjectChat(projectId, { provider: "kimi", model: null }).chat.id
})
afterAll(() => { if (state.dir) rmSync(state.dir, { recursive: true, force: true }) })

describe.skipIf(!process.versions.electron)("automatic orchestrator turns", () => {
  it("a task that finished cleanly costs no orchestrator turn: the chat gets a status line, the next turn gets the fact", async () => {
    const { runner, prompts } = engine({
      task: (input) => {
        const title = getTaskByChat(input.chatId)!.title
        if (title.startsWith("Broken")) return { failed: true, errorText: "boom" }
        append(input.subChatId, "assistant", "Done.")
        updateTask(getTaskByChat(input.chatId)!.id, { report: CLEAN })
        return { failed: false, errorText: null }
      },
    })
    // Another task of the same chat is still open, so a clean finish is only a status line.
    const sibling = await makeTask("Still open sibling")
    const task = await makeTask("Clean pagination task")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!.status, (s) => s === "done")
    await waitFor(() => orchestratorTranscript(), (text) => text.includes("Clean pagination task"))
    await pause(80)
    expect(prompts).toEqual([])
    expect(orchestratorTranscript()).toContain("Added the pagination tests")
    // The next update that does need the orchestrator carries the earlier fact along.
    const failing = await makeTask("Broken task")
    runner.enqueue(failing.id)
    await waitFor(() => prompts.length, (n) => n >= 1)
    expect(prompts[0]).toContain("Broken task")
    expect(prompts[0]).toContain("Also finished meanwhile")
    expect(prompts[0]).toContain("Clean pagination task")
    updateTask(sibling.id, { status: "cancelled" })
  })

  it("wakes the chat when its last open task finishes cleanly: nothing else would take the result further", async () => {
    const { runner, prompts } = engine({
      task: (input) => {
        append(input.subChatId, "assistant", "Done.")
        updateTask(getTaskByChat(input.chatId)!.id, { report: CLEAN })
        return { failed: false, errorText: null }
      },
    })
    const task = await makeTask("Last clean round")
    runner.enqueue(task.id)
    await waitFor(() => prompts.length, (n) => n >= 1)
    expect(prompts[0]).toContain("Last clean round")
  })

  it("wakes the chat on a clean finish it asked for, even with other tasks open", async () => {
    const { runner, prompts } = engine({
      task: (input) => {
        append(input.subChatId, "assistant", "Done.")
        updateTask(getTaskByChat(input.chatId)!.id, { report: CLEAN })
        return { failed: false, errorText: null }
      },
    })
    const sibling = await makeTask("Open while waiting")
    const task = await makeTask("Round the chat waits for")
    requestWakeOnDone(task.id)
    runner.enqueue(task.id)
    await waitFor(() => prompts.length, (n) => n >= 1)
    expect(prompts[0]).toContain("Round the chat waits for")
    updateTask(sibling.id, { status: "cancelled" })
  })

  it("keeps a decision going to the orchestrator: failed, partial and next steps are not skipped", async () => {
    const { runner, prompts } = engine({
      task: (input) => {
        append(input.subChatId, "assistant", "Partly.")
        updateTask(getTaskByChat(input.chatId)!.id, { report: { ...CLEAN, status: "partial", summary: "Half of it" } })
        return { failed: false, errorText: null }
      },
    })
    const task = await makeTask("Partial task")
    runner.enqueue(task.id)
    await waitFor(() => prompts.length, (n) => n >= 1)
    expect(prompts[0]).toContain("Partial task")
    expect(prompts[0]).toContain("Half of it")
  })

  it("gathers updates that arrive within the window into one turn", async () => {
    const { runner, prompts } = engine({ task: () => ({ failed: true, errorText: "boom" }), coalesceMs: 250 })
    const first = await makeTask("Gather one")
    const second = await makeTask("Gather two")
    const third = await makeTask("Gather three")
    for (const task of [first, second, third]) runner.enqueue(task.id)
    await waitFor(() => [first, second, third].every((t) => getTask(t.id)!.status === "failed"), Boolean)
    await pause(60)
    expect(prompts).toEqual([])
    await waitFor(() => prompts.length, (n) => n >= 1)
    await pause(120)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toMatch(/3 task updates/)
    for (const title of ["Gather one", "Gather two", "Gather three"]) expect(prompts[0]).toContain(title)
  })

  it("waits while the owner's turn holds the chat, then goes", async () => {
    let busy = true
    const { runner, prompts } = engine({ task: () => ({ failed: true, errorText: "boom" }), streaming: (subChatId) => busy && subChatId === getOrchestratorSubChat(orchestratorChatId)!.id })
    const task = await makeTask("Behind the owner")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!.status, (s) => s === "failed")
    await pause(150)
    expect(prompts).toEqual([])
    busy = false
    await waitFor(() => prompts.length, (n) => n >= 1)
    expect(prompts[0]).toContain("Behind the owner")
  })

  it("never takes the chat from a turn that started between the check and the start: yields and goes again", async () => {
    const seen: string[] = []
    const { runner } = engine({
      task: () => ({ failed: true, errorText: "boom" }),
      orchestrator: async (input, call) => {
        if (call === 1) throw new SubChatBusyError(input.subChatId)
        seen.push(input.prompt)
        return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      },
    })
    const task = await makeTask("Yields to the owner")
    runner.enqueue(task.id)
    await waitFor(() => seen.length, (n) => n >= 1)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain("Yields to the owner")
  })

  it("starts its turns only when the chat is idle (onlyIfIdle)", async () => {
    const inputs: EngineTurnInput[] = []
    const { runner } = engine({
      task: () => ({ failed: true, errorText: "boom" }),
      orchestrator: async (input) => {
        inputs.push(input)
        return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      },
    })
    const task = await makeTask("Idle only")
    runner.enqueue(task.id)
    await waitFor(() => inputs.length, (n) => n >= 1)
    expect(inputs[0]!.onlyIfIdle).toBe(true)
  })

  it("puts an update back when the owner's message took the chat during its turn", async () => {
    const seen: string[] = []
    const { runner } = engine({
      task: () => ({ failed: true, errorText: "boom" }),
      orchestrator: async (input, call) => {
        seen.push(input.prompt)
        // The first turn is superseded (cancelled by a newer message), the second one completes.
        const outcome: Outcome = call === 1 ? { failed: false, errorText: null, cancelled: true } : { failed: false, errorText: null }
        return { done: Promise.resolve(outcome), cancel: () => {} }
      },
    })
    const task = await makeTask("Superseded turn")
    runner.enqueue(task.id)
    await waitFor(() => seen.length, (n) => n >= 2)
    expect(seen[1]).toContain("Superseded turn")
  })
})

describe.skipIf(!process.versions.electron)("a stop Gora asked for", () => {
  it("is cancelled, not failed, and the orchestrator hears nothing about it", async () => {
    const { runner, prompts } = engine({
      task: (input) => {
        markCancelIntent(input.subChatId)
        return { failed: true, errorText: "claude-code engine process exited (SIGTERM)" }
      },
    })
    const task = await makeTask("Stopped on request")
    runner.enqueue(task.id)
    const done = await waitFor(() => getTask(task.id)!, (t) => t.status !== "queued" && t.status !== "running")
    expect(done.status).toBe("cancelled")
    await pause(80)
    expect(prompts).toEqual([])
    clearCancelIntent(task.taskSubChatId!)
  })

  it("a real crash (no stop was requested) is still a failure the orchestrator hears about", async () => {
    const { runner, prompts } = engine({ task: () => ({ failed: true, errorText: "claude-code engine process exited (SIGTERM)" }) })
    const task = await makeTask("Crashed")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!.status, (s) => s === "failed")
    await waitFor(() => prompts.length, (n) => n >= 1)
    expect(prompts[0]).toContain("Crashed")
  })

  it("a redirect marks the intent before it kills the turn, continues the task, and sends no failed update", async () => {
    let release!: (outcome: Outcome) => void
    const first = new Promise<Outcome>((resolve) => { release = resolve })
    const intentAtCancel: boolean[] = []
    const prompts: string[] = []
    const turns: EngineTurnInput[] = []
    const runner = new ProjectTaskRunner({
      coalesceMs: 0, isStreaming: async () => false,
      startTurn: async (input) => {
        if (input.chatId === orchestratorChatId) {
          prompts.push(input.prompt)
          return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
        }
        turns.push(input)
        if (turns.length === 1) {
          return { done: first, cancel: () => { intentAtCancel.push(hasCancelIntent(input.subChatId)); release({ failed: true, errorText: "Cancelled" }) } }
        }
        append(input.subChatId, "assistant", "Applied the correction.")
        updateTask(getTaskByChat(input.chatId)!.id, { report: { ...CLEAN, summary: "Applied the correction" } })
        return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
      },
    })
    const task = await makeTask("Redirected task")
    runner.enqueue(task.id)
    await waitFor(() => turns.length, (n) => n >= 1)
    await runner.sendToTask(task.id, "Use the other index", "interrupt")
    await waitFor(() => getTask(task.id)!.status, (s) => s === "done")
    expect(intentAtCancel).toEqual([true])
    expect(turns[1]!.prompt).toContain("Use the other index")
    await pause(80)
    expect(prompts.filter((prompt) => /failed|cancelled/i.test(prompt))).toEqual([])
    clearCancelIntent(task.taskSubChatId!)
  })
})
