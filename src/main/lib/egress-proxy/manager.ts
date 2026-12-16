/**
 * «Прокси / VDS»: applies the owner's egress settings to the running process.
 *
 * While the toggle is on:
 *  - `process.env` gets HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY (and the lowercase forms). Every child
 *    the server starts — Claude Code, Codex, ACP agents, terminals, background commands, git — is built from
 *    `process.env`, so a switch reaches the NEXT run without a restart. A process that is already running keeps the
 *    environment it started with: `status().runsBeforeSwitch` lists those runs.
 *  - the global undici dispatcher routes the server's own fetches (Telegram, model APIs, plugins) through the proxy.
 *
 * Switched off, the variables and the dispatcher return to what the process had before (nothing changes when the
 * feature was never used). Loopback, private ranges and docker service names are never proxied.
 */
import { isIP } from "node:net"
import type { Dispatcher } from "undici"
import {
  EGRESS_ENV_KEYS,
  buildProxyEnv,
  dispatcherKindFor,
  parseProxyUrl,
  publicProxyUrl,
  redactProxySecrets,
  type EgressProxyStatus,
  type ParsedProxyUrl,
} from "../../../shared/egress-proxy"
import { createEgressDispatcher, createProxyOnlyDispatcher, type ProxyCredentials } from "./dispatcher"

export interface StoredEgressProxy {
  enabled: boolean
  /** `scheme://host:port`, never with credentials. */
  url: string
  extraNoProxy: string
  switchedAt: number | null
  lastIp: { ip: string; at: number; viaProxy: boolean } | null
  lastError: { message: string; at: number } | null
}

export const EMPTY_EGRESS_PROXY: StoredEgressProxy = { enabled: false, url: "", extraNoProxy: "", switchedAt: null, lastIp: null, lastError: null }

export interface EgressManagerDeps {
  load(): StoredEgressProxy
  save(value: StoredEgressProxy): void
  credentials(): Promise<ProxyCredentials>
  setCredentials(value: ProxyCredentials): Promise<void>
  encryptionAvailable(): boolean
  listActiveRuns(): Array<{ id: string; provider: string; startedAt: number }>
  env?: NodeJS.ProcessEnv
  getGlobalDispatcher(): Dispatcher
  setGlobalDispatcher(dispatcher: Dispatcher): void
  /** Drops caches that hold a copy of the environment (the login-shell environment of git). */
  onEnvChanged?(): void
  now?(): number
  /** One request for the external IP through `dispatcher`; resolves with the response text. */
  fetchIpText?(url: string, dispatcher: Dispatcher | null): Promise<string>
  /** Hook for tests that must not build real agents. */
  createDispatcher?: typeof createEgressDispatcher
}

export const IP_ECHO_URLS = ["https://api.ipify.org?format=json", "https://icanhazip.com"] as const

/** The IP from an echo service's answer (`{"ip":"1.2.3.4"}` or a bare address), or null. */
export function parseIpAnswer(text: string): string | null {
  const trimmed = text.trim()
  let candidate = trimmed
  if (trimmed.startsWith("{")) {
    try { candidate = String((JSON.parse(trimmed) as { ip?: unknown }).ip ?? "") } catch { return null }
  }
  candidate = candidate.trim()
  return isIP(candidate) ? candidate : null
}

export class EgressProxyManager {
  private readonly env: NodeJS.ProcessEnv
  private readonly now: () => number
  private originalEnv: Record<string, string | undefined> | null = null
  private originalDispatcher: Dispatcher | null = null
  private installed: Dispatcher | null = null

  constructor(private readonly deps: EgressManagerDeps) {
    this.env = deps.env ?? process.env
    this.now = deps.now ?? Date.now
  }

  /** Applies the stored settings once at startup. Does not count as a switch. */
  async init(): Promise<void> {
    await this.apply()
  }

  private parsed(stored: StoredEgressProxy): ParsedProxyUrl | null {
    const result = parseProxyUrl(stored.url)
    return result.ok ? result.proxy : null
  }

