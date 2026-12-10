/**
 * Task reports, usage-limit failures, retry on another engine and restart
 * recovery of the project task runner, against a real SQLite database (all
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
function deliver(chatId: string, summary = "Done.") {
  const task = getTaskByChat(chatId)!
  updateTask(task.id, { report: { status: "completed", summary, filesChanged: [], tests: [], nextSteps: [] } })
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

async function waitFor<T>(read: () => T, ok: (v: T) => boolean, timeoutMs = 5_000): Promise<T> {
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
      idempotencyKey: `reports-${keys}`,
    },
    { createWorkspace: fakeCreateWorkspace as any },
  )
  return task
}

const REAL_REPORT = { status: "completed" as const, summary: "Crawler done: 4.5k chars of detail", filesChanged: ["crawler.py"], tests: [], nextSteps: ["Review the crawler flag"] }
const LIMIT_ERROR = "You've hit your weekly limit · resets Nov 10, 5pm (UTC)"

/** A run row as a process that died mid-turn leaves it (see runs/__tests__/recovery.test.ts). */
function insertDeadRun(task: { taskChatId: string; taskSubChatId: string | null }, events: Array<Record<string, unknown>> = []) {
  const id = crypto.randomUUID()
  const at = Date.now() - 60_000
  getSqlite()
    .prepare(
      `INSERT INTO runs (id, client_message_id, request_hash, sub_chat_id, chat_id, target, provider, status, owner_epoch,
                         last_seq, input_json, accepted_at, started_at, finished_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'project-task', 'claude-code', 'running', 0, ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(id, `msg-${id}`, `hash-${id}`, task.taskSubChatId, task.taskChatId, events.length,
      JSON.stringify({ runtimeKind: "test", input: { prompt: "p" } }), at, at, at, at)
  const insert = getSqlite().prepare("INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
  events.forEach((chunk, index) => insert.run(id, index + 1, chunk.type, JSON.stringify(chunk), at))
  return id
}

beforeAll(() => {
  if (!process.versions.electron) return
  state.dir = mkdtempSync(join(tmpdir(), "gora-task-reports-"))
  installRuntime(createTestRuntime({ profileRoot: state.dir }))
  const db = getDatabase()
  projectId = db.insert(projects).values({ name: "Demo", path: state.dir }).returning().get().id
  orchestratorChatId = ensureProjectChat(projectId, { provider: "kimi", model: null }).chat.id
})

afterAll(() => {
  if (!state.dir) return
  rmSync(state.dir, { recursive: true, force: true })
})

// better-sqlite3 is compiled for Electron; plain Node runs skip this suite.
describe.skipIf(!process.versions.electron)("task reports across turns (fake engine, real SQLite)", () => {
  it("a follow-up that ends without task_report keeps the agent's real report", async () => {
    let turn = 0
    const { runner, orchestratorPrompts } = fakeEngine((input) => {
      turn += 1
      if (turn === 1) {
        append(input.subChatId, "assistant", "Wrote the crawler.")
        updateTask(getTaskByChat(input.chatId)!.id, { report: REAL_REPORT })
      } else {
        append(input.subChatId, "user", input.prompt)
        append(input.subChatId, "assistant", "Renamed the flag as asked.")
      }
      return { failed: false, errorText: null }
    })
    const task = await makeTask("T14 crawler")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
    await waitFor(() => orchestratorPrompts.length, (n) => n === 1)

    await runner.sendToTask(task.id, "Rename the --all flag to --full")
    await waitFor(() => orchestratorPrompts.length, (n) => n === 2)
    const after = getTask(task.id)!
    expect(after.status).toBe("done")
    expect(after.report).toMatchObject(REAL_REPORT)
    expect(after.report?.generated).toBeFalsy()
    // The update still says what the follow-up turn left, and marks the report as the earlier one.
    expect(orchestratorPrompts[1]).toContain("The agent did not call task_report. Its last message:\n\nRenamed the flag as asked.")
    expect(orchestratorPrompts[1]).toContain(`Earlier report (completed): ${REAL_REPORT.summary}`)
  })

  it("a new report in the follow-up replaces the earlier one", async () => {
    let turn = 0
    const { runner, orchestratorPrompts } = fakeEngine((input) => {
      turn += 1
      updateTask(getTaskByChat(input.chatId)!.id, { report: { ...REAL_REPORT, summary: `Report of turn ${turn}` } })
      return { failed: false, errorText: null }
    })
    const task = await makeTask("Two reports")
    runner.enqueue(task.id)
    await waitFor(() => orchestratorPrompts.length, (n) => n === 1)
    await runner.sendToTask(task.id, "One more thing")
    await waitFor(() => orchestratorPrompts.length, (n) => n === 2)
    expect(getTask(task.id)!.report?.summary).toBe("Report of turn 2")
    expect(orchestratorPrompts[1]).toContain("Report (completed): Report of turn 2")
    expect(orchestratorPrompts[1]).not.toContain("Earlier report")
  })

  it("a retry that succeeds is not judged by the failed turn's generated report", async () => {
    let turn = 0
    const { runner } = fakeEngine((input) => {
      turn += 1
      if (turn === 1) return { failed: true, errorText: "Provider crashed" }
      append(input.subChatId, "assistant", "Done on the second try.")
      deliver(input.chatId, "Fixed on the second try")
      return { failed: false, errorText: null }
    })
    const task = await makeTask("Flaky", "codex")
    runner.enqueue(task.id)
    const failed = await waitFor(() => getTask(task.id)!, (t) => t.status === "failed")
    expect(failed.report).toMatchObject({ generated: true, status: "blocked" })
    await runner.retryTask(task.id)
    const done = await waitFor(() => getTask(task.id)!, (t) => t.status !== "failed" && t.status !== "queued" && t.status !== "running")
    expect(done.status).toBe("done")
    expect(done.report).toMatchObject({ summary: "Fixed on the second try" })
    expect(done.report?.generated).toBeFalsy()
  })
})

describe.skipIf(!process.versions.electron)("a task that stops on its provider's usage limit", () => {
  it("tells the main chat in one line and runs again on another provider as the same task", async () => {
    const { runner, orchestratorPrompts, taskTurns } = fakeEngine((input) => {
      if (input.provider === "claude-code") return { failed: true, errorText: LIMIT_ERROR }
      append(input.subChatId, "assistant", "Crawled 14 sources.")
      updateTask(getTaskByChat(input.chatId)!.id, { report: REAL_REPORT })
      return { failed: false, errorText: null }
    })
    const task = await makeTask("T11 crawler")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!, (t) => t.status === "failed")
    await waitFor(() => orchestratorPrompts.length, (n) => n === 1)
    const update = orchestratorPrompts[0]!
    expect(update.split("\n")).toHaveLength(2)
    expect(update).toMatch(/^\[Task update\] "T11 crawler" \(.*claude-code\/sonnet\) is failed\.\nClaude Code \(claude-code\) is limited until 10 Nov, \d\d:\d\d \([^)]+\): usage limit reached\./)
    expect(update).toContain(`action=retry {taskId: "${task.id}", provider: …}`)
    expect(update).not.toContain("weekly limit")

    const retried = await runner.retryTask(task.id, { provider: "kimi", model: null, effort: null })
    expect(retried.id).toBe(task.id)
    const done = await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
    expect(done).toMatchObject({ provider: "kimi", model: null, taskChatId: task.taskChatId })
    expect(taskTurns.map((turn) => [turn.chatId, turn.provider])).toEqual([[task.taskChatId, "claude-code"], [task.taskChatId, "kimi"]])
    // The new engine is told it took the task over, then gets the brief again.
    expect(taskTurns[1]!.prompt).toMatch(/^\[This task was started on claude-code and continues on you \(kimi\)\. .*inspect the working folder.*\]\n\n# T11 crawler/s)
    expect(done.report).toMatchObject(REAL_REPORT)
  })

  it("stores the effort chosen for the new engine", async () => {
    const { runner, taskTurns } = fakeEngine((input) => {
      if (input.provider === "claude-code") return { failed: true, errorText: LIMIT_ERROR }
      deliver(input.chatId)
      return { failed: false, errorText: null }
    })
    const task = await makeTask("With effort")
    runner.enqueue(task.id)
    await waitFor(() => getTask(task.id)!, (t) => t.status === "failed")
    await runner.retryTask(task.id, { provider: "kimi", model: "kimi-code/k3", effort: "high" })
    await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
    expect(getTask(task.id)).toMatchObject({ provider: "kimi", model: "kimi-code/k3", effort: "high" })
    expect(taskTurns.at(-1)).toMatchObject({ provider: "kimi", model: "kimi-code/k3", effort: "high" })
  })

  it("a cancelled task can be retried on another engine instead of being created again", async () => {
    const { runner, taskTurns } = fakeEngine((input) => {
      append(input.subChatId, "assistant", "Done.")
      deliver(input.chatId)
      return { failed: false, errorText: null }
    })
    const task = await makeTask("Cancelled then retried")
    await runner.dismissTask(task.id)
    expect(getTask(task.id)!.status).toBe("cancelled")
    // The owner's «Повторить» leaves a hidden task alone; the main agent's action=retry reopens it.
    await expect(runner.retryTask(task.id, { provider: "codex", model: null })).rejects.toThrow(/cancelled task cannot be retried/)
    await runner.retryTask(task.id, { provider: "codex", model: null }, { reopenCancelled: true })
    const done = await waitFor(() => getTask(task.id)!, (t) => t.status === "done")
    expect(done.provider).toBe("codex")
    expect(taskTurns).toHaveLength(1)
    // It is no longer a hidden task once it ran again and is cancelled anew.
    await runner.cancelTask(task.id)
    const { getTaskExecutionView } = await import("../execution-view")
    expect(getTaskExecutionView(getTask(task.id)!).dismissed).toBe(false)
  })
})

describe.skipIf(!process.versions.electron)("tasks interrupted by a server restart", () => {
  it("resumes a merely interrupted task and, once, an uncertain one with a note to check, and tells the main chat about both", async () => {
    const interrupted = await makeTask("T10 importer")
    const uncertain = await makeTask("Migration")
    const old = await makeTask("Parked by an earlier restart")
    for (const task of [interrupted, uncertain]) {
      append(task.taskSubChatId!, "assistant", "Working on it.")
      updateTask(task.id, { status: "running", startedAt: new Date() })
    }
    updateTask(old.id, { status: "needs_input", lastError: INTERRUPTED_BY_RESTART })
    insertDeadRun(interrupted)
    insertDeadRun(uncertain, [{ type: "tool-input-available", toolCallId: "call-1", toolName: "Read", input: { file_path: "/tmp/x" } }])

    // What a start does: reconcile the dead runs, then start the task runner.
    const recovered = recoverInterruptedRunsOnStartup({ sqlite: () => getSqlite(), log: () => {} })
    expect(recovered).toMatchObject({ interrupted: 1, uncertain: 1 })
    expect(getTask(interrupted.id)).toMatchObject({ status: "needs_input", lastError: INTERRUPTED_BY_RESTART })

    const { runner, taskTurns, updates, orchestratorPrompts } = fakeEngine((input) => {
      append(input.subChatId, "assistant", "Finished the import.")
      updateTask(getTaskByChat(input.chatId)!.id, { report: REAL_REPORT })
      return { failed: false, errorText: null }
    })
    runner.start()
    try {
      await waitFor(() => getTask(interrupted.id)!, (t) => t.status === "done")
      await waitFor(() => getTask(uncertain.id)!, (t) => t.status === "done")
      expect(taskTurns).toHaveLength(2)
      const interruptedTurn = taskTurns.find((turn) => turn.chatId === interrupted.taskChatId)!
      expect(interruptedTurn.prompt).toContain("Continue working on this task from where you stopped (the previous run was interrupted)")

      // The uncertain one continues once, and its turn starts with the note to check what the cut-off call left behind.
      const uncertainTurn = taskTurns.find((turn) => turn.chatId === uncertain.taskChatId)!
      expect(uncertainTurn.prompt).toContain("its result is unknown")
      expect(uncertainTurn.prompt).toContain("do not re-run a command blindly")
      // A task parked by an earlier start is none of this restart's business.
      expect(getTask(old.id)).toMatchObject({ status: "needs_input", lastError: INTERRUPTED_BY_RESTART })

      await waitFor(() => updates(), (text) => text.includes("T10 importer") && text.includes("Migration") && text.includes("is done"))
      const text = updates()
      expect(text).toContain('"T10 importer"')
      expect(text).toContain("The server restarted while this task was running. Gora put it back in the queue and it continues from where it stopped")
      expect(text).toContain("The server restarted in the middle of a tool call of this task. Gora put it back in the queue (at most twice within half an hour)")
      expect(text).not.toContain("Parked by an earlier restart")
      expect(orchestratorPrompts.every((prompt) => prompt.startsWith(TASK_UPDATE_PREFIX))).toBe(true)
    } finally {
      runner.stop()
    }
  })

  it("settles a task whose dead run had already reported instead of running it again", async () => {
    const reported = await makeTask("Reported before the restart")
    append(reported.taskSubChatId!, "assistant", "Done, reporting.")
    updateTask(reported.id, { status: "running", startedAt: new Date() })
    const deadRun = insertDeadRun(reported)
    updateTask(reported.id, { report: { ...REAL_REPORT, runId: deadRun } })
    recoverInterruptedRunsOnStartup({ sqlite: () => getSqlite(), log: () => {} })
    expect(getTask(reported.id)).toMatchObject({ status: "needs_input", lastError: INTERRUPTED_BY_RESTART })

    const { runner, taskTurns, updates } = fakeEngine(() => ({ failed: false, errorText: null }))
    runner.start()
    try {
      await waitFor(() => getTask(reported.id)!, (t) => t.status === "done")
      await waitFor(() => updates(), (text) => text.includes("Reported before the restart"))
      expect(taskTurns).toEqual([])
    } finally {
      runner.stop()
    }
  })

  it("does not put a task back in the queue again and again: one that was resumed twice within half an hour already stays parked", async () => {
    const looping = await makeTask("Takes the server down")
    append(looping.taskSubChatId!, "assistant", "Working on it.")
    updateTask(looping.id, { status: "running", startedAt: new Date() })
    insertDeadRun(looping)
    // Restarts already put it back in the queue twice just now (the runner counts that), and it was interrupted again.
    kv.set(`task_restart_resumes:${looping.id}`, `2@${Date.now()}`)
    recoverInterruptedRunsOnStartup({ sqlite: () => getSqlite(), log: () => {} })

    const { runner, taskTurns, updates } = fakeEngine(() => ({ failed: false, errorText: null }))
    runner.start()
    try {
      await waitFor(() => updates(), (text) => text.includes("Takes the server down"))
      expect(taskTurns).toEqual([])
      expect(getTask(looping.id)!.status).toBe("needs_input")
      expect(updates()).toContain("did not continue it by itself")
    } finally {
      runner.stop()
    }
  })

  it("puts a task back in the queue at once after a second restart too: only the third repeat in half an hour stays parked", async () => {
    const twice = await makeTask("Cut by two restarts")
    append(twice.taskSubChatId!, "assistant", "Working on it.")
    updateTask(twice.id, { status: "running", startedAt: new Date() })
    insertDeadRun(twice)
    kv.set(`task_restart_resumes:${twice.id}`, `1@${Date.now()}`)
    recoverInterruptedRunsOnStartup({ sqlite: () => getSqlite(), log: () => {} })

    const { runner, taskTurns } = fakeEngine((input) => {
      append(input.subChatId, "assistant", "Finished.")
      updateTask(getTaskByChat(input.chatId)!.id, { report: REAL_REPORT })
      return { failed: false, errorText: null }
    })
    runner.start()
    try {
      await waitFor(() => getTask(twice.id)!, (t) => t.status === "done")
      expect(taskTurns[0]!.prompt).toContain("Continue working on this task from where you stopped")
    } finally {
      runner.stop()
    }
  })

  it("resumes counted long ago do not count: two cuts a day apart are not a crash loop", async () => {
    const spaced = await makeTask("Cut a day apart")
    append(spaced.taskSubChatId!, "assistant", "Working on it.")
    updateTask(spaced.id, { status: "running", startedAt: new Date() })
    insertDeadRun(spaced)
    kv.set(`task_restart_resumes:${spaced.id}`, `2@${Date.now() - 24 * 3_600_000}`)
    recoverInterruptedRunsOnStartup({ sqlite: () => getSqlite(), log: () => {} })

    const { runner } = fakeEngine((input) => {
      append(input.subChatId, "assistant", "Finished.")
      updateTask(getTaskByChat(input.chatId)!.id, { report: REAL_REPORT })
      return { failed: false, errorText: null }
    })
    runner.start()
    try {
      await waitFor(() => getTask(spaced.id)!, (t) => t.status === "done")
    } finally {
      runner.stop()
    }
  })

  it("a task cut in the middle of a Bash call is not resumed by itself: it stays parked and the main chat is told", async () => {
    const rollout = await makeTask("Rollout")
    append(rollout.taskSubChatId!, "assistant", "Deploying.")
    updateTask(rollout.id, { status: "running", startedAt: new Date() })
    insertDeadRun(rollout, [{ type: "tool-input-available", toolCallId: "call-9", toolName: "Bash", input: { command: "ssh host ./rollout.sh" } }])
    recoverInterruptedRunsOnStartup({ sqlite: () => getSqlite(), log: () => {} })

    const { runner, taskTurns, updates } = fakeEngine(() => ({ failed: false, errorText: null }))
    runner.start()
    try {
      await waitFor(() => updates(), (text) => text.includes("Rollout"))
      expect(taskTurns).toEqual([])
      expect(getTask(rollout.id)!.status).toBe("needs_input")
      expect(updates()).toContain("did not continue the task by itself")
    } finally {
      runner.stop()
    }
  })

  it("an uncertain task that was resumed already stays parked and the main chat is told", async () => {
    const again = await makeTask("Cut off twice")
    append(again.taskSubChatId!, "assistant", "Working on it.")
    updateTask(again.id, { status: "running", startedAt: new Date() })
    insertDeadRun(again, [{ type: "tool-input-available", toolCallId: "call-2", toolName: "Bash", input: { command: "make e2e" } }])
    kv.set(`task_restart_resumes:${again.id}`, `2@${Date.now()}`)
    recoverInterruptedRunsOnStartup({ sqlite: () => getSqlite(), log: () => {} })

    const { runner, taskTurns, updates } = fakeEngine(() => ({ failed: false, errorText: null }))
    runner.start()
    try {
      await waitFor(() => updates(), (text) => text.includes("Cut off twice"))
      expect(taskTurns).toEqual([])
      expect(getTask(again.id)!.status).toBe("needs_input")
      expect(updates()).toContain("Gora did not continue the task by itself")
    } finally {
      runner.stop()
    }
  })

  it("does nothing on a start that found no dead run", async () => {
    const parked = await makeTask("Still parked")
    updateTask(parked.id, { status: "needs_input", lastError: INTERRUPTED_BY_RESTART })
    recoverInterruptedRunsOnStartup({ sqlite: () => getSqlite(), log: () => {} })
    const { runner, taskTurns, orchestratorPrompts } = fakeEngine(() => ({ failed: false, errorText: null }))
    runner.start()
    try {
      await new Promise((r) => setTimeout(r, 150))
      expect(taskTurns).toEqual([])
      expect(orchestratorPrompts).toEqual([])
      expect(getTask(parked.id)!.status).toBe("needs_input")
    } finally {
      runner.stop()
    }
  })
})
