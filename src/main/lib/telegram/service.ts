/**
 * The bot as the rest of Gora sees it: one service on the server with the settings procedures (token, start/stop,
 * pairing, users, groups, bindings) and the agent tool. The token is a plugin secret ("telegram" / bot_token): it is
 * never returned, the screen gets a fingerprint and the bot's @name. State that the screen lists lives in the
 * `telegram_*` tables; the switch and the offset live in `hub_runtime`.
 */
import { randomBytes } from "node:crypto"
import { eq } from "drizzle-orm"
import { chats, getDatabase } from "../db"
import { kv as defaultKv, type Kv } from "../db/kv"
import { getRunRegistry } from "../runs/registry"
import { getRuntime } from "../../runtime"
import { RUN_STATUS_CHANGED_CHANNEL, type RunStatusChangedPayload } from "../../../shared/run-status-events"
import { deletePluginSecret, fingerprintOf, setPluginSecret } from "../secrets/store"
import { resolvePluginSecrets } from "../secrets/resolve"
import { isTelegramRole, type TelegramRole } from "../../../shared/telegram"
import { TelegramApi, TelegramApiError } from "./api"
import { TelegramAuth } from "./auth"
import { BusinessService } from "./business/service"
import { BusinessStore } from "./business/store"
import { createBusinessLlm, type BusinessLlm } from "./business/llm"
import { ModelCallCap } from "../business/core/guards"
import { WaBusinessService } from "../business/channels/whatsapp/service"
import { WaStore } from "../business/channels/whatsapp/store"
import { vaultSecrets, type WaSecrets } from "../business/channels/whatsapp/secrets"
import type { WaApi } from "../business/channels/whatsapp/api"
import type { WaConfig } from "../business/channels/whatsapp/config"
import { createGoraBridge } from "./bridge"
import { OFFSET_KEY, TelegramGateway, type GatewayConfig, type GatewayStatus } from "./gateway"
import type { GoraPort } from "./port"
import { visibleTo } from "./menus"
import { TelegramStore, type TgBindingKind } from "./store"
import { GroupHistory, CAN_READ_ALL_KEY } from "./history"
import { ReplyMirror, type MirrorRun } from "./mirror"
import { textsFor } from "./texts"
import { ownerUiLocale } from "../i18n"

type KvLike = Pick<Kv, "get" | "set" | "remove" | "getJson" | "setJson" | "listPrefix">

export const SECRET_SOURCE = "telegram"
export const TOKEN_SECRET = "bot_token"
const META_KEY = "telegram.token.meta"

export class TelegramServiceError extends Error {
  constructor(readonly code: "no_token" | "bad_token" | "not_found" | "bad_input", message: string) { super(message) }
}

export interface ServiceDeps {
  store?: TelegramStore
  kv?: KvLike
  port?: GoraPort
  /** The token and where the API lives (tests point it at a mock). */
  readToken?: () => string | null
  saveToken?: (token: string) => void
  clearToken?: () => void
  baseUrl?: () => string | undefined
  /** What the screen shows of the token (default: the vault's fingerprint). */
  fingerprint?: (token: string) => string
  gatewayOptions?: Partial<Pick<GatewayConfig, "pollTimeoutSeconds" | "fetchImpl">> & { botOptions?: import("./bot").BotOptions }
  now?: () => number
  /** Business chat automation: its model (tests bring a scripted one). */
  businessLlm?: BusinessLlm
  /** WhatsApp Business: its secrets and Graph API client (tests bring fakes). */
  whatsappSecrets?: WaSecrets
  whatsappApi?: (config: WaConfig) => WaApi
  /** Pauses between retries of a start that failed at boot (default 5 s, doubling up to 5 min). */
  startRetryMs?: { initial: number; max: number }
  /** Where finished runs are announced, and how the mirror looks a run or a chat name up (tests bring their own; the default is the runtime's). */
  mirror?: {
    subscribe?: (listener: (payload: { runId: string; status: string }) => void) => () => void
    run?: (runId: string) => MirrorRun | null
    chatName?: (chatId: string) => string | null
  }
}

export interface TelegramStatusView {
  enabled: boolean
  running: boolean
  hasToken: boolean
  fingerprint: string | null
  botUsername: string | null
  mode: "polling" | "webhook"
  lastError: string | null
  pairing: { role: TelegramRole; expiresAt: number } | null
  webhook: { publicUrl: string } | null
  /** getMe: false while privacy mode hides ordinary group messages from the bot (group history is then empty); null when unknown. */
  canReadAllGroupMessages: boolean | null
}