  private async apply(): Promise<void> {
    const stored = this.deps.load()
    const proxy = this.parsed(stored)
    const kind = dispatcherKindFor(stored.enabled, proxy)
    if (kind === "direct" || !proxy) {
      this.restore()
      return
    }
    const auth = await this.deps.credentials()
    if (!this.originalEnv) {
      this.originalEnv = {}
      for (const key of EGRESS_ENV_KEYS) this.originalEnv[key] = this.env[key]
    }
    Object.assign(this.env, buildProxyEnv(proxy, auth, stored.extraNoProxy))
    const plan = (this.deps.createDispatcher ?? createEgressDispatcher)({ enabled: true, proxy, auth, extraNoProxy: stored.extraNoProxy })
    if (plan) {
      if (!this.originalDispatcher) this.originalDispatcher = this.deps.getGlobalDispatcher()
      this.deps.setGlobalDispatcher(plan.dispatcher)
      const previous = this.installed
      this.installed = plan.dispatcher
      void previous?.close().catch(() => undefined)
    }
    this.deps.onEnvChanged?.()
  }

  private restore(): void {
    if (this.originalEnv) {
      for (const key of EGRESS_ENV_KEYS) {
        const value = this.originalEnv[key]
        if (value === undefined) delete this.env[key]
        else this.env[key] = value
      }
      this.originalEnv = null
    }
    if (this.originalDispatcher) {
      this.deps.setGlobalDispatcher(this.originalDispatcher)
      this.originalDispatcher = null
      const previous = this.installed
      this.installed = null
      void previous?.close().catch(() => undefined)
    }
    this.deps.onEnvChanged?.()
  }

  private update(patch: Partial<StoredEgressProxy>, switched: boolean): StoredEgressProxy {
    const next = { ...this.deps.load(), ...patch, ...(switched ? { switchedAt: this.now() } : {}) }
    this.deps.save(next)
    return next
  }

  async setEnabled(enabled: boolean): Promise<void> {
    const current = this.deps.load()
    if (enabled && !this.parsed(current)) throw new EgressProxyError("NO_URL")
    if (current.enabled === enabled) return
    this.update({ enabled }, true)
    await this.apply()
  }

  /**
   * Saves the URL, the exceptions and the credentials. A password of `undefined` keeps the stored one, `""` clears it.
   * Credentials typed into the URL move to the encrypted store.
   */
  async configure(input: { url?: string; username?: string; password?: string; extraNoProxy?: string }): Promise<void> {
    const before = this.deps.load()
    let url = before.url
    let credentials = await this.deps.credentials()
    if (input.url !== undefined) {
      const text = input.url.trim()
      if (!text) { url = ""; credentials = { username: "", password: "" } }
      else {
        const result = parseProxyUrl(text)
        if (!result.ok) throw new EgressProxyError(result.reason === "protocol" ? "BAD_PROTOCOL" : "BAD_URL")
        url = publicProxyUrl(result.proxy)
        if (result.proxy.username || result.proxy.password) credentials = { username: result.proxy.username, password: result.proxy.password }
      }
    }
    if (input.username !== undefined) credentials = { ...credentials, username: input.username.trim() }
    if (input.password !== undefined) credentials = { ...credentials, password: input.password }
    if (!url) credentials = { username: "", password: "" }
    const credentialsChanged = credentials.username !== (await this.deps.credentials()).username || credentials.password !== (await this.deps.credentials()).password
    if (credentialsChanged) {
      if ((credentials.username || credentials.password) && !this.deps.encryptionAvailable()) throw new EgressProxyError("NO_ENCRYPTION")
      await this.deps.setCredentials(credentials)
    }
    const extraNoProxy = input.extraNoProxy === undefined ? before.extraNoProxy : input.extraNoProxy.trim().slice(0, 1000)
    const changed = url !== before.url || extraNoProxy !== before.extraNoProxy || credentialsChanged
    const enabled = before.enabled && !!url
    this.update({ url, extraNoProxy, enabled, lastIp: changed ? null : before.lastIp, lastError: changed ? null : before.lastError }, changed && before.enabled)
    await this.apply()
  }

