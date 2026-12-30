/**
 * WhatsApp Business chat automation through the official WhatsApp Cloud API (Meta Graph API) only. It is the second
 * channel of the business-chat automation: the same settings, modes (leads/away/always), handlers (Hub, system agent,
 * provider), policy, prompt, link vetting, caps and privacy rules as Telegram Business (../../core), with this channel's
 * own transport:
 *
 * - inbound: Meta's webhook (`GET` handshake with the verify token, `POST` with an X-Hub-Signature-256 HMAC check), at
 *   most once per message id; media is acknowledged as a text marker, nothing is downloaded;
 * - outbound: Graph API messages. Free-form replies only while the 24-hour customer service window is open; outside it
 *   the agent never sends, and the owner may send one approved UTILITY template by hand (marketing is never sent);
 * - the owner's cards (lead, hand-over, draft, window closed) go to his private Telegram bot chat, and the same
 *   drafts can be approved in the desktop settings; a message the owner typed in the WhatsApp Business app (coexistence
 *   echo) pauses the agent in that chat.
 *
 * Secrets (access token, app secret, verify token) live in the vault and never reach settings, logs or the screen.
 * It never logs message bodies.
 */
import { createHash, randomBytes } from "node:crypto"
import { localeFromTag, type Locale } from "../../../../../shared/i18n"
import { ownerUiLocale } from "../../../i18n"
import { RateLimiter, type TelegramAuth } from "../../../telegram/auth"
import type { TelegramStore } from "../../../telegram/store"
import type { TgUpdate } from "../../../telegram/api"
import { DAY, HOUR, MINUTE, ModelCallCap, oneLine, vetAnswer } from "../../core/guards"
import type { BusinessLlm } from "../../core/llm"
import { decide, looksSensitive, nextAwayAt, ownerIsAway, servable, type ChatState, type SkipReason } from "../../core/policy"
import { buildSystemPrompt, buildUserPrompt, parseAnswer, type AgentAnswer, type Lead } from "../../core/prompt"
import { applyPatch, BUSINESS_MODES, whatsappSettingsPatchSchema, whatsappSettingsSchema, type BusinessSettings } from "../../core/settings"
import { bizTexts, type BizText } from "../../core/texts"
import { CODE_WINDOW_CLOSED, GraphError, WhatsAppApi, type Recipient, type WaApi } from "./api"
import { isValidSecret, normalizeConfig, waConfigPatchSchema, webhookUrl, WA_SECRETS, type WaConfig, type WaSecretName } from "./config"
import type { WaSecrets } from "./secrets"
import { WaStore, type WaChat, type WaDraft } from "./store"
import { waTexts, type WaText } from "./texts"
import { MAX_WEBHOOK_BYTES, parseWebhook, verifyChallenge, verifySignature, type WaEvent } from "./webhook"

/** What the service needs of the Telegram API client (the owner's cards): `TelegramApi.call` fits. */
export interface OwnerApi { call<T>(method: string, params?: Record<string, unknown>): Promise<T> }
export interface WaTimers { after(fn: () => void, ms: number): () => void; every(fn: () => void, ms: number): () => void }

const realTimers: WaTimers = {
  after: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return () => clearTimeout(timer) },
  every: (fn, ms) => { const timer = setInterval(fn, ms); timer.unref?.(); return () => clearInterval(timer) },
}

export interface WaDeps {
  store: WaStore
  tgStore: TelegramStore
  /** One cap shared with the Telegram Business service, so the hourly total holds service-wide. */
  modelCap?: ModelCallCap
  auth: TelegramAuth
  llm: BusinessLlm
  secrets: WaSecrets
  /** The Telegram bot's API client (owner cards); null while the bot is not running. */
  ownerApi: () => OwnerApi | null
  /** The Graph API client for a config (tests bring a fake one). */
  createApi?: (config: WaConfig) => WaApi
  /** A public https base URL known elsewhere (the Telegram webhook's), offered as a hint on the screen. */
  publicUrlHint?: () => string | null
  now?: () => number
  timers?: WaTimers
  log?: (message: string) => void
  ownerLocale?: () => Locale
  typingEveryMs?: number
  fetchImpl?: typeof fetch
}

const CHAT_MESSAGES_PER_MINUTE = 8
const MAX_CHAT_MESSAGES = 200
const MAX_STORED_CHARS = 2000
const SEEN_KEEP_MS = 8 * DAY
/** The window is treated as closed a minute early: a send must not race the exact deadline. */
const WINDOW_MS = DAY - MINUTE
const RECOVER_MIN_DELAY_MS = 5000
const LEAD_CARD_GAP_MS = 10 * MINUTE
const FAILURE_NOTICE_GAP_MS = HOUR
const CB = "wb:"
/** The agent's own messages and echoes share the seen table with these prefixes, so a Meta retry or our own echo is never new. */
const CHAT_KEY = /^[A-Za-z0-9._-]{1,160}$/

const recentCustomerText = (history: Array<{ role: string; text: string }>): string => history.filter((message) => message.role === "customer").slice(-3).map((message) => message.text).join(" ")

// i18n-ignore: a pattern over what customers write
const CYRILLIC = /[а-яё]/i
/** WhatsApp sends no language: the customer's own words decide the language of the fixed acknowledgement. */
const customerLanguage = (text: string): string => (CYRILLIC.test(text) ? "ru" : "en")

