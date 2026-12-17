import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const f = vi.hoisted(() => ({
  data: {} as Record<string, any>,
  calls: [] as Array<{ name: string; input: unknown }>,
}))

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock("../../lib/trpc", () => {
  const query = (name: string) => ({ useQuery: () => ({ data: f.data[name], refetch: vi.fn() }) })
  const mutation = (name: string) => ({ useMutation: () => ({ mutate: (input: unknown) => { f.calls.push({ name, input }) }, isPending: false }) })
  return { trpc: { telegram: {
    status: query("status"), users: query("users"), chats: query("chats"), targets: query("targets"), audit: query("audit"),
    setToken: mutation("setToken"), clearToken: mutation("clearToken"), start: mutation("start"), stop: mutation("stop"), issuePairing: mutation("issuePairing"),
    setUserRole: mutation("setUserRole"), removeUser: mutation("removeUser"), setChatAllowed: mutation("setChatAllowed"), setChatMode: mutation("setChatMode"), setBinding: mutation("setBinding"),
  }, telegramBusiness: {
    overview: query("bizOverview"), handlers: query("bizHandlers"), chats: query("bizChats"),
    updateSettings: mutation("bizUpdate"), setChatBlocked: mutation("bizBlock"), clearPause: mutation("bizClearPause"), purge: mutation("bizPurge"), forget: mutation("bizForget"),
  }, whatsappBusiness: {
    overview: query("waOverview"), chats: query("waChats"), drafts: query("waDrafts"),
    approveDraft: mutation("waApprove"), rejectDraft: mutation("waReject"), check: mutation("waCheck"), clearPause: mutation("waClearPause"), clearSecret: mutation("waClearSecret"),
    generateVerifyToken: mutation("waVerify"), purge: mutation("waPurge"), saveConfig: mutation("waSave"), setChatBlocked: mutation("waBlock"), setSecret: mutation("waSecret"), updateSettings: mutation("waUpdate"),
  }, models: { catalog: query("catalog") } } }
})
vi.mock("../../components/ui/select", () => ({
  Select: ({ children, value }: any) => <div data-select={value}>{children}</div>,
  SelectTrigger: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  SelectContent: ({ children }: any) => <div>{children}</div>,
  SelectItem: ({ children, value }: any) => <span data-option={value}>{children}</span>,
}))
vi.mock("../../components/ui/icon-action", () => ({ IconAction: ({ label, children }: any) => <button aria-label={label}>{children}</button> }))

import { TelegramSettings } from "./telegram-settings"

const render = () => renderToStaticMarkup(<TelegramSettings />)

beforeEach(() => {
  f.calls = []
  f.data = {
    status: { enabled: true, running: true, hasToken: true, fingerprint: "ab12…f9", botUsername: "gora_bot", mode: "polling", lastError: null, pairing: null, webhook: null },
    users: [{ userId: "5", displayName: "Анна", username: "anna", role: "member", pairedAt: 1, lastSeenAt: null, revokedAt: null }],
    chats: [
      { chatKey: "5", chatId: "5", topicId: null, title: "Анна", kind: "private", allowed: true, mode: "mention", createdAt: 1, binding: { chatKey: "5", kind: "hub", targetId: "hub", subChatId: null, projectId: null, updatedBy: "1", updatedAt: 1 } },
      { chatKey: "-9", chatId: "-9", topicId: null, title: "Команда", kind: "supergroup", allowed: false, mode: "all", createdAt: 1, binding: { chatKey: "-9", kind: "project", targetId: "p1", subChatId: null, projectId: "p1", updatedBy: "1", updatedAt: 1 } },
    ],
    bizOverview: [], bizHandlers: [{ slug: "florist", name: "Florist" }], bizChats: [], catalog: { providers: [{ id: "kimi", label: "Kimi", available: true, purposes: ["oneshot"], models: [{ id: "k2", name: "K2" }] }] },
    targets: { projects: [{ id: "p1", name: "Catalog" }], agents: [{ slug: "writer", name: "Writer", description: "" }] },
    audit: [{ id: 1, ts: Date.UTC(2026, 11, 2, 9, 0), userId: "5", chatKey: "5", action: "bind", target: "hub:hub", ok: true }, { id: 2, ts: Date.UTC(2026, 11, 2, 9, 1), userId: "9", chatKey: "9", action: "denied", target: "message", ok: false }],
  }
})

