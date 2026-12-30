/** «Ответы в Telegram»: the per-chat switch, which turns are mirrored, where the answer goes. Needs Electron's Node. */
import Database from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { migrateDatabase, REPO_MIGRATIONS_DIR } from "../../db/migrate"
import * as schema from "../../db/schema"
import { MIRROR_KEY, ReplyMirror, type MirrorRun } from "../mirror"
import { TelegramService } from "../service"
import { TelegramStore } from "../store"
import { FakePort } from "./fake-port"
import { boundKv, createHarness, SKIP, type Harness } from "./harness"
import { FAKE_TOKEN, MockTelegramBotApi } from "./mock-bot-api"

const OWNER = 1001
const MEMBER = 2002
const GROUP = -100500
const CHAT = "chat-p-catalog"

describe.skipIf(SKIP)("ReplyMirror", () => {
  let h: Harness
  let runs: Map<string, MirrorRun>
  let bound: string[]
  let mirror: ReplyMirror
  let followedRuns: Set<string>
  beforeEach(async () => {
    h = await createHarness()
    await h.pair(OWNER, "owner", "Роман")
    await h.pair(MEMBER, "member", "Анна")
    runs = new Map()
    bound = []
    followedRuns = new Set()
    mirror = new ReplyMirror({
      kv: h.kv, store: h.store, port: h.port,
      run: (id) => runs.get(id) ?? null,
      chatName: () => "Каталог *beta*\nчат",
      boundChats: async () => bound,
      notify: (key, markdown) => h.gateway.bot.notify(key, markdown),
      followed: (runId) => followedRuns.has(runId),
      cutNote: () => "Full answer is in Gora.",
    })
  })
  afterEach(async () => { await h.close() })

  /** A finished turn of the Gora chat as the desktop (or the phone) sends it. */
  async function turn(options: { clientMessageId?: string; target?: string; parentRunId?: string | null; prompt?: string; subChatId?: string } = {}): Promise<string> {
    const target = await h.port.resolveTarget({ kind: "project", targetId: "p-catalog" })
    const started = await h.port.start(target, { prompt: options.prompt ?? "что нового", clientMessageId: options.clientMessageId ?? `web-${runs.size}` })
    await new Promise((resolve) => { const t = setInterval(() => { if (!h.port.isActive(target.subChatId)) { clearInterval(t); resolve(null) } }, 5) })
    runs.set(started.runId!, { id: started.runId!, subChatId: options.subChatId ?? target.subChatId, chatId: CHAT, clientMessageId: options.clientMessageId ?? `web-${runs.size}`, target: options.target ?? "workspace", parentRunId: options.parentRunId ?? null })
    return started.runId!
  }
  const ownerMessages = () => h.mock.sent(OWNER).length

  it("is off by default and the flag is per chat", () => {
    expect(mirror.enabled(CHAT)).toBe(false)
    mirror.set(CHAT, true)
    expect(mirror.enabled(CHAT)).toBe(true)
    expect(mirror.enabled("other-chat")).toBe(false)
    expect(h.kv.get(MIRROR_KEY(CHAT))).toBe("1")
    mirror.set(CHAT, false)
    expect(mirror.enabled(CHAT)).toBe(false)
    expect(h.kv.get(MIRROR_KEY(CHAT))).toBeNull()
  })

  it("sends nothing while the switch is off", async () => {
    const before = ownerMessages()
    await mirror.onRunStatus({ runId: await turn(), status: "completed" })
    expect(ownerMessages()).toBe(before)
  })

  it("the report of work asked in Telegram goes back with the switch off", async () => {
    const before = ownerMessages()
    await mirror.onRunStatus({ runId: await turn({ clientMessageId: "hub-notice:tg:n1:1" }), status: "completed" })
    await mirror.onRunStatus({ runId: await turn({ clientMessageId: "hub-notice:n2:1" }), status: "completed" })
    await h.gateway.bot.sender.idle()
    expect(ownerMessages()).toBe(before + 1)
  })

  /** A forum group the owner allowed, one topic of which talks to the Hub in the conversation of the next turn. */
  async function hubTopic(): Promise<{ key: string; subChatId: string }> {
    const key = `${GROUP}:7`
    const { subChatId } = await h.port.resolveTarget({ kind: "project", targetId: "p-catalog" })
    for (const topicId of [null, 7]) h.store.upsertChat({ chatId: GROUP, topicId, title: "Команда", kind: "supergroup", now: 1 })
    h.store.setChatAllowed(String(GROUP), true)
    h.store.setBinding({ chatKey: key, kind: "hub", targetId: "hub", subChatId, projectId: null, updatedBy: String(OWNER), now: 1 })
    return { key, subChatId }
  }
  const report = async (from: string, subChatId?: string) => {
    await mirror.onRunStatus({ runId: await turn({ clientMessageId: `hub-notice:tg:${from}/n1:1`, ...(subChatId ? { subChatId } : {}) }), status: "completed" })
    await h.gateway.bot.sender.idle()
  }

  it("the report of work asked in a group goes to that chat and thread, not to the owner", async () => {
    const { key } = await hubTopic()
    const before = ownerMessages()
    await report(key)
    expect(h.mock.sent(GROUP)).toHaveLength(1)
    expect(h.mock.sent(GROUP)[0]).toMatchObject({ threadId: 7 })
    expect(ownerMessages()).toBe(before)
  })

  it("goes to the owner when the group is no longer allowed, is unknown, or the report ran in another conversation", async () => {
    const { key, subChatId } = await hubTopic()
    let before = ownerMessages()
    await report(key, "the-owners-own-conversation")
    await report("-100999")
    h.store.setChatAllowed(String(GROUP), false)
    await report(key, subChatId)
    expect(h.mock.sent(GROUP)).toHaveLength(0)
    expect(ownerMessages()).toBe(before + 3)
  })

  it("the owner's own request never reaches a group, and a member's private chat gets no Hub report", async () => {
    await hubTopic()
    mirror.set(CHAT, true)
    h.store.upsertChat({ chatId: MEMBER, topicId: null, title: "Анна", kind: "private", now: 1 })
    const before = ownerMessages()
    const member = h.mock.sent(MEMBER).length
    await mirror.onRunStatus({ runId: await turn(), status: "completed" })
    await report(String(MEMBER))
    await h.gateway.bot.sender.idle()
    expect(h.mock.sent(GROUP)).toHaveLength(0)
    expect(h.mock.sent(MEMBER)).toHaveLength(member)
    expect(ownerMessages()).toBe(before + 2)
  })

  it("an owner who asked in their private chat gets the report there, whoever was paired first", async () => {
    await h.pair(3003, "owner", "Второй")
    h.store.upsertChat({ chatId: 3003, topicId: null, title: "Второй", kind: "private", now: 1 })
    const other = h.mock.sent(3003).length
    const before = ownerMessages()
    await report("3003")
    expect(h.mock.sent(3003)).toHaveLength(other + 1)
    expect(ownerMessages()).toBe(before)
  })

  it("sends the final answer once, under a header with the chat's name, to the owner's private chat", async () => {
    mirror.set(CHAT, true)
    const before = ownerMessages()
    const runId = await turn()
    await mirror.onRunStatus({ runId, status: "completed" })
    await h.gateway.bot.sender.idle()
    const sent = h.mock.sent(OWNER).slice(before)
    expect(sent).toHaveLength(1)
    // Markup in the name is flattened, the answer follows the header (not the tool step, not the stream).
    expect(sent[0]!.text).toContain("Каталог beta чат")
    expect(sent[0]!.text).toContain("Ответ: что нового")
    expect(h.mock.sent(MEMBER).length).toBe(1)
    // The same run announced twice is sent once.
    await mirror.onRunStatus({ runId, status: "completed" })
    expect(ownerMessages()).toBe(before + 1)
  })

  it("never goes to a bound group or to another person's private chat: only to the owner's own chat", async () => {
    mirror.set(CHAT, true)
    h.store.upsertChat({ chatId: GROUP, topicId: null, title: "Команда", kind: "supergroup", now: 1 })
    h.store.setChatAllowed(String(GROUP), true)
    bound = [String(GROUP), String(MEMBER)]
    const before = ownerMessages()
    const memberBefore = h.mock.sent(MEMBER).length
    await mirror.onRunStatus({ runId: await turn(), status: "completed" })
    await h.gateway.bot.sender.idle()
    expect(h.mock.sent(GROUP)).toHaveLength(0)
    expect(h.mock.sent(MEMBER)).toHaveLength(memberBefore)
    expect(ownerMessages()).toBe(before + 1)
  })

  it("a binding to the owner's private chat sends there once", async () => {
    mirror.set(CHAT, true)
    bound = [String(OWNER)]
    const before = ownerMessages()
    await mirror.onRunStatus({ runId: await turn(), status: "completed" })
    await h.gateway.bot.sender.idle()
    expect(ownerMessages()).toBe(before + 1)
  })

  it("skips a run the bot itself answered in Telegram (a Telegram message joined a desktop batch)", async () => {
    mirror.set(CHAT, true)
    const before = ownerMessages()
    const runId = await turn({ clientMessageId: "web-merged" })
    followedRuns.add(runId)
    await mirror.onRunStatus({ runId, status: "completed" })
    await h.gateway.bot.sender.idle()
    expect(ownerMessages()).toBe(before)
  })

  it("cuts a long answer at a paragraph break and says so; a short one is untouched", async () => {
    mirror.set(CHAT, true)
    const paragraph = "слово ".repeat(100).trim()
    h.port.engine = async function* () { yield { type: "text", delta: Array.from({ length: 12 }, () => paragraph).join("\n\n") } as const }
    const before = ownerMessages()
    await mirror.onRunStatus({ runId: await turn(), status: "completed" })
    await h.gateway.bot.sender.idle()
    const text = h.mock.sent(OWNER).slice(before)
    expect(text).toHaveLength(1)
    expect(text[0]!.text.length).toBeLessThanOrEqual(4096)
    expect(text[0]!.text).toContain("Full answer is in Gora.")
    expect(text[0]!.text).toContain("слово")
  })

  it("never duplicates a turn that came from Telegram, and skips failures, task runs and subagents", async () => {
    mirror.set(CHAT, true)
    const before = ownerMessages()
    await mirror.onRunStatus({ runId: await turn({ clientMessageId: "tg:1001:55" }), status: "completed" })
    await mirror.onRunStatus({ runId: await turn({ clientMessageId: "tg:-100500:7:55" }), status: "completed" })
    await mirror.onRunStatus({ runId: await turn(), status: "failed" })
    await mirror.onRunStatus({ runId: await turn(), status: "cancelled" })
    await mirror.onRunStatus({ runId: await turn({ target: "project-task" }), status: "completed" })
    await mirror.onRunStatus({ runId: await turn({ parentRunId: "run-x" }), status: "completed" })
    await mirror.onRunStatus({ runId: "unknown-run", status: "completed" })
    await h.gateway.bot.sender.idle()
    expect(ownerMessages()).toBe(before)
  })

  it("does not send an empty answer, and hides secrets the way the bot does", async () => {
    mirror.set(CHAT, true)
    const before = ownerMessages()
    h.port.engine = async function* () { yield { type: "tool", name: "Read" } as const }
    await mirror.onRunStatus({ runId: await turn(), status: "completed" })
    expect(ownerMessages()).toBe(before)
    h.port.secrets = ["hunter2-secret"]
    h.port.engine = async function* () { yield { type: "text", delta: "ключ hunter2-secret готов" } as const }
    await mirror.onRunStatus({ runId: await turn(), status: "completed" })
    await h.gateway.bot.sender.idle()
    const last = h.mock.sent(OWNER).at(-1)!.text
    expect(last).toContain("[secret:VAULT]")
    expect(last).not.toContain("hunter2-secret")
  })

  it("sends nowhere when nobody is bound and no owner is paired", async () => {
    mirror.set(CHAT, true)
    for (const user of h.store.listUsers()) h.store.removeUser(user.userId, Date.now())
    const total = h.mock.sent().length
    await mirror.onRunStatus({ runId: await turn(), status: "completed" })
    expect(h.mock.sent().length).toBe(total)
  })
})