export class TelegramService {
  readonly store: TelegramStore
  readonly auth: TelegramAuth
  /** Telegram Business chat automation (business/): connections, settings, the answering agent. */
  readonly business: BusinessService
  /** WhatsApp Business chat automation (business/channels/whatsapp): the second business-chat channel; its owner cards go through this bot. */
  readonly whatsapp: WaBusinessService
  private readonly kv: KvLike
  private port: GoraPort | null
  private gateway: TelegramGateway | null = null
  private starting: Promise<void> | null = null
  private lastStartError: string | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private unsubscribeRuns: (() => void) | null = null
  readonly history: GroupHistory
  readonly mirror: ReplyMirror

  constructor(private readonly deps: ServiceDeps = {}) {
    this.kv = deps.kv ?? defaultKv
    this.store = deps.store ?? new TelegramStore()
    this.history = new GroupHistory(this.store, deps.now)
    this.mirror = new ReplyMirror({
      kv: this.kv, store: this.store,
      port: {
        attach: (runId, handlers) => this.getPort().attach(runId, handlers),
        redact: (text, projectId) => this.getPort().redact(text, projectId),
        projectOfChat: (chatId) => this.getPort().projectOfChat(chatId),
      },
      run: deps.mirror?.run ?? defaultMirrorRun,
      chatName: deps.mirror?.chatName ?? defaultChatName,
      boundChats: (chatId) => this.boundChatsFor({ chatId }),
      notify: (chatKey, markdown) => this.notify(chatKey, markdown),
      followed: (runId) => this.gateway?.bot.wasFollowing(runId) ?? false,
      cutNote: () => textsFor(ownerUiLocale())("mirror.cut"),
      log: (message) => console.warn(`[telegram] ${message}`),
    })
    this.auth = new TelegramAuth(this.store, { kv: this.kv, now: deps.now })
    this.port = deps.port ?? null
    const businessLlm = deps.businessLlm ?? createBusinessLlm()
    const modelCap = new ModelCallCap(deps.now ?? Date.now)
    this.business = new BusinessService({ modelCap, store: new BusinessStore(), tgStore: this.store, auth: this.auth, llm: businessLlm, now: deps.now, log: (message) => console.warn(`[telegram] ${message}`) })
    this.whatsapp = new WaBusinessService({
      modelCap,
      store: new WaStore(), tgStore: this.store, auth: this.auth, llm: businessLlm, secrets: deps.whatsappSecrets ?? vaultSecrets(), createApi: deps.whatsappApi, now: deps.now,
      ownerApi: () => this.business.getApi(), publicUrlHint: () => this.kv.getJson<{ publicUrl: string }>("telegram.webhook")?.publicUrl ?? null,
      log: (message) => console.warn(`[whatsapp] ${message}`),
    })
    // The owner's WhatsApp buttons arrive as Telegram callbacks (`wb:`): the Telegram business service hands them over.
    this.business.use(this.whatsapp)
  }

  private getPort(): GoraPort { return (this.port ??= createGoraBridge()) }

  private token(): string | null {
    if (this.deps.readToken) return this.deps.readToken()
    try { return resolvePluginSecrets(SECRET_SOURCE)[TOKEN_SECRET] ?? null } catch { return null }
  }

  private meta(): { fingerprint: string; botUsername: string } | null { return this.kv.getJson(META_KEY) }

  /** The owner switched the bot on (cheap: one key, no secrets). */
  isEnabled(): boolean { return this.kv.get("telegram.enabled") === "1" }

  status(): TelegramStatusView {
    const gateway: GatewayStatus | null = this.gateway?.status() ?? null
    const hook = this.kv.getJson<{ publicUrl: string }>("telegram.webhook")
    return {
      enabled: this.kv.get("telegram.enabled") === "1",
      running: gateway?.running ?? false,
      hasToken: this.token() !== null,
      fingerprint: this.meta()?.fingerprint ?? null,
      botUsername: gateway?.botUsername ?? this.meta()?.botUsername ?? null,
      mode: this.kv.get("telegram.mode") === "webhook" && hook ? "webhook" : "polling",
      lastError: gateway?.lastError ?? this.lastStartError,
      pairing: this.auth.pendingPairing(),
      // Only the public URL: the secret path and token stay on the server (they would let anyone forge updates).
      webhook: hook ? { publicUrl: hook.publicUrl } : null,
      canReadAllGroupMessages: this.kv.get(CAN_READ_ALL_KEY) === "1" ? true : this.kv.get(CAN_READ_ALL_KEY) === "0" ? false : null,
    }
  }

