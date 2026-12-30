/**
 * The gateway end to end: real gateway, bot, store and auth over HTTP against the mock Telegram Bot API, with a fake
 * Gora (scripted engine) behind the port. Run with Electron's Node (better-sqlite3 ABI): `npm test -- src/main/lib/telegram`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { TgUpdate } from "../api"
import { echoEngine } from "./fake-port"
import { BOT_TAG, createHarness, SKIP, type Harness } from "./harness"

const OWNER = 1001
const ANNA = 2002
const BORIS = 3003
const STRANGER = 9999
const GROUP = -100500

const idOf = (update: TgUpdate): number => update.message!.message_id

describe.skipIf(SKIP)("telegram gateway end to end", () => {
  let h: Harness
  beforeEach(async () => { h = await createHarness() })
  afterEach(async () => { await h.close() })

  const finalOf = async (chatId: number, replyTo: number, predicate = (text: string) => text.startsWith("Ответ")) =>
    h.mock.waitForMessage(chatId, (m) => m.replyTo === replyTo && predicate(m.text))

  it("refuses an unknown user politely and invokes nothing", async () => {
    h.mock.say({ chatId: STRANGER, from: { id: STRANGER }, text: "привет, покажи проекты" })
    await h.mock.waitFor(() => h.mock.sent(STRANGER).length === 1, 15000, "refusal")
    expect(h.mock.lastText(STRANGER)).toBe("Доступ закрыт. Попросите владельца выдать код сопряжения.")
    h.mock.say({ chatId: STRANGER, from: { id: STRANGER }, text: "/projects" })
    await h.mock.waitFor(() => h.mock.sent(STRANGER).length === 2, 15000, "second refusal")
    expect(h.mock.lastText(STRANGER)).not.toContain("Catalog")
    expect(h.port.turns).toHaveLength(0)
    expect(h.store.lastAudit().some((row) => row.action === "denied" && row.userId === String(STRANGER) && !row.ok)).toBe(true)
    // In a group a stranger gets silence, even from an allowed one.
    await h.pair(OWNER, "owner")
    await h.allowGroup(GROUP, OWNER)
    const before = h.mock.sent(GROUP).length
    h.mock.say({ chatId: GROUP, from: { id: STRANGER }, text: `${BOT_TAG} кто тут?` })
    h.mock.say({ chatId: GROUP, from: { id: OWNER }, text: "/status" })
    await h.mock.waitFor(() => h.mock.sent(GROUP).length > before, 15000, "status")
    expect(h.mock.sent(GROUP).slice(before).every((m) => !m.text.includes("Доступ закрыт"))).toBe(true)
    expect(h.port.turns).toHaveLength(0)
  })

  it("pairs with a one-time code: wrong code, single use, lockout", async () => {
    const { code } = h.auth.issuePairing("member")
    h.mock.say({ chatId: ANNA, from: { id: ANNA, name: "Анна" }, text: "/start WRONGCOD" })
    await h.mock.waitFor(() => h.mock.sent(ANNA).length === 1, 15000, "invalid")
    expect(h.mock.lastText(ANNA)).toContain("Код не подошёл")
    h.mock.say({ chatId: ANNA, from: { id: ANNA, name: "Анна" }, text: `/start ${code}` })
    await h.mock.waitFor(() => h.mock.sent(ANNA).length === 2, 15000, "paired")
    expect(h.mock.lastText(ANNA)).toContain("подключены: участник")
    expect(h.store.getUser(String(ANNA))?.role).toBe("member")
    // The code burned: another person cannot use it.
    h.mock.say({ chatId: BORIS, from: { id: BORIS }, text: `/start ${code}` })
    await h.mock.waitFor(() => h.mock.sent(BORIS).length === 1, 15000, "burnt")
    expect(h.store.getUser(String(BORIS))).toBeNull()
    // Five wrong codes lock that user out for 15 minutes, even with a good code afterwards.
    const fresh = h.auth.issuePairing("viewer")
    for (let i = 0; i < 5; i++) h.mock.say({ chatId: STRANGER, from: { id: STRANGER }, text: `/start BADCODE${i}` })
    await h.mock.waitFor(() => h.mock.sent(STRANGER).length === 5, 15000, "five failures")
    h.mock.say({ chatId: STRANGER, from: { id: STRANGER }, text: `/start ${fresh.code}` })
    await h.mock.waitFor(() => h.mock.sent(STRANGER).length === 6, 15000, "locked")
    expect(h.mock.lastText(STRANGER)).toContain("Слишком много попыток")
    expect(h.store.getUser(String(STRANGER))).toBeNull()
    h.clock.now += 16 * 60_000
    const later = h.auth.issuePairing("viewer")
    h.mock.say({ chatId: STRANGER, from: { id: STRANGER }, text: `/start ${later.code}` })
    await h.mock.waitFor(() => h.store.getUser(String(STRANGER)) !== null, 15000, "paired after lockout")
  })

  it("DM with the hub: unbound shows the picker once, then streams a reply with the author kept out of the answer", async () => {
    await h.pair(OWNER, "owner", "Роман")
    const first = h.mock.say({ chatId: OWNER, from: { id: OWNER, name: "Роман" }, text: "привет" })
    const picker = await h.mock.waitForMessage(OWNER, (m) => m.text.startsWith("Куда писать"))
    expect(picker.keyboard.flat().map((b: { text: string }) => b.text)).toEqual(expect.arrayContaining(["◆ Hub", "▣ Catalog", "● Researcher"]))
    // A second message while unbound does not repeat the picker.
    h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "ещё раз" })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(h.mock.sent(OWNER).filter((m) => m.text.startsWith("Куда писать"))).toHaveLength(1)
    expect(h.port.turns).toHaveLength(0)
    expect(idOf(first)).toBeGreaterThan(0)

    h.mock.pressButton({ chatId: OWNER, from: { id: OWNER }, messageId: picker.messageId, data: "b:0" })
    await h.mock.waitFor(() => h.mock.message(OWNER, picker.messageId)!.text.startsWith("Привязано"), 15000, "bound")
    expect(h.store.getBinding(String(OWNER))).toMatchObject({ kind: "hub", targetId: "hub" })

    const ask = h.mock.say({ chatId: OWNER, from: { id: OWNER, name: "Роман" }, text: "Что на сегодня?" })
    const answer = await finalOf(OWNER, idOf(ask))
    expect(answer.text).toBe("Ответ: Что на сегодня?")
    // The agent saw who spoke; Telegram never shows that header back.
    expect(h.port.turns[0]!.prompt).toBe("[Telegram · private chat · from Роман (owner, id 1001)]\nЧто на сегодня?")
    expect(h.port.turns[0]!.target.kind).toBe("hub")
    expect(answer.text).not.toContain("[Telegram")
    // Streamed through one message: placeholder edited at least once (progress line), never one edit per word.
    const states = [...answer.edits, answer.text]
    // No bare "…" message: the first thing shown is real content.
    expect(states.every((text) => text.trim() !== "…" && text.trim() !== "")).toBe(true)
    expect(states.some((text) => text.includes("<blockquote>🛠️ Работаю с инструментом</blockquote>"))).toBe(true)
    expect(answer.edits.length).toBeLessThan(6)
    expect(h.kv.get("telegram.offset")).not.toBeNull()
  })

  it("a private answer shows typing and streams as a draft, then arrives as one real message; no bare placeholder is ever sent", async () => {
    await h.close()
    h = await createHarness({ botOptions: { drafts: true } })
    await h.pair(OWNER, "owner")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.engine = async function* () {
      yield { type: "tool", name: "Grep" }
      await new Promise((r) => setTimeout(r, 60))
      yield { type: "text", delta: "Нашёл " }
      await new Promise((r) => setTimeout(r, 60))
      yield { type: "text", delta: "ответ" }
      await new Promise((r) => setTimeout(r, 60))
    }
    const ask = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "найди" })
    const answer = await finalOf(OWNER, idOf(ask), (text) => text.includes("Нашёл ответ"))
    expect(h.mock.actions.some((a) => a.chatId === OWNER && a.action === "typing")).toBe(true)
    expect(h.mock.drafts[0]!.text).toBe("")
    expect(h.mock.drafts.some((d) => d.text.includes("🔎 Ищу в файлах"))).toBe(true)
    expect(h.mock.drafts.some((d) => d.text.includes("Нашёл"))).toBe(true)
    expect(new Set(h.mock.drafts.map((d) => d.draftId)).size).toBe(1)
    // Only the final message exists in the chat (the draft is ephemeral); it was not edited.
    const replies = h.mock.sent(OWNER).filter((m) => m.replyTo === idOf(ask))
    expect(replies).toHaveLength(1)
    expect(answer.edits).toHaveLength(0)
    expect(h.mock.sent(OWNER).some((m) => m.text.trim() === "…")).toBe(false)
  })

  it("without sendMessageDraft in the Bot API the answer is a real message that is edited", async () => {
    await h.close()
    h = await createHarness({ botOptions: { drafts: true } })
    h.mock.draftsUnsupported = true
    await h.pair(OWNER, "owner")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.engine = async function* () { yield { type: "text", delta: "первое " }; await new Promise((r) => setTimeout(r, 80)); yield { type: "text", delta: "второе" } }
    const ask = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "иди" })
    const answer = await finalOf(OWNER, idOf(ask), (text) => text.includes("второе"))
    expect(answer.text).toBe("первое второе")
    expect(h.mock.sent(OWNER).filter((m) => m.replyTo === idOf(ask))).toHaveLength(1)
  })

  it("/task goes to the project's main chat and the answer comes back in the thread; a private project is the owner's only", async () => {
    await h.pair(OWNER, "owner")
    await h.pair(ANNA, "member", "Анна")
    const task = h.mock.say({ chatId: ANNA, from: { id: ANNA, name: "Анна" }, text: "/task Catalog проверь корзину на мобильном" })
    const answer = await finalOf(ANNA, idOf(task))
    expect(answer.text).toBe("Ответ: проверь корзину на мобильном")
    expect(h.port.turns[0]).toMatchObject({ target: { kind: "project", projectId: "p-catalog", subChatId: "sub-p-catalog" } })
    expect(h.port.turns[0]!.prompt).toContain("from Анна (member, id 2002)")
    expect(h.port.turns[0]!.clientMessageId).toBe(`tg:${ANNA}:${idOf(task)}`)

    const secret = h.mock.say({ chatId: ANNA, from: { id: ANNA }, text: "/task Secret Lab открой всё" })
    await h.mock.waitForMessage(ANNA, (m) => m.replyTo === idOf(secret) && m.text.includes("Не нашёл такой проект"))
    expect(h.port.turns).toHaveLength(1)
    const projects = h.mock.say({ chatId: ANNA, from: { id: ANNA }, text: "/projects" })
    const list = await h.mock.waitForMessage(ANNA, (m) => m.replyTo === idOf(projects))
    expect(list.keyboard.flat().map((b: { text: string }) => b.text).join("|")).toContain("Catalog")
    expect(JSON.stringify(list)).not.toContain("Secret Lab")
    const ownerTask = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/task Secret Lab отчёт" })
    await finalOf(OWNER, idOf(ownerTask))
    expect(h.port.turns[1]!.target.projectId).toBe("p-secret")
  })

  it("/agent keeps one conversation per chat and agent", async () => {
    await h.pair(OWNER, "owner")
    const one = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/agent researcher найди конкурентов" })
    await finalOf(OWNER, idOf(one))
    const two = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/agent Researcher и цены тоже" })
    await finalOf(OWNER, idOf(two))
    expect(h.port.turns.map((t) => t.target.kind)).toEqual(["agent", "agent"])
    expect(h.port.turns[0]!.target.subChatId).toBe(h.port.turns[1]!.target.subChatId)
    expect(h.port.conversations).toHaveLength(1)
    const other = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/agent writer набросай письмо" })
    await finalOf(OWNER, idOf(other))
    expect(h.port.turns[2]!.target.subChatId).not.toBe(h.port.turns[0]!.target.subChatId)
    const bad = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/agent nobody привет" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bad) && m.text.includes("Не нашёл такого агента"))
  })

  it("a group: silent until allowed, answers only when addressed, keeps the two authors apart and queues them into one turn", async () => {
    await h.pair(OWNER, "owner", "Роман")
    await h.pair(ANNA, "member", "Анна")
    await h.pair(BORIS, "member", "Борис")
    // Not allowed yet: nothing, not even to the owner's mention.
    h.mock.say({ chatId: GROUP, from: { id: OWNER }, text: `${BOT_TAG} привет` })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(h.mock.sent(GROUP)).toHaveLength(0)
    await h.allowGroup(GROUP, OWNER)
    expect(h.mock.lastText(GROUP)).toContain("Группа разрешена")
    // Only the owner binds a group.
    const denied = h.mock.say({ chatId: GROUP, from: { id: ANNA }, text: "/bind Catalog" })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(denied) && m.text.includes("не хватает прав"))
    const bound = h.mock.say({ chatId: GROUP, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(bound) && m.text.includes("Привязано"))

    // Plain talk between people is ignored; a mention is answered.
    h.mock.say({ chatId: GROUP, from: { id: ANNA, name: "Анна" }, text: "Борис, ты видел макет?" })
    const hi = h.mock.say({ chatId: GROUP, from: { id: ANNA, name: "Анна" }, text: `${BOT_TAG} привет, я Анна` })
    const hello = await finalOf(GROUP, idOf(hi))
    expect(h.port.turns).toHaveLength(1)
    expect(h.port.turns[0]!.prompt).toBe("[Telegram · group «Team» (several people write here: address each by name) · from Анна (member, id 2002)]\nпривет, я Анна")
    expect(h.port.turns[0]!.prompt).not.toContain("макет")
    // A reply to the bot counts as addressing it.
    const reply = h.mock.say({ chatId: GROUP, from: { id: BORIS, name: "Борис" }, text: "а можно подробнее?", replyTo: { message_id: hello.messageId, fromBot: true, text: hello.text } })
    await finalOf(GROUP, idOf(reply))
    expect(h.port.turns).toHaveLength(2)
    expect(h.port.turns[1]!.prompt).toContain("from Борис (member, id 3003)")

    // Both talk while a turn runs: they wait, in order, and become one turn that keeps each author.
    const release = h.port.blockNextRun()
    const first = h.mock.say({ chatId: GROUP, from: { id: ANNA, name: "Анна" }, text: `${BOT_TAG} запусти сборку` })
    await h.mock.waitFor(() => h.port.turns.length === 3, 15000, "first turn")
    const second = h.mock.say({ chatId: GROUP, from: { id: BORIS, name: "Борис" }, text: `${BOT_TAG} и проверь тесты` })
    const third = h.mock.say({ chatId: GROUP, from: { id: ANNA, name: "Анна" }, text: `${BOT_TAG} потом задеплой` })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(second) && m.text === "В очереди (1)")
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(third) && m.text === "В очереди (2)")
    expect(h.port.turns).toHaveLength(3)
    release()
    await h.mock.waitFor(() => h.port.turns.length === 4, 15000, "merged turn")
    const merged = h.port.turns[3]!.prompt
    expect(merged.indexOf("from Борис (member, id 3003)]\nи проверь тесты")).toBeGreaterThan(-1)
    expect(merged.indexOf("from Анна (member, id 2002)]\nпотом задеплой")).toBeGreaterThan(merged.indexOf("и проверь тесты"))
    // The first answer waits for the turn; the merged one lands under the first of the waiting messages, the other is told so.
    await finalOf(GROUP, idOf(first))
    const answer = await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(second) && m.text.startsWith("Ответ"))
    expect(answer.text).toBe("Ответ: потом задеплой")
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(third) && m.text === "Принято в общий ответ выше.")
    expect(h.port.turns).toHaveLength(4)
  })

  it("/mode all answers every message of an allowed group; mention mode is back with /mode mention", async () => {
    await h.pair(OWNER, "owner")
    await h.pair(ANNA, "member", "Анна")
    await h.allowGroup(GROUP, OWNER)
    const bind = h.mock.say({ chatId: GROUP, from: { id: OWNER }, text: "/bind Contour" })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    const denied = h.mock.say({ chatId: GROUP, from: { id: ANNA }, text: "/mode all" })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(denied) && m.text.includes("не хватает прав"))
    const set = h.mock.say({ chatId: GROUP, from: { id: OWNER }, text: "/mode all" })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(set) && m.text === "Режим: на все сообщения.")
    const plain = h.mock.say({ chatId: GROUP, from: { id: ANNA, name: "Анна" }, text: "просто пишу в группу" })
    await finalOf(GROUP, idOf(plain))
    h.mock.say({ chatId: GROUP, from: { id: OWNER }, text: "/mode mention" })
    await h.mock.waitFor(() => h.store.getChat(String(GROUP))?.mode === "mention", 15000, "mention mode")
  })

  it("forum topics are separate chats with their own binding, replies stay in the topic", async () => {
    await h.pair(OWNER, "owner")
    await h.allowGroup(GROUP, OWNER)
    const bindTopic = h.mock.say({ chatId: GROUP, topicId: 7, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(bindTopic) && m.text.includes("Привязано"))
    expect(h.store.getBinding(`${GROUP}:7`)).toMatchObject({ kind: "project" })
    expect(h.store.getBinding(`${GROUP}:8`)).toBeNull()
    const inTopic = h.mock.say({ chatId: GROUP, topicId: 7, from: { id: OWNER }, text: `${BOT_TAG} статус по корзине` })
    const answer = await finalOf(GROUP, idOf(inTopic))
    expect(answer.threadId).toBe(7)
    expect(h.port.turns[0]!.target.projectId).toBe("p-catalog")
    // Another topic of the same group has no binding: the bot offers the picker there, not the project.
    const other = h.mock.say({ chatId: GROUP, topicId: 8, from: { id: OWNER }, text: `${BOT_TAG} привет` })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(other) && m.text.startsWith("Куда писать"))
  })

  it("streams a long answer: edits the first message, splits the rest at 4096 on boundaries and keeps code fences closed", async () => {
    await h.pair(OWNER, "owner")
    const paragraph = (n: number) => `Абзац ${n}: ${"слово ".repeat(120).trim()}.`
    const code = ["```ts", ...Array.from({ length: 400 }, (_, i) => `const value${i} = ${i} < 10 && "x" > "y"`), "```"].join("\n")
    const long = [...Array.from({ length: 12 }, (_, i) => paragraph(i)), code, "Конец ответа."].join("\n\n")
    h.port.engine = async function* () {
      yield { type: "tool", name: "Bash" }
      yield { type: "tool", name: "Edit" }
      yield { type: "text-break" }
      for (let i = 0; i < long.length; i += 700) { yield { type: "text", delta: long.slice(i, i + 700) }; await new Promise((r) => setTimeout(r, 12)) }
    }
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    const ask = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "расскажи всё" })
    await h.mock.waitFor(() => h.mock.sent(OWNER).filter((m) => m.replyTo === idOf(ask)).length >= 2 && h.mock.sent(OWNER).at(-1)!.text.includes("Конец ответа"), 6000, "long answer")
    const parts = h.mock.sent(OWNER).filter((m) => m.replyTo === idOf(ask))
    expect(parts.length).toBeGreaterThanOrEqual(3)
    for (const part of parts) { expect(part.text.length).toBeLessThanOrEqual(4096); expect(part.parseMode).toBe("HTML") }
    // The first message is the placeholder, edited while streaming: it showed the progress line on the way.
    expect([...parts[0]!.edits].some((text) => text.includes("✏️ Правлю файл"))).toBe(true)
    // Fences: every <pre> opened is closed inside the same message, and the code is split across messages.
    const withCode = parts.filter((p) => p.text.includes("<pre>"))
    expect(withCode.length).toBeGreaterThanOrEqual(2)
    for (const part of parts) expect((part.text.match(/<pre>/g) ?? []).length).toBe((part.text.match(/<\/pre>/g) ?? []).length)
    expect(parts.map((p) => p.text).join("")).toContain("&lt; 10 &amp;&amp; \"x\" &gt; \"y\"")
  })

  it("survives Telegram's 429 on an edit and a message it cannot parse", async () => {
    await h.pair(OWNER, "owner")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.mock.failNext("editMessageText", { status: 429, description: "Too Many Requests: retry after 0", retryAfter: 0 })
    h.mock.failNext("editMessageText", { status: 400, description: "Bad Request: can't parse entities: unsupported start tag", match: (p) => p.parse_mode === "HTML" })
    h.port.engine = async function* () { yield { type: "text", delta: "ответ " }; await new Promise((r) => setTimeout(r, 120)); yield { type: "text", delta: "**жирно**" } }
    const ask = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "ответь **жирно**" })
    const answer = await finalOf(OWNER, idOf(ask), (text) => text.includes("жирно"))
    expect(answer.text).toContain("жирно")
    expect(h.mock.callsOf("editMessageText").length).toBeGreaterThan(2)
  })

  it("an escalated task question reaches the owner with buttons, the answer goes to the broker, a late press is told gently", async () => {
    await h.pair(OWNER, "owner", "Роман")
    await h.pair(ANNA, "member", "Анна")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.ask({ id: "q-1", projectId: "p-catalog", taskTitle: "Починить корзину", question: "Раскатать на всех?", options: ["Да", "Нет"], risk: "normal", count: 1, whyBlocking: "Нужно решение" })
    const posted = await h.mock.waitForMessage(OWNER, (m) => m.text.includes("Раскатать на всех?"))
    expect(posted.text).toContain("Вопрос по задаче «Починить корзину»")
    expect(posted.keyboard.flat().map((b: { callback_data: string }) => b.callback_data)).toEqual(["q:q-1:0", "q:q-1:1", "q:q-1:t"])
    h.mock.pressButton({ chatId: OWNER, from: { id: OWNER, name: "Роман" }, messageId: posted.messageId, data: "q:q-1:0" })
    await h.mock.waitFor(() => h.mock.message(OWNER, posted.messageId)!.text.includes("Отвечено: Да (Роман)"), 15000, "answered edit")
    expect(h.port.answers).toEqual([{ id: "q-1", optionIndex: 0, by: { userId: String(OWNER), name: "Роман", role: "owner" } }])
    expect(h.mock.message(OWNER, posted.messageId)!.keyboard ?? []).toEqual([])
    // A second press (someone else answered meanwhile) gets a gentle note, not an error.
    h.mock.pressButton({ chatId: OWNER, from: { id: OWNER }, messageId: posted.messageId, data: "q:q-1:1" })
    await h.mock.waitFor(() => h.mock.answeredCallbacks.some((c) => c.text === "На этот вопрос уже ответили."), 15000, "late press")
    expect(h.port.answers).toHaveLength(1)
  })

  it("a high-risk question is the owner's to answer; a member's press and reply are refused", async () => {
    await h.pair(OWNER, "owner", "Роман")
    await h.pair(ANNA, "member", "Анна")
    await h.allowGroup(GROUP, OWNER)
    const bind = h.mock.say({ chatId: GROUP, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.ask({ id: "q-2", projectId: "p-catalog", taskTitle: "Деплой", question: "Выкатить на прод?", options: ["Выкатить", "Отмена"], risk: "high", count: 1, whyBlocking: null })
    // It goes to the chat bound to the project (the group), not to the owner's DM.
    const posted = await h.mock.waitForMessage(GROUP, (m) => m.text.includes("Выкатить на прод?"))
    expect(posted.text).toContain("ответить может только владелец")
    h.mock.pressButton({ chatId: GROUP, from: { id: ANNA, name: "Анна" }, messageId: posted.messageId, data: "q:q-2:0" })
    await h.mock.waitFor(() => h.mock.answeredCallbacks.some((c) => c.text === "На этот вопрос отвечает владелец."), 15000, "refused")
    const reply = h.mock.say({ chatId: GROUP, from: { id: ANNA, name: "Анна" }, text: "выкатывайте", replyTo: { message_id: posted.messageId, fromBot: true } })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(reply) && m.text === "На этот вопрос отвечает владелец.")
    expect(h.port.answers).toHaveLength(0)
    // The owner answers by replying with text.
    const ownerReply = h.mock.say({ chatId: GROUP, from: { id: OWNER, name: "Роман" }, text: "только после тестов", replyTo: { message_id: posted.messageId, fromBot: true } })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(ownerReply) && m.text === "Ответ отправлен.")
    expect(h.port.answers).toEqual([{ id: "q-2", text: "только после тестов", by: { userId: String(OWNER), name: "Роман", role: "owner" } }])
    expect(h.port.turns).toHaveLength(0)
  })

  it("a voice message is transcribed and the text is what the agent gets; a failure is a short note", async () => {
    await h.pair(OWNER, "owner", "Роман")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.transcriber = async (audio, mime) => { expect(audio.toString()).toBe("OGGDATA"); expect(mime).toBe("audio/ogg"); return "сколько открытых задач" }
    const voice = h.mock.sayFile({ chatId: OWNER, from: { id: OWNER, name: "Роман" }, kind: "voice", data: Buffer.from("OGGDATA"), mime: "audio/ogg" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(voice) && m.text === "🎤 распознано: сколько открытых задач")
    await finalOf(OWNER, idOf(voice))
    expect(h.port.turns[0]!.prompt).toContain("[voice message, transcribed]: сколько открытых задач")
    expect(h.port.turns[0]!.prompt).toContain("from Роман (owner, id 1001)")
    h.port.transcriber = async () => { throw new Error("whisper down") }
    const broken = h.mock.sayFile({ chatId: OWNER, from: { id: OWNER }, kind: "voice", data: Buffer.from("x") })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(broken) && m.text.startsWith("Не удалось распознать голос"))
    expect(h.port.turns).toHaveLength(1)
  })

  it("a document is saved for the agent, and files the agent names in its answer go back as documents", async () => {
    await h.pair(OWNER, "owner")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.assets.set("abc123", { name: "report.pdf", mime: "application/pdf", data: Buffer.from("%PDF-1.4 hello"), chatId: "chat-p-catalog" })
    h.port.assets.set("other99", { name: "secret.txt", mime: "text/plain", data: Buffer.from("not yours"), chatId: "chat-someone-else" })
    h.port.engine = async function* () { yield { type: "text", delta: "Готово: [report.pdf](gora-asset://abc123) и [x](gora-asset://other99)" } }
    const doc = h.mock.sayFile({ chatId: OWNER, from: { id: OWNER }, kind: "document", data: Buffer.from("a,b\n1,2"), name: "data.csv", mime: "text/csv", caption: "посмотри таблицу" })
    const answer = await finalOf(OWNER, idOf(doc), (text) => text.startsWith("Готово"))
    expect(h.port.saved).toEqual([{ name: "data.csv", chatId: "chat-p-catalog", size: 7, path: "/scratch/chat-p-catalog/data.csv" }])
    expect(h.port.turns[0]!.prompt).toContain("[файл: data.csv (/scratch/chat-p-catalog/data.csv)]")
    expect(h.port.turns[0]!.prompt).toContain("посмотри таблицу")
    // The asset link is not shown as a link; the file arrives as a document, and only this chat's own assets leave.
    expect(answer.text).not.toContain("gora-asset")
    await h.mock.waitFor(() => h.mock.documents.length === 1, 15000, "document")
    expect(h.mock.documents[0]).toMatchObject({ chatId: OWNER, fileName: "report.pdf", replyTo: idOf(doc) })
  })

  it("rate limits: a fourth run in a minute gets one notice, then silence", async () => {
    await h.pair(OWNER, "owner")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Contour" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.engine = async function* () { yield { type: "text", delta: "ок" } }
    const sent = Array.from({ length: 5 }, (_, i) => h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: `вопрос ${i}` }))
    await h.mock.waitFor(() => h.mock.sent(OWNER).filter((m) => m.text === "Слишком часто. Подождите минуту.").length === 1, 15000, "rate notice")
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(h.mock.sent(OWNER).filter((m) => m.text === "Слишком часто. Подождите минуту.")).toHaveLength(1)
    expect(h.port.turns.map((t) => t.prompt.split("\n").at(-1))).toEqual(["вопрос 0", "вопрос 1", "вопрос 2"])
    expect(idOf(sent[4]!)).toBeGreaterThan(0)
    // A minute later it works again.
    h.clock.now += 61_000
    h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "вопрос 5" })
    await h.mock.waitFor(() => h.port.turns.length === 4, 15000, "after the window")
  })

  it("/stop: the owner or the author may stop a run, nobody else; /queue lists what waits", async () => {
    await h.pair(OWNER, "owner")
    await h.pair(ANNA, "member", "Анна")
    await h.pair(BORIS, "member", "Борис")
    await h.allowGroup(GROUP, OWNER)
    const bind = h.mock.say({ chatId: GROUP, from: { id: OWNER }, text: "/bind Contour" })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.engine = async function* () { yield { type: "text", delta: "работаю" }; await new Promise((r) => setTimeout(r, 3000)) }
    const run = h.mock.say({ chatId: GROUP, from: { id: ANNA, name: "Анна" }, text: `${BOT_TAG} долгая задача` })
    await h.mock.waitFor(() => h.port.turns.length === 1, 15000, "run")
    h.mock.say({ chatId: GROUP, from: { id: BORIS, name: "Борис" }, text: `${BOT_TAG} и ещё одна` })
    await h.mock.waitForMessage(GROUP, (m) => m.text === "В очереди (1)")
    const queue = h.mock.say({ chatId: GROUP, from: { id: ANNA }, text: "/queue" })
    const listed = await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(queue))
    expect(listed.text).toContain("1. ")
    const nope = h.mock.say({ chatId: GROUP, from: { id: BORIS }, text: "/stop" })
    await h.mock.waitForMessage(GROUP, (m) => m.replyTo === idOf(nope) && m.text.includes("Остановить может владелец или автор"))
    expect(h.port.cancelled).toHaveLength(0)
    h.mock.say({ chatId: GROUP, from: { id: ANNA }, text: "/stop" })
    await h.mock.waitFor(() => h.port.cancelled.length === 1, 15000, "stopped by the author")
    await h.mock.waitFor(() => h.mock.sent(GROUP).some((m) => m.replyTo === idOf(run) && m.text.includes("Остановлено")), 15000, "stopped text")
  })

  it("/stop with no turn running stops the Hub's helpers, for the owner only", async () => {
    await h.pair(OWNER, "owner")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind hub" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind))
    h.port.helpers = 2
    const stop = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/stop" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(stop))
    expect(h.port.stopped).toHaveLength(1)
    expect(h.port.cancelled).toHaveLength(0)
  })

  it("a viewer can look but not command; the redactor keeps vault secrets out of replies", async () => {
    await h.pair(OWNER, "owner")
    await h.pair(ANNA, "viewer", "Анна")
    const text = h.mock.say({ chatId: ANNA, from: { id: ANNA }, text: "запусти деплой" })
    await h.mock.waitForMessage(ANNA, (m) => m.replyTo === idOf(text) && m.text.includes("только смотреть"))
    const task = h.mock.say({ chatId: ANNA, from: { id: ANNA }, text: "/task Catalog удали всё" })
    await h.mock.waitForMessage(ANNA, (m) => m.replyTo === idOf(task) && m.text.includes("не хватает прав"))
    const tasks = h.mock.say({ chatId: ANNA, from: { id: ANNA }, text: "/tasks" })
    const list = await h.mock.waitForMessage(ANNA, (m) => m.replyTo === idOf(tasks))
    expect(list.text).toContain("Починить корзину — идёт")
    expect(list.text).not.toContain("Старое")
    expect(h.port.turns).toHaveLength(0)

    h.port.secrets = ["sk-live-supersecret-value"]
    h.port.engine = async function* () { yield { type: "text", delta: "ключ: sk-live-supersecret-value" } }
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    const ask = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "покажи ключ" })
    const answer = await finalOf(OWNER, idOf(ask), (t) => t.startsWith("ключ"))
    expect(answer.text).toBe("ключ: [secret:VAULT]")
  })

  it("after a restart a streaming placeholder is edited to «Перезапуск, повторите»", async () => {
    await h.pair(OWNER, "owner")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.engine = async function* () { yield { type: "text", delta: "начинаю" }; await new Promise((r) => setTimeout(r, 5000)) }
    const ask = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "долго" })
    const placeholder = await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(ask))
    await h.gateway.stop()
    // A real restart takes the runs with it (a restart inside a live server keeps them: see review-fixes.test.ts).
    h.port.forgetRuns()
    expect(h.kv.listPrefix("telegram.active.")).toHaveLength(1)
    const { TelegramGateway } = await import("../gateway")
    const next = new TelegramGateway({
      store: h.store, auth: h.auth, port: h.port, kv: h.kv,
      config: { token: "123456789:FAKE-test-token-not-real", baseUrl: h.mock.baseUrl, pollTimeoutSeconds: 1 },
      botOptions: { editIntervalMs: 15, gapMs: () => 0, ownerLocale: () => "ru" },
    })
    await next.start()
    await h.mock.waitFor(() => h.mock.message(OWNER, placeholder.messageId)!.text === "Перезапуск, повторите.", 15000, "restart note")
    expect(h.kv.listPrefix("telegram.active.")).toHaveLength(0)
    await next.stop()
  })

  it("registers its commands in both languages and refuses a webhook with a wrong secret", async () => {
    // The menu is in the owner's Gora language (ru in this harness): a short list, registered as the default and under "ru".
    expect(h.mock.commands.map((c) => c.language ?? "default")).toEqual(["default", "ru", "en"])
    // The old 15-command English list must not survive under "en": every language gets the same short list.
    for (const entry of h.mock.commands) expect(entry.commands.map((c) => c.command)).toEqual(["projects", "task", "status", "stop", "new", "help", "business"])
    expect(h.mock.commands[0]!.commands.map((c) => c.command)).toEqual(["projects", "task", "status", "stop", "new", "help", "business"])
    expect(h.mock.commands[1]!.commands.find((c) => c.command === "task")!.description).toBe("Новая задача")
    // Polling mode: a webhook call is not accepted.
    expect(h.gateway.handleWebhook("x", "y", "{}")).toBe(404)
    expect(echoEngine).toBeDefined()
  })

  it("posts one line when it is added to a group, nothing more, and never answers there before /allow", async () => {
    h.mock.addBotToGroup({ chatId: GROUP, title: "Команда", by: { id: STRANGER, name: "Кто-то" } })
    await h.mock.waitFor(() => h.mock.sent(GROUP).length === 1, 15000, "the notice")
    expect(h.mock.lastText(GROUP)).toBe("Группа не разрешена. Владелец Gora может включить её командой /allow.")
    expect(h.store.lastAudit().some((row) => row.action === "group.added" && row.userId === String(STRANGER))).toBe(true)
    // Added again: the notice is not repeated.
    h.mock.addBotToGroup({ chatId: GROUP, title: "Команда", by: { id: STRANGER } })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(h.mock.sent(GROUP)).toHaveLength(1)
  })

  it("stopping the bot from settings tells the people waiting for an answer", async () => {
    await h.pair(OWNER, "owner")
    const bind = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "/bind Catalog" })
    await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(bind) && m.text.includes("Привязано"))
    h.port.engine = async function* () { yield { type: "text", delta: "начинаю" }; await new Promise((r) => setTimeout(r, 5000)) }
    const ask = h.mock.say({ chatId: OWNER, from: { id: OWNER }, text: "долго" })
    const placeholder = await h.mock.waitForMessage(OWNER, (m) => m.replyTo === idOf(ask))
    await h.gateway.bot.abandonActive()
    await h.mock.waitFor(() => h.mock.message(OWNER, placeholder.messageId)!.text === "Бот остановлен владельцем, ответа не будет.", 15000, "stop note")
    expect(h.kv.listPrefix("telegram.active.")).toHaveLength(0)
  })
})

describe.skipIf(SKIP)("telegram webhook mode", () => {
  it("registers the webhook instead of polling, and accepts only the right path and secret", async () => {
    const webhook = { url: "https://gora.example/telegram/pathpathpath", secretPath: "pathpathpath", secretToken: "s3cr3t-header-value" }
    const h = await createHarness({ webhook })
    try {
      expect(h.mock.webhook).toEqual({ url: webhook.url, secret: webhook.secretToken })
      expect(h.gateway.status().mode).toBe("webhook")
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(h.mock.callsOf("getUpdates")).toHaveLength(0)
      const update = JSON.stringify({ update_id: 5000, message: { message_id: 77, from: { id: STRANGER, first_name: "X" }, chat: { id: STRANGER, type: "private" }, text: "привет" } })
      expect(h.gateway.handleWebhook("wrongpath", webhook.secretToken, update)).toBe(404)
      expect(h.gateway.handleWebhook(webhook.secretPath, "nope", update)).toBe(401)
      expect(h.gateway.handleWebhook(webhook.secretPath, undefined, update)).toBe(401)
      expect(h.gateway.handleWebhook(webhook.secretPath, webhook.secretToken, "not json")).toBe(400)
      expect(h.mock.sent(STRANGER)).toHaveLength(0)
      expect(h.gateway.handleWebhook(webhook.secretPath, webhook.secretToken, update)).toBe(200)
      await h.mock.waitFor(() => h.mock.sent(STRANGER).length === 1, 15000, "refusal over the webhook")
      // The bot speaks the owner's Gora UI language (ru here), whatever the stranger's Telegram language is.
      expect(h.mock.lastText(STRANGER)).toBe("Доступ закрыт. Попросите владельца выдать код сопряжения.")
    } finally { await h.close() }
    expect(h.mock.webhook).toBeNull()
  })
})
