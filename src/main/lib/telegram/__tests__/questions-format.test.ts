/** How an owner question looks in Telegram (no database: plain fakes, so it runs outside Electron too). */
import { describe, expect, it, vi } from "vitest"
import type { OwnerQuestion } from "../port"
import { QuestionRelay } from "../questions"
import { htmlError } from "./mock-bot-api"

const TITLE = "Выкат денег на прод · CRM денежные кнопки, киты A–F (testnet → mainnet)"
const QUESTION = [
  "Влить в main: коммиты 5c5b3b66, fc390a5, bd68a8c из feat/crm-city-promo-20261210?",
  "Миграция 20261210120000_city_promo, файлы prisma/schema.prisma и src/lib/i18n/index.ts, окно 22:04Z.",
  "Default if no answer: объединить без выкладки.",
].join("\n")

function setup(overrides: Partial<OwnerQuestion> = {}) {
  const question: OwnerQuestion = { id: "q1", projectId: "p1", taskTitle: TITLE, question: QUESTION, options: ["Объединить и выложить (Recommended)", "Отложить"], risk: "normal", count: 1, whyBlocking: null, ...overrides }
  const sent: Array<{ html: string; keyboard?: Array<Array<{ text: string }>> }> = []
  const edits: string[] = []
  const store = { listBindings: () => [], getChat: () => null, getUser: () => null, listUsers: () => [{ userId: "10", role: "owner" }] }
  const memory = new Map<string, string>()
  const kv = {
    get: (key: string) => memory.get(key) ?? null, set: (key: string, value: string) => void memory.set(key, value), remove: (key: string) => void memory.delete(key),
    getJson: (key: string) => (memory.has(key) ? JSON.parse(memory.get(key)!) : null), setJson: (key: string, value: unknown) => void memory.set(key, JSON.stringify(value)),
  }
  const port = { pendingOwnerQuestions: async () => [question], onOwnerQuestion: () => () => undefined, answerQuestion: vi.fn(async () => ({ ok: true as const })), overview: async () => [] }
  let id = 100
  const sender = {
    sendHtml: async (_place: unknown, html: string, keyboard?: Array<Array<{ text: string }>>) => { sent.push({ html, keyboard }); return { message_id: id++ } },
    edit: async (_chat: number, _message: number, html: string) => { edits.push(html) },
  }
  const relay = new QuestionRelay({ port: port as never, sender: sender as never, store: store as never, kv: kv as never, ownerLocale: () => "ru", audit: () => undefined })
  return { relay, question, sent, edits, port }
}

describe("an owner question in Telegram", () => {
  it("shows the agent's markdown with code-like tokens as code, the default line and the buttons in Russian", async () => {
    const { relay, question, sent } = setup()
    await relay.post(question)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.html).toBe([
      `<b>Вопрос по задаче «${TITLE}»</b>`,
      "Влить в main: коммиты <code>5c5b3b66</code>, <code>fc390a5</code>, <code>bd68a8c</code> из <code>feat/crm-city-promo-20261210</code>?",
      "Миграция <code>20261210120000_city_promo</code>, файлы <code>prisma/schema.prisma</code> и <code>src/lib/i18n/index.ts</code>, окно 22:04Z.",
      "Если ответа не будет: объединить без выкладки.",
    ].join("\n"))
    expect(htmlError(sent[0]!.html)).toBeNull()
    expect(sent[0]!.keyboard!.map((row) => row[0]!.text)).toEqual(["Объединить и выложить (рекомендую)", "Отложить", "Ответить текстом"])
  })

  it("closes with the answer, without «(-)» for a nameless Telegram account, with the name otherwise", async () => {
    const nameless = setup()
    await nameless.relay.post(nameless.question)
    await nameless.relay.onButton({ data: "q:q1:0", chatId: 10, messageId: 100, user: { userId: "10", displayName: "-", username: null, role: "owner", pairedAt: 0, lastSeenAt: null, revokedAt: null }, chatKey: "10" })
    expect(nameless.edits[0]).toContain("<i>Отвечено: Объединить и выложить (рекомендую)</i>")
    expect(nameless.edits[0]).not.toContain("(-)")
    expect(htmlError(nameless.edits[0]!)).toBeNull()
    const named = setup()
    await named.relay.post(named.question)
    await named.relay.onButton({ data: "q:q1:1", chatId: 10, messageId: 100, user: { userId: "10", displayName: "Роман", username: null, role: "owner", pairedAt: 0, lastSeenAt: null, revokedAt: null }, chatKey: "10" })
    expect(named.edits[0]).toContain("<i>Отвечено: Отложить (Роман)</i>")
  })

  it("splits a very long question into messages with the buttons on the last one", async () => {
    const { relay, question, sent } = setup({ question: Array.from({ length: 300 }, (_, i) => `Пункт ${i}: файл src/a${i}.ts, коммит bd68a8c${i}`).join("\n") })
    await relay.post(question)
    expect(sent.length).toBeGreaterThan(1)
    for (const message of sent) { expect(message.html.length).toBeLessThanOrEqual(4096); expect(htmlError(message.html)).toBeNull() }
    expect(sent.slice(0, -1).every((message) => !message.keyboard)).toBe(true)
    expect(sent.at(-1)!.keyboard).toBeDefined()
  })
})