  /** Checks the token with Telegram (getMe) before keeping it; never returns it. */
  async setToken(token: string): Promise<{ botUsername: string; fingerprint: string }> {
    const trimmed = token.trim()
    if (!/^\d{3,}:[\w-]{20,}$/.test(trimmed)) throw new TelegramServiceError("bad_token", "Token format")
    let username: string
    try {
      const me = await new TelegramApi({ token: trimmed, baseUrl: this.deps.baseUrl?.(), fetchImpl: this.deps.gatewayOptions?.fetchImpl }).getMe()
      username = me.username ?? ""
    } catch (error) {
      throw new TelegramServiceError("bad_token", error instanceof TelegramApiError ? `Telegram: ${error.description}` : "Telegram unreachable")
    }
    await this.stop()
    if (this.deps.saveToken) this.deps.saveToken(trimmed)
    else setPluginSecret(SECRET_SOURCE, TOKEN_SECRET, trimmed)
    const fingerprint = (this.deps.fingerprint ?? fingerprintOf)(trimmed)
    this.kv.setJson(META_KEY, { fingerprint, botUsername: username })
    // update_ids are per bot: another bot's offset would hide this bot's first updates.
    this.kv.remove(OFFSET_KEY)
    return { botUsername: username, fingerprint }
  }

  async clearToken(): Promise<void> {
    await this.stop()
    if (this.deps.clearToken) this.deps.clearToken()
    else deletePluginSecret(SECRET_SOURCE, TOKEN_SECRET)
    this.kv.remove(META_KEY)
    this.kv.remove(OFFSET_KEY)
  }

  private config(token: string): GatewayConfig {
    const hook = this.kv.getJson<{ publicUrl: string; secretPath: string; secretToken: string }>("telegram.webhook")
    const webhook = this.kv.get("telegram.mode") === "webhook" && hook ? { url: `${hook.publicUrl.replace(/\/+$/, "")}/telegram/${hook.secretPath}`, secretPath: hook.secretPath, secretToken: hook.secretToken } : null
    return { token, baseUrl: this.deps.baseUrl?.(), webhook, ...this.deps.gatewayOptions }
  }

  async start(): Promise<void> {
    if (this.starting) return this.starting
    this.starting = (async () => {
      if (this.gateway?.status().running) return
      const token = this.token()
      if (!token) throw new TelegramServiceError("no_token", "No bot token")
      const gateway = new TelegramGateway({ store: this.store, auth: this.auth, port: this.getPort(), kv: this.kv, config: this.config(token), botOptions: this.deps.gatewayOptions?.botOptions, business: this.business })
      try {
        await gateway.start()
      } catch (error) {
        this.lastStartError = error instanceof TelegramApiError ? `${error.code} ${error.description}` : error instanceof Error ? error.message : String(error)
        throw new TelegramServiceError("bad_token", this.lastStartError)
      }
      this.lastStartError = null
      this.gateway = gateway
      this.kv.set("telegram.enabled", "1")
      this.watchRuns()
    })().finally(() => { this.starting = null })
    return this.starting
  }

  /**
   * The bot is switched on but its start failed (network, DNS, a 5xx from Telegram): try again, with growing pauses,
   * until it runs, is switched off or loses its token.
   */
  scheduleStartRetry(delay = this.deps.startRetryMs?.initial ?? 5000): void {
    this.cancelStartRetry()
    const timer = setTimeout(() => {
      this.retryTimer = null
      if (!this.isEnabled() || this.token() === null || this.gateway?.status().running) return
      this.start().then(
        () => console.log(`[telegram] bot @${this.status().botUsername ?? "?"} is running`),
        (error) => {
          console.warn("[telegram] start retry failed:", error instanceof Error ? error.message : error)
          this.scheduleStartRetry(Math.min(delay * 2, this.deps.startRetryMs?.max ?? 300_000))
        },
      )
    }, delay)
    timer.unref?.()
    this.retryTimer = timer
  }