describe.skipIf(SKIP)("the service and its run subscription", () => {
  let sqlite: Database.Database
  let mock: MockTelegramBotApi
  let port: FakePort
  let service: TelegramService
  let listener: ((payload: { runId: string; status: string }) => void) | null
  let unsubscribed: number
  const runs = new Map<string, MirrorRun>()

  beforeEach(async () => {
    sqlite = new Database(":memory:")
    migrateDatabase(drizzle(sqlite, { schema }) as never, REPO_MIGRATIONS_DIR)
    mock = new MockTelegramBotApi()
    const baseUrl = await mock.start()
    port = new FakePort()
    listener = null
    unsubscribed = 0
    runs.clear()
    service = new TelegramService({
      store: new TelegramStore(sqlite), kv: boundKv(sqlite), port, baseUrl: () => baseUrl,
      readToken: () => FAKE_TOKEN,
      gatewayOptions: { pollTimeoutSeconds: 1, botOptions: { gapMs: () => 0, editIntervalMs: 10, ownerLocale: () => "ru" } },
      mirror: { subscribe: (fn) => { listener = fn; return () => { unsubscribed += 1; listener = null } }, run: (id) => runs.get(id) ?? null, chatName: () => "Каталог" },
    })
  })
  afterEach(async () => { await service.shutdown(); await mock.stop(); sqlite.close() })

  it("the chat page's switch is hidden until the bot is on, survives, and is per chat", async () => {
    expect(service.mirrorState(CHAT)).toEqual({ available: false, enabled: false })
    await service.start()
    expect(service.mirrorState(CHAT)).toEqual({ available: true, enabled: false })
    expect(service.setMirror(CHAT, true)).toEqual({ available: true, enabled: true })
    expect(service.mirrorState(CHAT).enabled).toBe(true)
    expect(service.mirrorState("another").enabled).toBe(false)
    expect(service.setMirror(CHAT, false).enabled).toBe(false)
    await service.stop()
    expect(service.mirrorState(CHAT).available).toBe(false)
  })

  it("mirrors a finished run announced by the runtime to the paired owner, and stops listening when the bot stops", async () => {
    const { code } = service.issuePairing("owner")
    await service.start()
    mock.say({ chatId: OWNER, from: { id: OWNER, name: "Роман" }, text: `/start ${code}` })
    await mock.waitFor(() => mock.sent(OWNER).length === 1, 15000, "paired")
    expect(listener).not.toBeNull()
    service.setMirror(CHAT, true)
    const target = await port.resolveTarget({ kind: "project", targetId: "p-catalog" })
    const started = await port.start(target, { prompt: "привет", clientMessageId: "web-1" })
    runs.set(started.runId!, { id: started.runId!, subChatId: target.subChatId, chatId: CHAT, clientMessageId: "web-1", target: "workspace", parentRunId: null })
    await new Promise((resolve) => setTimeout(resolve, 80))
    listener!({ runId: started.runId!, status: "completed" })
    await mock.waitFor(() => mock.sent(OWNER).length === 2, 15000, "mirrored")
    expect(mock.sent(OWNER)[1]!.text).toContain("Каталог")
    expect(mock.sent(OWNER)[1]!.text).toContain("Ответ: привет")
    await service.stop()
    expect(unsubscribed).toBe(1)
    expect(listener).toBeNull()
  })
})