export class WaServiceError extends Error {
  constructor(readonly code: "not_found" | "bad_input", message: string) { super(message) }
}

export interface WaCheck {
  phone: { ok: boolean; displayPhoneNumber?: string; verifiedName?: string; error?: string }
  template: { configured: boolean; ok?: boolean; status?: string; category?: string; error?: string }
  webhook: { url: string | null; https: boolean; lastVerifyAt: number | null; lastPostAt: number | null; lastEchoAt: number | null; signatureFailures: number }
  secrets: Record<WaSecretName, { set: boolean; fingerprint: string | null }>
  ownerCards: boolean
  ready: boolean
}

export class WaBusinessService {
  readonly store: WaStore
  private readonly now: () => number
  private readonly timers: WaTimers
  private readonly log: (message: string) => void
  private readonly ownerLocale: () => Locale
  private readonly limiter: RateLimiter
  private readonly modelCap: ModelCallCap
  private readonly pending = new Map<string, () => void>()
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly noticed = new Map<string, number>()
  private stopSweeper: (() => void) | null = null
  private lastSweep = 0
  private signatureFailures = 0
  private lastVerifyAt: number | null = null
  private lastPostAt: number | null = null
  private lastEchoAt: number | null = null

  constructor(private readonly deps: WaDeps) {
    this.store = deps.store
    this.now = deps.now ?? Date.now
    this.timers = deps.timers ?? realTimers
    this.log = deps.log ?? (() => undefined)
    this.ownerLocale = deps.ownerLocale ?? ownerUiLocale
    this.limiter = new RateLimiter(this.now)
    this.modelCap = deps.modelCap ?? new ModelCallCap(this.now)
  }

  start(): void {
    this.stopSweeper?.()
    this.stopSweeper = this.timers.every(() => this.sweep(), HOUR)
    this.sweep()
    this.recover()
  }

  stop(): void {
    this.stopSweeper?.()
    this.stopSweeper = null
    for (const cancel of this.pending.values()) cancel()
    this.pending.clear()
  }

  async idle(): Promise<void> { while (this.chains.size) await Promise.allSettled([...this.chains.values()]) }

  // ── configuration state ────────────────────────────────────────────────

  private conn() { return this.store.getConn() }

  /** Everything needed to talk to Meta is set; only then does the agent work. */
  private ready(config = this.conn().config): boolean {
    const { secrets } = this.deps
    return config.phoneNumberId !== "" && secrets.has("access_token") && secrets.has("app_secret") && secrets.has("verify_token")
  }

  private api(config: WaConfig): WaApi {
    return this.deps.createApi?.(config) ?? new WhatsAppApi({ token: () => this.deps.secrets.get("access_token"), phoneNumberId: config.phoneNumberId, wabaId: config.wabaId, version: config.apiVersion, fetchImpl: this.deps.fetchImpl })
  }

  private ownerT(): BizText { return bizTexts(this.ownerLocale()) }
  private ownerW(): WaText { return waTexts(this.ownerLocale()) }

  /** The paired Telegram owner who gets the cards (the first owner). */
  private ownerUserId(): string | null {
    return this.deps.tgStore.listUsers().find((user) => user.role === "owner")?.userId ?? null
  }

  private audit(action: string, target?: string | null, ok = true): void {
    try { this.deps.tgStore.audit({ ts: this.now(), userId: null, chatKey: null, action, target, ok }) } catch { /* the log never stops the feature */ }
  }

  // ── webhook (the HTTP door) ─────────────────────────────────────────────

  /** `GET /whatsapp/webhook?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…` */
  webhookVerify(query: URLSearchParams): { status: number; body: string } {
    const result = verifyChallenge(query, this.deps.secrets.get("verify_token"))
    if (result.status === 200) this.lastVerifyAt = this.now()
    return result
  }

  /** `POST /whatsapp/webhook`. Returns the HTTP status; the work happens after the answer. */
  webhookReceive(raw: Buffer, signature: string | undefined): number {
    if (raw.length > MAX_WEBHOOK_BYTES) return 413
    // Nothing unsigned is ever read: no app secret yet, or a wrong signature, is 401 with nothing else said.
    if (!verifySignature(raw, signature, this.deps.secrets.get("app_secret"))) { this.signatureFailures += 1; return 401 }
    let body: unknown
    try { body = JSON.parse(raw.toString("utf8")) } catch { return 400 }
    this.lastPostAt = this.now()
    const config = this.conn().config
    for (const event of parseWebhook(body)) {
      if (event.phoneNumberId !== config.phoneNumberId) continue
      void this.dispatch(event)
    }
    return 200
  }

  private dispatch(event: WaEvent): Promise<void> {
    const key = event.kind === "message" ? event.customer.key : event.kind === "echo" ? event.customerKey : event.customerKey ?? event.id
    return this.chain(`chat:${key}`, async () => {
      try {
        if (event.kind === "message") await this.onMessage(event)
        else if (event.kind === "echo") this.onEcho(event)
        else await this.onStatus(event)
      } catch (error) { this.log(`whatsapp event failed: ${error instanceof Error ? error.message : String(error)}`) }
    })
  }