  private cancelStartRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  /** Finished runs go to the reply mirror (the per-chat «Ответы в Telegram» switch). */
  private watchRuns(): void {
    this.unwatchRuns()
    try {
      const subscribe = this.deps.mirror?.subscribe ?? ((listener) => getRuntime().events.subscribe((event) => {
        if (event.channel === RUN_STATUS_CHANGED_CHANNEL) listener(event.payload as RunStatusChangedPayload)
      }))
      this.unsubscribeRuns = subscribe((payload) => { void this.mirror.onRunStatus(payload) })
    } catch (error) { console.warn("[telegram] reply mirror is off:", error instanceof Error ? error.message : error) }
  }

  private unwatchRuns(): void {
    this.unsubscribeRuns?.()
    this.unsubscribeRuns = null
  }

  async stop(): Promise<void> {
    this.unwatchRuns()
    this.cancelStartRetry()
    this.kv.set("telegram.enabled", "0")
    // The owner turned the bot off (or took its token away): what it remembered of groups goes with it.
    try { this.store.purgeMessagesBefore(Number.MAX_SAFE_INTEGER) } catch { /* nothing to purge */ }
    const gateway = this.gateway
    this.gateway = null
    await gateway?.bot.abandonActive().catch(() => undefined)
    await gateway?.stop()
  }

  /** Server shutdown: stop receiving without clearing the "enabled" switch. */
  async shutdown(): Promise<void> {
    this.unwatchRuns()
    this.cancelStartRetry()
    this.whatsapp.stop()
    const gateway = this.gateway
    this.gateway = null
    await gateway?.stop()
  }

