/**
 * Task status while a background follow-up turn runs, against a real SQLite database (all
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
import { getRunRegistry } from "../../runs/registry"
import { notifyBackgroundFollowUpStarted } from "../../engines/claude/background-tail"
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
      idempotencyKey: `bgfollow-${keys}`,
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


describe("task status during a background follow-up turn", () => {
  function setup() {
    const startTurn = async (): Promise<EngineTurnHandle> => ({ done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} })
    const runner = new ProjectTaskRunner({ startTurn, coalesceMs: 0, isStreaming: async () => false })
    runner.start()
    return runner
  }
  const subChatOf = (taskChatId: string) => getDatabase().select().from(subChats).where(eq(subChats.chatId, taskChatId)).get()!.id

  it("is running for the duration of the turn and goes back to its wait when it ends without a report", async () => {
    const runner = setup()
    try {
      const task = await makeTask("TB5 like")
      updateTask(task.id, { status: "needs_input", finishedAt: null })
      let finish!: () => void
      const finished = new Promise<any>((resolve) => { finish = () => resolve({}) })
      const registry = getRunRegistry()
      vi.spyOn(registry, "whenFinished").mockReturnValue(finished)
      vi.spyOn(registry, "activeForSubChat").mockReturnValue(undefined as any)
      notifyBackgroundFollowUpStarted({ chatId: task.taskChatId, subChatId: subChatOf(task.taskChatId), runId: "run-follow" })
      expect(getTask(task.id)!.status).toBe("running")
      finish()
      await waitFor(() => getTask(task.id)!.status, (status) => status === "needs_input")
    } finally {
      runner.stop()
      vi.restoreAllMocks()
    }
  })

  it("keeps a status the turn itself set (a report) and leaves a task alone that is not parked", async () => {
    const runner = setup()
    try {
      const task = await makeTask("reported")
      updateTask(task.id, { status: "needs_input", finishedAt: null })
      let finish!: () => void
      const finished = new Promise<any>((resolve) => { finish = () => resolve({}) })
      vi.spyOn(getRunRegistry(), "whenFinished").mockReturnValue(finished)
      vi.spyOn(getRunRegistry(), "activeForSubChat").mockReturnValue(undefined as any)
      notifyBackgroundFollowUpStarted({ chatId: task.taskChatId, subChatId: subChatOf(task.taskChatId), runId: "run-2" })
      expect(getTask(task.id)!.status).toBe("running")
      updateTask(task.id, { status: "done", finishedAt: new Date() })
      finish()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(getTask(task.id)!.status).toBe("done")

      const other = await makeTask("not parked")
      updateTask(other.id, { status: "done", finishedAt: new Date() })
      notifyBackgroundFollowUpStarted({ chatId: other.taskChatId, subChatId: subChatOf(other.taskChatId), runId: "run-3" })
      expect(getTask(other.id)!.status).toBe("done")
    } finally {
      runner.stop()
      vi.restoreAllMocks()
    }
  })
})
