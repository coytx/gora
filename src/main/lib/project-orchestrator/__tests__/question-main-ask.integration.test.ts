/**
 * The main agent's own question tool (AskUserQuestion on the project's main chat) is the owner's question: stored with no task,
 * announced to the owner relays (Telegram, board, card), answered at once for the engine and delivered as a new turn when the
 * owner answers. Also: an ask_owner escalation reaches the owner relays (Telegram's onOwnerQuestion / pendingOwnerQuestions).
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

import { chats, getDatabase, projects, subChats } from "../../db"
import { createProjectTask, ensureProjectChat, getOrchestratorSubChat } from "../repository"
import { QuestionBroker, installQuestionHooks, type BrokerHost } from "../question-broker"
import { getQuestion, listPendingQuestions } from "../question-store"
import { runAskOwnerAction, runQuestionsAction } from "../task-control"
import { setQuestionFastLane } from "../question-risk"
import { askOwnerQuestion, respondToolApproval, setQuestionHooks, MAIN_ASK_NOTE } from "../../engines/claude/approvals"
import { installRuntime } from "../../../runtime"
import { createTestRuntime } from "../../../runtime/testing"

let projectId = ""
let orchestratorChatId = ""
let mainSubChatId = ""
let seq = 0

const q = (question: string, options: string[] = []) => [{ question, header: "Q", options: options.map((label) => ({ label, description: "" })) }]

function fakeHost() {
  const calls = { main: [] as any[], sent: [] as any[], status: [] as string[], changed: [] as string[] }
  const host: BrokerHost = {
    enqueueForMain: (chatId, row) => { calls.main.push({ chatId, ...row }) },
    sendToTask: async (taskId, text) => { calls.sent.push({ taskId, text }) },
    taskChanged: (taskId) => { calls.changed.push(taskId) },
    postStatus: (_chatId, text) => { calls.status.push(text) },
  }
  return { host, calls }
}

async function fakeCreateWorkspace(input: any, context: any) {
  const db = getDatabase()
  const chat = db.insert(chats).values({ id: context.workspaceId, name: input.name, projectId: input.projectId, kind: "workspace", worktreePath: state.dir }).returning().get()
  const sub = db.insert(subChats).values({ chatId: chat.id, mode: input.mode, messages: JSON.stringify([]) }).returning().get()
  return { ...chat, subChats: [sub] } as any
}

beforeAll(() => {
  if (!process.versions.electron) return
  state.dir = mkdtempSync(join(tmpdir(), "gora-mainask-"))
  installRuntime(createTestRuntime({ profileRoot: state.dir }))
  projectId = getDatabase().insert(projects).values({ name: "MA", path: state.dir }).returning().get().id
  orchestratorChatId = ensureProjectChat(projectId, { provider: "codex", model: "gpt-5.3-codex/high" }).chat.id
  mainSubChatId = getOrchestratorSubChat(orchestratorChatId)!.id
  setQuestionFastLane(false)
})
afterAll(() => {
  setQuestionHooks(null)
  if (state.dir) rmSync(state.dir, { recursive: true, force: true })
})

describe.skipIf(!process.versions.electron)("the main agent's own question", () => {
  const ask = (broker: QuestionBroker, question = "Which payment rule applies?", options = ["A", "B"]) =>
    broker.openMain({ subChatId: mainSubChatId, runId: "run-1", toolUseId: `tu-${++seq}`, questions: q(question, options) })!

  it("is stored with no task, routed to the owner, and announced to the owner relays", () => {
    const broker = new QuestionBroker({ now: () => 5_000 })
    const { host, calls } = fakeHost()
    broker.bind(host)
    const heard: any[] = []
    broker.onOwnerQuestion((question) => heard.push(question))
    const question = ask(broker)
    expect(getQuestion(question.id)).toMatchObject({ taskId: null, source: "main_ask", state: "escalated", routedTo: "owner", orchestratorChatId, projectId, subChatId: mainSubChatId })
    expect(heard.map((item) => item.id)).toEqual([question.id])
    // What Telegram's pendingOwnerQuestions lists (the bridge filters the pending ones routed to the owner).
    expect(listPendingQuestions({}).filter((item) => item.routedTo === "owner").map((item) => item.id)).toContain(question.id)
    // The main agent is not woken for it: it is the one that asked.
    expect(calls.main).toEqual([])
    // The same tool call again is the same row.
    expect(broker.openMain({ subChatId: mainSubChatId, toolUseId: question.toolUseId, questions: q("again") })?.id).toBe(question.id)
  })

  it("is not taken for an ordinary chat or a task chat", async () => {
    const broker = new QuestionBroker()
    const task = (await createProjectTask({
      orchestratorChatId, title: "side", brief: { objective: "side", inputFiles: [], constraints: [], successCriteria: [] }, provider: "claude-code", idempotencyKey: `ma-${++seq}`,
    } as any, { createWorkspace: fakeCreateWorkspace as any })).task
    expect(broker.openMain({ subChatId: task.taskSubChatId!, toolUseId: "x1", questions: q("Hi?") })).toBeNull()
    expect(broker.openMain({ subChatId: "no-such-sub-chat", toolUseId: "x2", questions: q("Hi?") })).toBeNull()
  })

  it("the owner's answer starts a new turn of the main chat; the main agent cannot answer or re-escalate it", async () => {
    const broker = new QuestionBroker()
    const { host, calls } = fakeHost()
    broker.bind(host)
    const question = ask(broker, "Round amounts up or down?", ["Up", "Down"])
    expect(await broker.answer({ questionId: question.id, by: "main", text: "Up", rationale: "guess" })).toMatchObject({ ok: false })
    expect(broker.escalate({ questionId: question.id, question: "again" })).toMatchObject({ ok: false })
    expect(getQuestion(question.id)).toMatchObject({ state: "escalated" })
    expect(runAskOwnerAction({ questionId: question.id, question: "again" }, orchestratorChatId)).toMatchObject({ ok: false })
    const result = await broker.answer({ questionId: question.id, by: "owner", answers: { "Round amounts up or down?": "Down" } })
    expect(result).toMatchObject({ ok: true, delivered: "message" })
    expect(getQuestion(question.id)).toMatchObject({ state: "answered", answeredBy: "owner" })
    expect(calls.main).toHaveLength(1)
    expect(calls.main[0]).toMatchObject({ chatId: orchestratorChatId, kind: "question", decision: true, taskId: null, questionId: question.id })
    expect(calls.main[0].text).toContain("Round amounts up or down? → Down")
    expect(calls.sent).toEqual([])
    // The second answer loses.
    expect(await broker.answer({ questionId: question.id, by: "owner", text: "Up" })).toMatchObject({ ok: false })
    expect(calls.main).toHaveLength(1)
  })

  it("the engine tool answers at once with a note instead of holding the turn (hook path)", async () => {
    const broker = new QuestionBroker()
    broker.bind(fakeHost().host)
    installQuestionHooks(broker)
    const chunks: any[] = []
    const toolUseId = `tu-hook-${++seq}`
    const result = await askOwnerQuestion({ subChatId: mainSubChatId, toolUseId, questions: q("Charge VAT?", ["Yes", "No"]), emit: (chunk) => { chunks.push(chunk) } })
    expect(result).toMatchObject({ approved: false, message: MAIN_ASK_NOTE, detached: true })
    expect(chunks).toEqual([{ type: "ask-user-question", toolUseId, questions: q("Charge VAT?", ["Yes", "No"]), routed: true }])
    expect(respondToolApproval({ toolUseId, approved: true })).toBe(false)
    expect(listPendingQuestions({ orchestratorChatId }).find((item) => item.toolUseId === toolUseId)).toMatchObject({ source: "main_ask", routedTo: "owner", taskId: null })
    // The main agent reads it in its own list as the owner's, not as something to answer.
    const listed = runQuestionsAction({}, orchestratorChatId) as { pending: Array<{ source: string; routedTo: string }> }
    expect(listed.pending.find((item) => item.source === "main_ask")).toMatchObject({ routedTo: "owner" })
  })

  it("an ordinary chat keeps the engine's own wait", async () => {
    const broker = new QuestionBroker()
    broker.bind(fakeHost().host)
    installQuestionHooks(broker)
    const plain = getDatabase().insert(chats).values({ name: "plain", projectId, kind: "workspace" }).returning().get()
    const sub = getDatabase().insert(subChats).values({ chatId: plain.id, mode: "agent", messages: "[]" }).returning().get()
    const controller = new AbortController()
    const chunks: any[] = []
    const pending = askOwnerQuestion({ subChatId: sub.id, toolUseId: `tu-plain-${++seq}`, questions: q("Pick one"), emit: (chunk) => { chunks.push(chunk) }, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(chunks[0]).toMatchObject({ type: "ask-user-question" })
    expect(chunks[0].routed).toBeUndefined()
    controller.abort()
    expect(await pending).toMatchObject({ approved: false, message: "Turn cancelled" })
  })

  it("the sweeps and reminders cope with a question that has no task", () => {
    let now = 1_000_000
    const broker = new QuestionBroker({ now: () => now, ownerReminderMs: 60_000 })
    const { host, calls } = fakeHost()
    broker.bind(host)
    const question = ask(broker, "Which rounding?")
    expect(() => broker.expireDue()).not.toThrow()
    now += 61_000
    expect(() => broker.expireDue()).not.toThrow()
    expect(calls.status.some((line) => line.includes("Which rounding?"))).toBe(true)
    expect(getQuestion(question.id)).toMatchObject({ state: "escalated", routedTo: "owner", taskId: null })
    expect(calls.main).toEqual([])
  })

  it("a task question the main agent escalates with ask_owner reaches the owner relays (Telegram)", async () => {
    const broker = new QuestionBroker({ routing: () => "main-first" as any })
    const { host } = fakeHost()
    broker.bind(host)
    const heard: any[] = []
    broker.onOwnerQuestion((question) => heard.push(question))
    const task = (await createProjectTask({
      orchestratorChatId, title: "wallet", brief: { objective: "wallet", inputFiles: [], constraints: [], successCriteria: [] }, provider: "claude-code", idempotencyKey: `ma-${++seq}`,
    } as any, { createWorkspace: fakeCreateWorkspace as any })).task
    const opened = broker.open({ taskId: task.id, source: "ask_user", toolUseId: `tu-${++seq}`, questions: q("Pay out the bonus now?") } as any)!
    // Not the owner's yet: the main agent decides first (nothing posted to Telegram for it).
    const before = heard.length
    expect(getQuestion(opened.id)?.routedTo).toBe("main")
    expect(broker.escalate({ questionId: opened.id, question: "Pay out the bonus now?", options: ["Yes", "No"] })).toMatchObject({ ok: true })
    expect(heard.length).toBe(before + 1)
    expect(heard.at(-1)).toMatchObject({ id: opened.id, routedTo: "owner", state: "escalated" })
    expect(listPendingQuestions({}).filter((item) => item.routedTo === "owner").map((item) => item.id)).toContain(opened.id)
  })
})