describe("Settings → Телеграм-бот", () => {
  it("shows the bot's state, who is connected, the groups with their binding, and the log; never a token", () => {
    const html = render()
    expect(html).toContain("@gora_bot · Работает")
    expect(html).toContain("Сохранён: ab12…f9")
    expect(html).toContain("Остановить")
    expect(html).toContain("Анна")
    expect(html).toContain("@anna")
    expect(html).toContain("Участник")
    expect(html).toContain("Команда")
    expect(html).toContain("Проект: Catalog")
    expect(html).toContain("личный чат")
    expect(html).toContain("bind · hub:hub")
    expect(html).toContain("denied · message")
    expect(html).toContain("отказ")
    // The token field is write-only: a password input, empty, and no token anywhere in the page.
    expect(html).toMatch(/<input type="password"[^>]*id="telegram-token"/)
    expect(html).not.toMatch(/value="\d+:/)
    expect(html).toContain('data-settings-section="bot"')
    expect(html).toContain('data-settings-section="journal"')
    expect(html).toContain('data-gora-icon="Telegram"')
  })

  it("a stopped bot with a token offers Start; without a token it says so and Start is disabled", () => {
    f.data.status = { ...f.data.status, running: false, botUsername: null, lastError: "401 Unauthorized" }
    let html = render()
    expect(html).toContain("Остановлен")
    expect(html).toContain("Ошибка: 401 Unauthorized")
    expect(html).toMatch(/<button[^>]*>Запустить<\/button>/)
    f.data.status = { ...f.data.status, hasToken: false, fingerprint: null }
    html = render()
    expect(html).toContain("Нет токена")
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Запустить<\/button>/)
  })

  it("lists the bindings the owner can pick: the main chat, every project and every agent", () => {
    const html = render()
    for (const option of ["none", "hub", "project:p1", "agent:writer"]) expect(html).toContain(`data-option="${option}"`)
    expect(html).toContain("Агент: Writer")
  })

  it("empty states are short", () => {
    f.data.users = []; f.data.chats = []; f.data.audit = []
    const html = render()
    expect(html).toContain("Пока никого.")
    expect(html).toContain("Бота ещё не добавляли в группы.")
    expect(html).toContain("Пока пусто.")
  })
})

describe("Settings → Телеграм-бот → Чат-боты", () => {
  const connection = (patch: Record<string, unknown> = {}) => ({
    id: "bc1", ownerUserId: "5", ownerName: "Анна", tgEnabled: true, canReply: true, canRead: true, rights: ["can_reply"], connectedAt: 1, disconnectedAt: null, chats: 1, pendingDrafts: 0,
    settings: { enabled: true, handler: { kind: "hub" }, mode: "leads", away: { idleMinutes: 30, schedule: null, combine: "any", manualOffline: false }, instruction: "Продаём цветы", knowledge: "Розы 5 EUR", denyIds: ["7"], allowIds: [], replyDelaySec: 8, draftMode: false, takeoverPauseMinutes: 120, retentionDays: 30, ...patch },
  })

  it("without a connection it explains how to connect (BotFather Business Mode, Telegram Business, Premium)", () => {
    const html = render()
    expect(html).toContain('data-settings-section="business"')
    expect(html).toContain("Подключений пока нет.")
    expect(html).toContain("Business Mode")
    expect(html).toContain("Telegram Premium")
  })

  it("shows a connection with the state of the agent, handler, mode, instruction, limits and the privacy note", () => {
    f.data.bizOverview = [connection()]
    f.data.bizChats = [{ ref: 1, customerId: "555", name: "Клиент", username: "client", blocked: false, pausedUntil: Date.now() + 3_600_000, lastCustomerAt: 1, messages: 4 }]
    const html = render()
    expect(html).toContain("Анна · агент отвечает")
    expect(html).toContain("Агент отвечает клиентам")
    expect(html).toContain("Хаб")
    expect(html).toContain("Заявки")
    expect(html).toContain("Продаём цветы")
    expect(html).toContain("Розы 5 EUR")
    expect(html).toContain("Агент не видит ваши проекты")
    expect(html).toContain("Клиент · @client")
    expect(html).toContain("агент молчит")
    expect(html).toContain("сообщений: 4")
    expect(html).not.toContain("Если я не писал в чате")
  })

  it("away mode shows the offline switch and the conditions; a connection without the reply right says so", () => {
    f.data.bizOverview = [connection({ mode: "away" }), { ...connection(), id: "bc2", canReply: false }]
    const html = render()
    expect(html).toContain("Я офлайн")
    expect(html).toContain("Если я не писал в чате")
    expect(html).toContain("Вне рабочих часов")
    expect(html).toContain("нет права отвечать")
  })
})