  /** Asks an IP echo service through the proxy (the toggle does not matter) and remembers the answer. */
  async check(): Promise<{ ip: string } | { error: string }> {
    const stored = this.deps.load()
    const proxy = this.parsed(stored)
    const auth = await this.deps.credentials()
    if (!proxy) return this.fail(stored, "NO_URL", auth)
    const dispatcher = createProxyOnlyDispatcherSafe(proxy, auth, this.deps)
    let lastMessage = ""
    try {
      for (const url of IP_ECHO_URLS) {
        try {
          const text = await (this.deps.fetchIpText ?? defaultFetchIpText)(url, dispatcher)
          const ip = parseIpAnswer(text)
          if (ip) {
            this.update({ lastIp: { ip, at: this.now(), viaProxy: true }, lastError: null }, false)
            return { ip }
          }
          lastMessage = "The IP service sent an unexpected answer"
        } catch (error) {
          lastMessage = describeFailure(error)
        }
      }
    } finally {
      void dispatcher?.close().catch(() => undefined)
    }
    return this.fail(stored, lastMessage || "Check failed", auth)
  }

  private fail(stored: StoredEgressProxy, message: string, auth: ProxyCredentials): { error: string } {
    const clean = redactProxySecrets(message, auth.username, auth.password).slice(0, 300)
    this.update({ lastError: { message: clean, at: this.now() } }, false)
    return { error: clean }
  }

  /** A failure that happened while the proxy was in use (reported by callers that see one). */
  noteError(message: string): void {
    this.update({ lastError: { message: message.slice(0, 300), at: this.now() } }, false)
  }

  async status(): Promise<EgressProxyStatus> {
    const stored = this.deps.load()
    const proxy = this.parsed(stored)
    const auth = await this.deps.credentials()
    const active = stored.enabled && !!proxy
    const runsBeforeSwitch = stored.switchedAt === null ? [] : this.deps.listActiveRuns().filter((run) => run.startedAt < stored.switchedAt!)
    return {
      enabled: stored.enabled,
      active,
      url: stored.url,
      username: auth.username,
      hasPassword: !!auth.password,
      extraNoProxy: stored.extraNoProxy,
      kind: dispatcherKindFor(stored.enabled, proxy),
      switchedAt: stored.switchedAt,
      runsBeforeSwitch,
      lastIp: stored.lastIp,
      lastError: stored.lastError,
      encryptionAvailable: this.deps.encryptionAvailable(),
    }
  }
}

function createProxyOnlyDispatcherSafe(proxy: ParsedProxyUrl, auth: ProxyCredentials, deps: EgressManagerDeps): Dispatcher | null {
  // Tests inject fetchIpText and never need a real agent.
  return deps.fetchIpText ? null : createProxyOnlyDispatcher(proxy, auth)
}

/** undici reports every network failure as «fetch failed»; the useful part (ECONNREFUSED, a SOCKS reply …) is the cause. */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = (error as { cause?: unknown }).cause
  if (cause instanceof Error && cause.message && cause.message !== error.message) {
    const code = (cause as { code?: string }).code
    return `${error.message}: ${code && !cause.message.includes(code) ? `${code} ` : ""}${cause.message}`
  }
  return error.message
}

async function defaultFetchIpText(url: string, dispatcher: Dispatcher | null): Promise<string> {
  const { fetch } = await import("undici")
  const response = await fetch(url, { dispatcher: dispatcher ?? undefined, signal: AbortSignal.timeout(8_000), headers: { "user-agent": "gora-egress-check" } })
  if (!response.ok) throw new Error(`The IP service answered ${response.status}`)
  return (await response.text()).slice(0, 500)
}

export type EgressProxyErrorCode = "NO_URL" | "BAD_URL" | "BAD_PROTOCOL" | "NO_ENCRYPTION"
/** The message is the bare code: the UI translates it, nothing of the input is echoed. */
export class EgressProxyError extends Error {
  constructor(readonly code: EgressProxyErrorCode) {
    super(code)
    this.name = "EgressProxyError"
  }
}