  // ── messages ────────────────────────────────────────────────────────────

  private windowOpen(chat: Pick<WaChat, "lastCustomerAt">, now: number): boolean {
    return chat.lastCustomerAt !== null && now - chat.lastCustomerAt < WINDOW_MS
  }

  private decideFor(settings: BusinessSettings, chat: WaChat, now: number) {
    const state: ChatState = { customerId: chat.chatId, blocked: chat.blocked, pausedUntil: chat.pausedUntil, lastOwnerAt: this.store.lastOwnerActivity() }
    return decide({ settings, tgEnabled: true, canReply: true, chat: state, now })
  }

  private async onMessage(event: Extract<WaEvent, { kind: "message" }>): Promise<void> {
    const { config, settings } = this.conn()
    if (!this.ready(config) || !CHAT_KEY.test(event.customer.key)) return
    const now = this.now()
    // Meta redelivers: the first sight of an id counts, the rest is dropped.
    if (!this.store.markSeen(event.id, now)) return
    this.maybeSweep()
    const chatId = event.customer.key
    // The customer's own timestamp opens the window (a late redelivery must not reopen it); too old to answer is dropped.
    const sentAt = event.ts > 0 && event.ts <= now ? event.ts : now
    if (now - sentAt >= WINDOW_MS) { this.audit("wabiz.skip.stale", chatId); return }

    const served = servable({ settings, tgEnabled: true, canReply: true, blocked: this.store.getChat(chatId)?.blocked ?? false, customerId: chatId })
    if (!served.answer) { this.skipped(chatId, served.reason); return }
    const text = event.text.slice(0, MAX_STORED_CHARS)
    if (!text) return
    if (!this.limiter.take(chatId, CHAT_MESSAGES_PER_MINUTE).ok) { this.audit("wabiz.skip.rate", chatId); return }
    const chat = this.store.upsertChat({ chatId, name: event.customer.name, username: event.customer.username, now })
    this.store.addMessage({ chatId, messageId: event.id, role: "customer", text, ts: now })
    this.store.trimChat(chatId, MAX_CHAT_MESSAGES)
    this.store.setLastCustomerAt(chatId, Math.max(sentAt, chat.lastCustomerAt ?? 0))
    const fresh = this.store.getChat(chatId)!

    const decision = this.decideFor(settings, fresh, now)
    if (!decision.answer) {
      this.skipped(chatId, decision.reason)
      if (decision.reason === "owner-around") this.deferAway(settings, fresh)
      return
    }
    this.wait(chatId, settings.replyDelaySec * 1000)
  }

  private skipped(chatId: string, reason: SkipReason): void {
    if (reason !== "disabled") this.audit(`wabiz.skip.${reason}`, chatId)
  }

  /** The owner typed in the WhatsApp Business app (a coexistence echo): the agent steps back in that chat. */
  private onEcho(event: Extract<WaEvent, { kind: "echo" }>): void {
    // Echoes of what the Gora agent itself sent were marked seen at send time: not the owner typing.
    if (!this.store.markSeen(event.id, this.now())) return
    const { settings } = this.conn()
    if (!this.ready() || !CHAT_KEY.test(event.customerKey)) return
    this.lastEchoAt = this.now()
    const known = this.store.getChat(event.customerKey)
    if (!known && !settings.enabled) return
    const now = this.now()
    const chat = known ?? this.store.upsertChat({ chatId: event.customerKey, name: "", username: null, now })
    this.store.setLastOwnerAt(chat.chatId, now)
    this.store.setPausedUntil(chat.chatId, now + settings.takeoverPauseMinutes * MINUTE)
    this.store.rejectPendingDrafts(chat.chatId)
    this.cancelPending(chat.chatId)
    this.audit("wabiz.owner.takeover", chat.chatId)
  }

  private async onStatus(event: Extract<WaEvent, { kind: "status" }>): Promise<void> {
    if (event.status !== "failed") return
    const chat = event.customerKey ? this.store.getChat(event.customerKey) : null
    this.log(`whatsapp delivery failed: code ${event.errorCode ?? "?"}`)
    if (!chat) return
    const w = this.ownerW()
    const text = event.errorCode === CODE_WINDOW_CLOSED ? w("windowClosed", { customer: this.customerLabel(chat) }) : w("deliveryFailed", { customer: this.customerLabel(chat), code: event.errorCode ?? "?" })
    await this.noticeOnce(`fail:${chat.chatId}`, text, FAILURE_NOTICE_GAP_MS)
  }

  // ── answering ───────────────────────────────────────────────────────────