  async setMode(mode: "polling" | "webhook", publicUrl?: string): Promise<void> {
    if (mode === "webhook") {
      if (!publicUrl || !/^https:\/\//i.test(publicUrl)) throw new TelegramServiceError("bad_input", "Webhook needs an https URL")
      this.kv.setJson("telegram.webhook", { publicUrl, secretPath: randomBytes(16).toString("hex"), secretToken: randomBytes(24).toString("hex") })
    }
    this.kv.set("telegram.mode", mode)
    if (this.gateway?.status().running) {
      await this.shutdown()
      // shutdown() stopped WhatsApp Business too (its sweeper and pending reply timers); a mode change is a restart, not an exit.
      try { await this.start() } finally { this.whatsapp.start() }
    }
  }

  /** `POST /telegram/<secretPath>` (http.ts). */
  webhook(secretPath: string, secretHeader: string | undefined, body: string): number {
    return this.gateway?.handleWebhook(secretPath, secretHeader, body) ?? 404
  }

  // ── settings screen ─────────────────────────────────────────────────────

  issuePairing(role: TelegramRole) { return this.auth.issuePairing(role) }
  users() { return this.store.listUsers() }

  setUserRole(userId: string, role: TelegramRole): boolean {
    if (!isTelegramRole(role)) throw new TelegramServiceError("bad_input", "Unknown role")
    return this.store.setUserRole(userId, role)
  }

  removeUser(userId: string): boolean { return this.store.removeUser(userId, Date.now()) }

  chats() {
    const bindings = new Map(this.store.listBindings().map((binding) => [binding.chatKey, binding]))
    return this.store.listChats().filter((chat) => chat.topicId === null).map((chat) => ({ ...chat, binding: bindings.get(chat.chatKey) ?? null }))
  }

  setChatAllowed(chatKey: string, allowed: boolean): boolean { return this.store.setChatAllowed(chatKey, allowed) }
  setChatMode(chatKey: string, mode: "mention" | "all"): boolean { return this.store.setChatMode(chatKey, mode) }
  audit(limit = 50) { return this.store.lastAudit(limit) }

  async targets() {
    const port = this.getPort()
    const [projects, agents] = await Promise.all([port.listProjects(), port.listAgents()])
    return { projects: projects.map(({ id, name }) => ({ id, name })), agents }
  }

  async setBinding(chatKey: string, kind: TgBindingKind | null, targetId: string | null): Promise<void> {
    const chat = this.store.getChat(chatKey)
    if (!chat) throw new TelegramServiceError("not_found", "Chat not found")
    if (kind === null || targetId === null) { this.store.removeBinding(chatKey); this.store.audit({ ts: Date.now(), userId: null, chatKey, action: "settings.unbind" }); return }
    const port = this.getPort()
    let projectId: string | null = null
    let subChatId: string | null = null
    if (kind === "project") {
      if (!(await port.listProjects()).some((project) => project.id === targetId)) throw new TelegramServiceError("not_found", "Project not found")
      projectId = targetId
    } else if (kind === "agent" || chat.kind !== "private") {
      const target = await port.resolveTarget({ kind, targetId }, { fresh: true, name: `Telegram · ${chat.title}` }).catch(() => null)
      if (!target) throw new TelegramServiceError("not_found", "Target not found")
      subChatId = target.subChatId
      projectId = target.projectId
    }
    this.store.setBinding({ chatKey, kind, targetId, subChatId, projectId, updatedBy: "settings", now: Date.now() })
    this.store.audit({ ts: Date.now(), userId: null, chatKey, action: "settings.bind", target: `${kind}:${targetId}` })
  }

  // ── «Ответы в Telegram» ─────────────────────────────────────────────────

  /** The chat page's switch: `available` only while the bot is switched on and has a token (the toggle is hidden otherwise). */
  /** The Telegram chats the run is answered in at this moment (empty while the bot is stopped). */
  chatKeysFollowing(runId: string): string[] { return this.gateway?.bot.chatKeysFollowing(runId) ?? [] }

  mirrorState(chatId: string): { available: boolean; enabled: boolean } {
    const status = this.status()
    return { available: status.enabled && status.hasToken, enabled: this.mirror.enabled(chatId) }
  }

  setMirror(chatId: string, enabled: boolean): { available: boolean; enabled: boolean } {
    this.mirror.set(chatId, enabled)
    return this.mirrorState(chatId)
  }

  // ── the agent tool ──────────────────────────────────────────────────────

  /** Chats this Gora chat may write to: those bound to it (or, for a project chat, to its project), where the bot may speak. */
  async boundChatsFor(gora: { chatId: string }): Promise<string[]> {
    if (!this.gateway?.status().running) return []
    const port = this.getPort()
    const projectId = port.projectOfChat(gora.chatId)
    const keys: string[] = []
    let overview: Awaited<ReturnType<GoraPort["overview"]>> | null = null
    for (const binding of this.store.listBindings()) {
      const group = this.store.getChat(binding.chatKey.split(":")[0]!)
      if (!group || !(group.kind === "private" || group.allowed)) continue
      if (group.kind === "private") {
        // A private chat is its user's: not for someone who was removed, nor for a project their role may not see.
        const user = this.store.getUser(group.chatKey)
        if (!user) continue
        if (binding.kind === "project" && binding.projectId) {
          overview ??= await port.overview()
          if (!visibleTo(user.role, overview).some((project) => project.id === binding.projectId)) continue
        }
      }
      let mine = false
      if (binding.subChatId) mine = port.chatOfSubChat(binding.subChatId) === gora.chatId
      else if (binding.kind === "project") mine = binding.projectId === projectId && binding.projectId !== null
      else if (binding.kind === "hub") mine = (await port.resolveTarget({ kind: "hub", targetId: "hub" }, { peek: true }).catch(() => null))?.chatId === gora.chatId
      if (mine) keys.push(binding.chatKey)
    }
    return keys
  }

  async notify(chatKey: string, markdown: string, file?: { name: string; data: Buffer; mime?: string }): Promise<boolean> {
    return (await this.gateway?.bot.notify(chatKey, markdown, file)) ?? false
  }
}

function defaultMirrorRun(runId: string): MirrorRun | null {
  const run = getRunRegistry().get(runId)
  return run ? { id: run.id, chatId: run.chatId, subChatId: run.subChatId, clientMessageId: run.clientMessageId, target: run.target, parentRunId: run.parentRunId } : null
}

function defaultChatName(chatId: string): string | null {
  return getDatabase().select({ name: chats.name }).from(chats).where(eq(chats.id, chatId)).get()?.name ?? null
}

let shared: TelegramService | null = null
export function getTelegramService(): TelegramService { return (shared ??= new TelegramService()) }
export function setTelegramService(service: TelegramService | null): void { shared = service }

/** Server boot: start the bot when it was switched on and has a token. A failure is logged, never fatal. */
export async function startTelegramIfEnabled(service: TelegramService = getTelegramService()): Promise<void> {
  if (service.status().enabled !== true || !service.status().hasToken) return
  try { await service.start(); console.log(`[telegram] bot @${service.status().botUsername ?? "?"} is running`) }
  catch (error) {
    console.warn("[telegram] did not start:", error instanceof Error ? error.message : error)
    service.scheduleStartRetry()
  }
}