  private chain<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(work)
    this.chains.set(key, next)
    void next.finally(() => { if (this.chains.get(key) === next) this.chains.delete(key) }).catch(() => undefined)
    return next
  }

  private cancelPending(chatId: string): void { this.pending.get(chatId)?.(); this.pending.delete(chatId) }
  private cancelAllPending(): void { for (const cancel of this.pending.values()) cancel(); this.pending.clear() }

  private wait(chatId: string, ms: number): void {
    this.pending.get(chatId)?.()
    const cancel = this.timers.after(() => {
      this.pending.delete(chatId)
      // Not the chat's event chain: the model takes up to 90 s, and an owner echo or a newer message must be stored meanwhile.
      void this.chain(`answer:${chatId}`, () => this.respond(chatId)).catch((error) => this.log(`whatsapp answer failed: ${error instanceof Error ? error.message : String(error)}`))
    }, ms)
    this.pending.set(chatId, cancel)
  }

  private deferAway(settings: BusinessSettings, chat: WaChat): void {
    const now = this.now()
    const until = (chat.lastCustomerAt ?? now) + WINDOW_MS
    const at = nextAwayAt(settings.away, this.store.lastOwnerActivity(), now, until)
    if (at !== null) this.wait(chat.chatId, at - now + 1000)
  }

  private recover(): void {
    try {
      const { settings } = this.conn()
      if (!settings.enabled || !this.ready()) return
      const now = this.now()
      const drafts = this.store.pendingDrafts()
      for (const chat of this.store.listChats()) {
        if (!this.windowOpen(chat, now)) continue
        if (this.store.recentMessages(chat.chatId, 1).at(-1)?.role !== "customer" || drafts.some((draft) => draft.chatId === chat.chatId)) continue
        const decision = this.decideFor(settings, chat, now)
        if (decision.answer) this.wait(chat.chatId, Math.max(settings.replyDelaySec * 1000, RECOVER_MIN_DELAY_MS))
        else if (decision.reason === "owner-around") this.deferAway(settings, chat)
      }
    } catch (error) { this.log(`whatsapp recovery failed: ${error instanceof Error ? error.message : String(error)}`) }
  }

  private typing(api: WaApi, messageId: string): () => void {
    // The indicator lasts 25 s or until we send: it is refreshed while the model writes, and only because we will answer.
    const send = () => void api.markReadTyping(messageId).catch(() => undefined)
    send()
    return this.timers.every(send, this.deps.typingEveryMs ?? 20_000)
  }

  async respond(chatId: string): Promise<void> {
    const { config, settings } = this.conn()
    const chat = this.store.getChat(chatId)
    if (!chat || !this.ready(config)) return
    const now = this.now()
    const decision = this.decideFor(settings, chat, now)
    if (!decision.answer) {
      this.skipped(chatId, decision.reason)
      if (decision.reason === "owner-around" && this.store.recentMessages(chatId, 1).at(-1)?.role === "customer") this.deferAway(settings, chat)
      return
    }
    const history = this.store.recentMessages(chatId, 20, now - settings.retentionDays * DAY)
    const last = history.at(-1)
    if (!last || last.role !== "customer") return
    // Outside the 24-hour window the agent sends nothing and spends no model call: the owner decides (card, template).
    if (!this.windowOpen(chat, now)) { await this.windowClosedCard(chat, last.text); return }

    const watermark = this.store.lastCustomerMessageId(chatId)
    const language = customerLanguage(recentCustomerText(history))
    const recentCustomer = history.filter((message) => message.role === "customer").slice(-3).map((message) => message.text).join("\n")
    const sensitive = looksSensitive(recentCustomer)
    if (!sensitive && !this.modelCap.take("wa")) {
      this.audit("wabiz.skip.cap", chatId)
      void this.noticeOnce("cap", this.ownerT()("capReached"), HOUR)
      return
    }
    const api = this.api(config)
    const stopTyping = this.typing(api, last.messageId)
    let answer: AgentAnswer
    try {
      if (sensitive) {
        answer = { reply: bizTexts(localeFromTag(language))("ack"), handover: true, reason: "", lead: null, flaw: "sensitive" }
      } else {
        try {
          const persona = await this.deps.llm.personaOf(settings.handler)
          const raw = await this.deps.llm.generate({ system: buildSystemPrompt(settings, persona, "WhatsApp"), user: buildUserPrompt(history.map((message) => ({ ...message, messageId: 0 })), chat.customerName), handler: settings.handler })
          answer = vetAnswer(parseAnswer(raw), settings, language)
        } catch { answer = { reply: "", handover: true, reason: "", lead: null, flaw: "llm" } }
      }
    } finally { stopTyping() }
    // The send is back on the event chain: the re-checks see every event that came before it, and a later one (our own
    // echo, a new message) is stored after the sent answer.
    await this.chain(`chat:${chatId}`, async () => {
      if (this.store.lastCustomerMessageId(chatId) !== watermark) return
      const fresh = this.conn()
      const freshChat = this.store.getChat(chatId)
      if (!freshChat || !this.ready(fresh.config)) return
      const again = this.decideFor(fresh.settings, freshChat, this.now())
      if (!again.answer) { this.skipped(chatId, again.reason); return }
      await this.deliver(fresh.config, fresh.settings, freshChat, answer, last.text, last.messageId)
    })
  }

  private async deliver(config: WaConfig, settings: BusinessSettings, chat: WaChat, answer: AgentAnswer, lastCustomerText: string, replyTo: string): Promise<void> {
    const t = this.ownerT()
    const w = this.ownerW()
    if (answer.reply) {
      if (settings.draftMode) await this.makeDraft(chat, answer.reply, replyTo, lastCustomerText)
      else if ((await this.sendToCustomer(config, chat, answer.reply)) === "closed") await this.windowClosedCard(chat, lastCustomerText)
    }
    if (answer.lead && (settings.mode === "leads" || answer.handover)) await this.leadCard(chat, answer.lead)
    if (answer.handover) {
      this.store.setHandoverAt(chat.chatId, this.now())
      this.store.setPausedUntil(chat.chatId, this.now() + settings.takeoverPauseMinutes * MINUTE)
      const reason = answer.flaw ? t(`flaw.${answer.flaw}`) : answer.reason || t("noReason")
      await this.tellOwner(`${w("cardTag")} · ${t("handoverCard", { customer: this.customerLabel(chat), reason, last: oneLine(lastCustomerText, 300) })}`, this.cardKeyboard(chat, t))
      this.audit("wabiz.handover", chat.chatId)
    }
  }

  private customerLabel(chat: WaChat): string {
    const phone = /^\d{6,}$/.test(chat.chatId) ? `+${chat.chatId}` : chat.chatId
    return `${chat.customerName || phone}${chat.customerName ? ` (${phone})` : ""}`
  }

  private recipientOf(chatId: string): Recipient { return /^\d{6,20}$/.test(chatId) ? { to: chatId } : { recipient: chatId } }

  /** sent; closed (the window is shut: nothing was sent); failed. The agent's message id is marked seen so its own echo is never the owner. */
  private async sendToCustomer(config: WaConfig, chat: WaChat, text: string): Promise<"sent" | "closed" | "failed"> {
    const fresh = this.store.getChat(chat.chatId)
    if (!fresh || !this.windowOpen(fresh, this.now())) return "closed"
    try {
      const sent = await this.api(config).sendText(this.recipientOf(chat.chatId), text)
      this.store.markSeen(sent.id, this.now())
      this.store.addMessage({ chatId: chat.chatId, messageId: sent.id, role: "agent", text, ts: this.now() })
      return "sent"
    } catch (error) {
      const code = error instanceof GraphError ? error.code : null
      this.log(`whatsapp send failed: ${error instanceof GraphError ? `${error.status} ${code ?? ""}` : "error"}`)
      if (code === CODE_WINDOW_CLOSED) return "closed"
      void this.noticeOnce(`sendfail:${chat.chatId}`, this.ownerW()("sendFailed", { customer: this.customerLabel(chat) }), FAILURE_NOTICE_GAP_MS)
      return "failed"
    }
  }

  private cardKeyboard(chat: WaChat, t: BizText) {
    return [[{ text: t("button.own"), callback_data: `${CB}own:${chat.ref}` }, { text: t("button.block"), callback_data: `${CB}blk:${chat.ref}` }]]
  }

  private async leadCard(chat: WaChat, lead: Lead): Promise<void> {
    const hash = createHash("sha1").update(JSON.stringify(lead)).digest("hex")
    const now = this.now()
    const current = this.store.getChat(chat.chatId) ?? chat
    if (current.leadHash === hash || (current.lastLeadAt !== null && now - current.lastLeadAt < LEAD_CARD_GAP_MS)) return
    this.store.setLead(chat.chatId, now, hash)
    const t = this.ownerT()
    const lines = (["name", "contact", "need", "details", "when"] as const).filter((key) => lead[key]).map((key) => `${t(`lead.${key}`)}: ${lead[key]}`)
    await this.tellOwner(`${this.ownerW()("cardTag")} · ${t("leadCard", { customer: this.customerLabel(chat), lines: lines.join("\n") })}`, this.cardKeyboard(chat, t))
    this.audit("wabiz.lead", chat.chatId)
  }

  // ── the closed window and the approved template ─────────────────────────

  private templateAllowed(chat: WaChat, config: WaConfig): boolean {
    return config.template !== null && config.wabaId !== "" && (chat.lastTemplateAt === null || this.now() - chat.lastTemplateAt >= DAY)
  }

  private async windowClosedCard(chat: WaChat, lastCustomerText: string): Promise<void> {
    const { config } = this.conn()
    const w = this.ownerW()
    const t = this.ownerT()
    const offer = this.templateAllowed(chat, config)
    const text = `${w("cardTag")} · ${w(offer ? "windowClosedTemplate" : "windowClosed", { customer: this.customerLabel(chat), template: config.template?.name ?? "" })}\n"${oneLine(lastCustomerText, 300)}"`
    const keyboard = [
      ...(offer ? [[{ text: w("button.template"), callback_data: `${CB}tpl:${chat.ref}` }]] : []),
      ...this.cardKeyboard(chat, t),
    ]
    // One card per customer message, however many times the answer is tried.
    await this.noticeOnce(`closed:${chat.chatId}:${chat.lastCustomerAt}`, text, DAY, keyboard)
    this.audit("wabiz.window.closed", chat.chatId)
  }

  /** The owner pressed «send template»: only an approved UTILITY template, once per chat per day, never marketing. */
  private async sendTemplate(chat: WaChat): Promise<"sent" | "off" | "refused" | "failed"> {
    const { config } = this.conn()
    if (!this.templateAllowed(chat, config) || !config.template || chat.blocked) return "off"
    const api = this.api(config)
    const previous = chat.lastTemplateAt
    let claimed = false
    try {
      const info = await api.template(config.template.name, config.template.language)
      if (!info || info.status.toUpperCase() !== "APPROVED" || info.category.toUpperCase() !== "UTILITY") return "refused"
      // Claimed before sending, so a double tap cannot send twice; given back when Graph clearly rejected the send.
      claimed = true
      this.store.setLastTemplateAt(chat.chatId, this.now())
      const sent = await api.sendTemplate(this.recipientOf(chat.chatId), config.template)
      this.store.markSeen(sent.id, this.now())
      this.store.addMessage({ chatId: chat.chatId, messageId: sent.id, role: "agent", text: `[template: ${config.template.name}]`, ts: this.now() })
      this.audit("wabiz.template.sent", chat.chatId)
      return "sent"
    } catch (error) {
      this.log(`whatsapp template failed: ${error instanceof GraphError ? `${error.status} ${error.code ?? ""}` : "error"}`)
      // A definite Graph rejection (4xx): the claim is released. Ambiguous (5xx, network): kept, the message may have gone out.
      if (claimed && error instanceof GraphError && error.status >= 400 && error.status < 500) this.store.setLastTemplateAt(chat.chatId, previous)
      return "failed"
    }
  }

  // ── drafts ──────────────────────────────────────────────────────────────

  private async makeDraft(chat: WaChat, text: string, replyTo: string, lastCustomerText: string): Promise<void> {
    const t = this.ownerT()
    const api = this.deps.ownerApi()
    for (const old of this.store.pendingDrafts().filter((draft) => draft.chatId === chat.chatId)) {
      this.store.resolveDraft(old.id, "rejected")
      const owner = this.ownerUserId()
      if (old.ownerMessageId && api && owner) await api.call("editMessageText", { chat_id: Number(owner), message_id: old.ownerMessageId, text: t("draftReplaced"), reply_markup: { inline_keyboard: [] } }).catch(() => undefined)
    }
    const draft = this.store.addDraft({ chatId: chat.chatId, replyTo, text, now: this.now() })
    const keyboard = [[{ text: t("button.allow"), callback_data: `${CB}ok:${draft.id}` }, { text: t("button.reject"), callback_data: `${CB}no:${draft.id}` }], ...this.cardKeyboard(chat, t)]
    const sent = await this.tellOwner(`${this.ownerW()("cardTag")} · ${t("draftCard", { customer: this.customerLabel(chat), last: oneLine(lastCustomerText, 300), draft: text })}`, keyboard)
    if (sent) this.store.setDraftOwnerMessage(draft.id, sent)
    this.audit("wabiz.draft", chat.chatId)
  }

  private async approve(draft: WaDraft): Promise<"sent" | "failed" | "gone" | "stale" | "closed"> {
    if (!this.store.resolveDraft(draft.id, "sent")) return "stale"
    const chat = this.store.getChat(draft.chatId)
    const { config } = this.conn()
    if (!chat || chat.blocked || !this.ready(config)) { this.store.discardDraft(draft.id); return "gone" }
    const outcome = await this.sendToCustomer(config, chat, draft.text)
    this.audit("wabiz.draft.approved", draft.chatId, outcome === "sent")
    if (outcome === "closed") { this.store.discardDraft(draft.id); return "closed" }
    if (outcome === "failed") { this.store.reopenDraft(draft.id); return "failed" }
    return "sent"
  }

  // ── the owner's buttons (Telegram callbacks with the `wb:` prefix) ──────

  handles(update: TgUpdate): boolean { return Boolean(update.callback_query?.data?.startsWith(CB)) }

  async handleUpdate(update: TgUpdate): Promise<void> {
    try { if (update.callback_query) await this.onCallback(update.callback_query) } catch (error) {
      this.log(`whatsapp button failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async onCallback(query: NonNullable<TgUpdate["callback_query"]>): Promise<void> {
    const api = this.deps.ownerApi()
    if (!api) return
    const t = this.ownerT()
    const w = this.ownerW()
    const call = (method: string, params: Record<string, unknown>) => api.call(method, params).catch(() => null)
    const answer = (text?: string, alert = false) => call("answerCallbackQuery", { callback_query_id: query.id, ...(text ? { text: text.slice(0, 200) } : {}), ...(alert && text ? { show_alert: true } : {}) })
    const userId = String(query.from.id)
    if (this.deps.auth.userFor(userId)?.role !== "owner") { await answer(t("toast.ownerOnly")); return }
    const [, op = "", first = ""] = (query.data ?? "").split(":")
    const id = Number(first)
    const message = query.message
    const markup = (keyboard: Array<Array<{ text: string; callback_data: string }>>) => message ? call("editMessageReplyMarkup", { chat_id: message.chat.id, message_id: message.message_id, reply_markup: { inline_keyboard: keyboard } }) : Promise.resolve(null)
    const settle = (text: string) => message ? call("editMessageText", { chat_id: message.chat.id, message_id: message.message_id, text, reply_markup: { inline_keyboard: [] } }) : Promise.resolve(null)
    this.audit(`wabiz.button.${op}`)
    const { settings } = this.conn()

    if (op === "own" || op === "res" || op === "blk" || op === "unb" || op === "tpl") {
      const chat = this.store.getChatByRef(id)
      if (!chat) { await answer(t("toast.stale")); return }
      if (op === "tpl") {
        const outcome = await this.sendTemplate(chat)
        if (outcome === "sent") await settle(w("templateSentCard"))
        await answer(w(`toast.template.${outcome}`), outcome !== "sent")
        return
      }
      let toast: string
      let keyboard: Array<Array<{ text: string; callback_data: string }>>
      if (op === "own") {
        this.store.setPausedUntil(chat.chatId, this.now() + settings.takeoverPauseMinutes * MINUTE)
        this.store.rejectPendingDrafts(chat.chatId)
        this.cancelPending(chat.chatId)
        toast = t("toast.paused", { hours: Math.max(1, Math.round(settings.takeoverPauseMinutes / 60)) })
        keyboard = [[{ text: t("button.giveBack"), callback_data: `${CB}res:${chat.ref}` }, { text: t("button.block"), callback_data: `${CB}blk:${chat.ref}` }]]
      } else if (op === "res") {
        this.store.setPausedUntil(chat.chatId, null)
        toast = t("toast.resumed")
        keyboard = this.cardKeyboard(chat, t)
      } else if (op === "blk") {
        this.store.setBlocked(chat.chatId, true)
        this.store.rejectPendingDrafts(chat.chatId)
        this.cancelPending(chat.chatId)
        toast = t("toast.blocked")
        keyboard = [[{ text: t("button.unblock"), callback_data: `${CB}unb:${chat.ref}` }]]
      } else {
        this.store.setBlocked(chat.chatId, false)
        toast = t("toast.unblocked")
        keyboard = this.cardKeyboard(chat, t)
      }
      await markup(keyboard)
      await answer(toast)
      return
    }
    if (op === "ok" || op === "no") {
      const draft = this.store.getDraft(id)
      if (!draft || draft.status !== "pending") {
        if (draft) await markup([])
        await answer(t("toast.stale"))
        return
      }
      if (op === "no") {
        this.store.resolveDraft(draft.id, "rejected")
        await settle(t("draftRejected"))
        await answer(t("toast.rejected"))
        return
      }
      const outcome = await this.approve(draft)
      if (outcome === "sent") await settle(t("draftSent"))
      else if (outcome === "gone") await settle(t("draftGone"))
      else if (outcome === "closed") await settle(w("draftWindowClosed"))
      await answer(outcome === "sent" ? t("toast.sent") : outcome === "stale" ? t("toast.stale") : outcome === "closed" ? w("draftWindowClosed") : t("toast.sendFailed"), outcome !== "sent" && outcome !== "stale")
      return
    }
    await answer(t("toast.stale"))
  }

  // ── telling the owner ───────────────────────────────────────────────────

  /** A card to the owner's private Telegram bot chat; returns its message id (null when the bot or an owner is missing). */
  private async tellOwner(text: string, keyboard?: Array<Array<{ text: string; callback_data: string }>>): Promise<number | null> {
    const api = this.deps.ownerApi()
    const owner = this.ownerUserId()
    if (!api || !owner) { this.log("whatsapp: no owner card channel (Telegram bot not running or no paired owner)"); return null }
    try {
      const sent = await api.call<{ message_id: number }>("sendMessage", { chat_id: Number(owner), text: text.slice(0, 4000), ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}) })
      return sent?.message_id ?? null
    } catch { this.log("whatsapp: owner card could not be sent"); return null }
  }

  private async noticeOnce(key: string, text: string, gap = DAY, keyboard?: Array<Array<{ text: string; callback_data: string }>>): Promise<void> {
    const last = this.noticed.get(key)
    if (last !== undefined && this.now() - last < gap) return
    this.noticed.set(key, this.now())
    if (this.noticed.size > 1000) this.noticed.clear()
    await this.tellOwner(text, keyboard)
  }

  // ── retention ───────────────────────────────────────────────────────────

  private maybeSweep(): void { if (this.now() - this.lastSweep >= 10 * MINUTE) this.sweep() }

  sweep(): number {
    this.lastSweep = this.now()
    try {
      const removed = this.store.purgeOlderThan(this.now() - this.conn().settings.retentionDays * DAY)
      this.store.pruneSeen(this.now() - SEEN_KEEP_MS)
      return removed
    } catch (error) { this.log(`whatsapp sweep failed: ${error instanceof Error ? error.message : String(error)}`); return 0 }
  }

  // ── the settings screen (tRPC) ──────────────────────────────────────────

  private secretView(): WaCheck["secrets"] {
    const view = {} as WaCheck["secrets"]
    for (const name of WA_SECRETS) view[name] = { set: this.deps.secrets.has(name), fingerprint: this.deps.secrets.fingerprint(name) }
    return view
  }

  overview() {
    const { config, settings } = this.conn()
    return {
      config, settings,
      secrets: this.secretView(),
      webhookUrl: webhookUrl(config),
      publicUrlHint: this.deps.publicUrlHint?.() ?? null,
      ready: this.ready(config),
      ownerCards: this.ownerUserId() !== null && this.deps.ownerApi() !== null,
      chats: this.store.listChats().length,
      pendingDrafts: this.store.pendingDrafts().length,
    }
  }

  saveConfig(patch: unknown): WaConfig {
    const parsed = waConfigPatchSchema.safeParse(patch)
    if (!parsed.success) throw new WaServiceError("bad_input", "Invalid connection data")
    const { config, settings } = this.conn()
    const next = normalizeConfig({ ...config, ...parsed.data })
    if (next.publicBaseUrl) next.publicBaseUrl = next.publicBaseUrl.replace(/\/+$/, "")
    // Another phone number is another business: what customers wrote to the old one does not carry over.
    if (config.phoneNumberId && next.phoneNumberId !== config.phoneNumberId) { this.cancelAllPending(); this.store.purgeData() }
    this.store.saveConn(next, settings, this.now())
    this.audit("wabiz.config")
    return next
  }

  setSecret(name: WaSecretName, value: string): { fingerprint: string | null } {
    const trimmed = value.trim()
    if (!(WA_SECRETS as readonly string[]).includes(name) || !isValidSecret(name, trimmed)) throw new WaServiceError("bad_input", "Invalid value")
    this.deps.secrets.set(name, trimmed)
    this.audit(`wabiz.secret.${name}`)
    return { fingerprint: this.deps.secrets.fingerprint(name) }
  }

  clearSecret(name: WaSecretName): void {
    if (!(WA_SECRETS as readonly string[]).includes(name)) throw new WaServiceError("bad_input", "Unknown secret")
    this.deps.secrets.clear(name)
    if (name !== "verify_token") this.cancelAllPending()
    this.audit(`wabiz.secret.${name}.cleared`)
  }

  /** A new random verify token; shown to the owner once (he pastes it into Meta), never readable afterwards. */
  generateVerifyToken(): string {
    const token = randomBytes(24).toString("hex")
    this.deps.secrets.set("verify_token", token)
    this.audit("wabiz.secret.verify_token")
    return token
  }

  /** Looks at what Meta says about the phone number and the template (real calls only when the owner asks). */
  async check(): Promise<WaCheck> {
    const { config } = this.conn()
    const out: WaCheck = {
      phone: { ok: false },
      template: { configured: config.template !== null },
      webhook: { url: webhookUrl(config), https: webhookUrl(config) !== null, lastVerifyAt: this.lastVerifyAt, lastPostAt: this.lastPostAt, lastEchoAt: this.lastEchoAt, signatureFailures: this.signatureFailures },
      secrets: this.secretView(),
      ownerCards: this.ownerUserId() !== null && this.deps.ownerApi() !== null,
      ready: this.ready(config),
    }
    if (config.phoneNumberId && this.deps.secrets.has("access_token")) {
      const api = this.api(config)
      try { out.phone = { ok: true, ...(await api.phoneInfo()) } } catch (error) { out.phone = { ok: false, error: error instanceof GraphError ? `${error.code ?? error.status}: ${error.message}` : "error" } }
      if (config.template && config.wabaId) {
        try {
          const info = await api.template(config.template.name, config.template.language)
          out.template = info ? { configured: true, ok: info.status.toUpperCase() === "APPROVED" && info.category.toUpperCase() === "UTILITY", status: info.status, category: info.category } : { configured: true, ok: false, error: "not found" }
        } catch (error) { out.template = { configured: true, ok: false, error: error instanceof GraphError ? `${error.code ?? error.status}: ${error.message}` : "error" } }
      }
    }
    return out
  }

  updateSettings(patch: unknown): BusinessSettings {
    const parsed = whatsappSettingsPatchSchema.safeParse(patch)
    if (!parsed.success) throw new WaServiceError("bad_input", "Invalid settings")
    const { config, settings } = this.conn()
    try {
      const next = applyPatch(settings, parsed.data, whatsappSettingsSchema)
      this.store.saveConn(config, next, this.now())
      if (!next.enabled) this.cancelAllPending()
      this.audit("wabiz.settings")
      return next
    } catch { throw new WaServiceError("bad_input", "Invalid settings") }
  }

  chats() {
    const now = this.now()
    return this.store.listChats().map((chat) => ({
      ref: chat.ref, customerId: chat.chatId, name: chat.customerName, blocked: chat.blocked, pausedUntil: chat.pausedUntil, lastCustomerAt: chat.lastCustomerAt,
      windowOpen: this.windowOpen(chat, now), messages: this.store.messageCount(chat.chatId),
    }))
  }

  setChatBlocked(chatId: string, blocked: boolean): void {
    this.store.setBlocked(chatId, blocked)
    if (blocked) { this.store.rejectPendingDrafts(chatId); this.cancelPending(chatId) }
  }

  clearPause(chatId: string): void { this.store.setPausedUntil(chatId, null) }

  purge(): void { this.cancelAllPending(); this.store.purgeData(); this.audit("wabiz.purge") }

  /** Drafts waiting for approval, for the desktop screen (the owner's own agent's words and a short quote). */
  drafts() {
    return this.store.pendingDrafts().map((draft) => {
      const chat = this.store.getChat(draft.chatId)
      const last = this.store.recentMessages(draft.chatId, 5).filter((message) => message.role === "customer").at(-1)
      return { id: draft.id, customer: chat ? this.customerLabel(chat) : draft.chatId, last: oneLine(last?.text ?? "", 300), text: draft.text, windowOpen: chat ? this.windowOpen(chat, this.now()) : false, createdAt: draft.createdAt }
    })
  }

  async approveDraft(id: number): Promise<"sent" | "failed" | "gone" | "stale" | "closed"> {
    const draft = this.store.getDraft(id)
    if (!draft) return "stale"
    return this.approve(draft)
  }

  rejectDraft(id: number): boolean { return this.store.resolveDraft(id, "rejected") }
}
