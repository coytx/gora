/**
 * «Прокси / VDS»: the pure part of routing Gora's outbound traffic through a proxy
 * (URL parsing, the list of hosts that never use it, the environment agents get).
 * No I/O here: the server side is `src/main/lib/egress-proxy`, the page is
 * Settings → Сервер → Прокси / VDS.
 */

/** 4 for a dotted IPv4, 6 for an IPv6 literal, 0 otherwise (no node:net: this file is also loaded by the renderer). */
function isIP(value: string): 0 | 4 | 6 {
  if (/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(value)) return 4
  if (value.includes(":") && /^[0-9a-f:.]+$/i.test(value)) return 6
  return 0
}

export type EgressProxyKind = "socks" | "http"

export interface ParsedProxyUrl {
  /** `socks5:`, `socks5h:` (the proxy resolves names), `http:` or `https:`. */
  protocol: "socks5:" | "socks5h:" | "http:" | "https:"
  kind: EgressProxyKind
  host: string
  port: number
  /** Credentials that were typed into the URL (decoded). Empty when none. */
  username: string
  password: string
}

export type ParseProxyResult =
  | { ok: true; proxy: ParsedProxyUrl }
  | { ok: false; reason: "empty" | "invalid" | "protocol" | "host" }

const PROTOCOLS = new Set(["socks5:", "socks5h:", "http:", "https:"])
const DEFAULT_PORTS: Record<ParsedProxyUrl["protocol"], number> = { "socks5:": 1080, "socks5h:": 1080, "http:": 80, "https:": 443 }

export function parseProxyUrl(raw: string): ParseProxyResult {
  const text = raw.trim()
  if (!text) return { ok: false, reason: "empty" }
  let url: URL
  try { url = new URL(text) } catch { return { ok: false, reason: "invalid" } }
  if (!PROTOCOLS.has(url.protocol)) return { ok: false, reason: "protocol" }
  const host = url.hostname.replace(/^\[|\]$/g, "")
  if (!host) return { ok: false, reason: "host" }
  const protocol = url.protocol as ParsedProxyUrl["protocol"]
  const safeDecode = (value: string) => { try { return decodeURIComponent(value) } catch { return value } }
  return {
    ok: true,
    proxy: {
      protocol,
      kind: protocol.startsWith("socks") ? "socks" : "http",
      host,
      port: url.port ? Number(url.port) : DEFAULT_PORTS[protocol],
      username: safeDecode(url.username),
      password: safeDecode(url.password),
    },
  }
}

const hostForUrl = (host: string) => (host.includes(":") ? `[${host}]` : host)

/** `scheme://host:port` without credentials: what the settings page shows and the profile stores. */
export function publicProxyUrl(proxy: Pick<ParsedProxyUrl, "protocol" | "host" | "port">): string {
  return `${proxy.protocol}//${hostForUrl(proxy.host)}:${proxy.port}`
}

/** The URL with percent-encoded credentials, for the environment of child processes and the connector. */
export function proxyUrlWithAuth(proxy: Pick<ParsedProxyUrl, "protocol" | "host" | "port">, username: string, password: string): string {
  const auth = username || password ? `${encodeURIComponent(username)}${password ? `:${encodeURIComponent(password)}` : ""}@` : ""
  return `${proxy.protocol}//${auth}${hostForUrl(proxy.host)}:${proxy.port}`
}

/** Replaces the credentials of a text (an error message, a log line) with `***`. */
export function redactProxySecrets(text: string, username: string, password: string): string {
  let out = text
  for (const value of [password, username]) {
    if (!value) continue
    for (const variant of new Set([value, encodeURIComponent(value)])) out = out.split(variant).join("***")
  }
  return out.replace(/(\b(?:socks5h?|https?):\/\/)[^\s/@]+@/gi, "$1***@")
}

/**
 * Hosts that never go through the proxy: loopback, the docker bridges (172.16.0.0/12) and the
 * names of the services next to the server (speech, search, memory hub …).
 */
export const DEFAULT_NO_PROXY: readonly string[] = [
  "localhost", "127.0.0.1", "::1", ".localhost",
  "127.0.0.0/8", "172.16.0.0/12", "10.0.0.0/8", "192.168.0.0/16", "169.254.0.0/16",
  ".local", ".internal",
  "host.docker.internal",
  "gora-server", "gora-speech", "gora-searxng", "gora-omnivoice", "gora-phoneme", "gora-web-ip",
  "memory-hub", "memory-core", "memory-shim",
  "demo-memory-hub", "demo-memory-core", "demo-memory-shim",
]

export function splitNoProxy(list: string): string[] {
  return list.split(/[\s,;]+/).map((item) => item.trim().toLowerCase()).filter(Boolean)
}

/** NO_PROXY as handed to child processes: the defaults plus the owner's own exceptions. */
export function noProxyValue(extra = ""): string {
  return [...new Set([...DEFAULT_NO_PROXY, ...splitNoProxy(extra)])].join(",")
}

export const EGRESS_ENV_KEYS = [
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "no_proxy",
] as const

/** The proxy variables every process Gora starts gets while «Весь исходящий трафик через VDS» is on. */
export function buildProxyEnv(proxy: ParsedProxyUrl, auth: { username: string; password: string }, extraNoProxy = ""): Record<string, string> {
  const url = proxyUrlWithAuth(proxy, auth.username, auth.password)
  const noProxy = noProxyValue(extraNoProxy)
  return {
    HTTPS_PROXY: url, HTTP_PROXY: url, ALL_PROXY: url, NO_PROXY: noProxy,
    https_proxy: url, http_proxy: url, all_proxy: url, no_proxy: noProxy,
  }
}

function ipv4ToInt(host: string): number | null {
  if (isIP(host) !== 4) return null
  return host.split(".").reduce((acc, part) => acc * 256 + Number(part), 0)
}

function inCidr(host: string, cidr: string): boolean {
  const [range = "", bitsText = ""] = cidr.split("/")
  const ip = ipv4ToInt(host)
  const base = ipv4ToInt(range)
  const bits = Number(bitsText)
  if (ip === null || base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false
  if (bits === 0) return true
  const mask = bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0
  return ((ip & mask) >>> 0) === ((base & mask) >>> 0)
}

/** Whether the NO_PROXY-style `list` (exact hosts, `.suffix`, `*.suffix`, IPv4 CIDR, `*`, optional `:port`) names `host`. */
export function matchesNoProxy(host: string, port: number | null, list: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "")
  for (const raw of list) {
    let entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === "*") return true
    let entryPort: number | null = null
    const portMatch = /^(.*):(\d+)$/.exec(entry)
    if (portMatch && !entry.includes("]") && entry.split(":").length === 2) { entry = portMatch[1]!; entryPort = Number(portMatch[2]) }
    if (entryPort !== null && port !== null && entryPort !== port) continue
    entry = entry.replace(/^\[|\]$/g, "")
    if (entry.includes("/")) { if (inCidr(name, entry)) return true; continue }
    if (entry.startsWith("*.")) entry = entry.slice(1)
    if (entry.startsWith(".")) { if (name.endsWith(entry) || name === entry.slice(1)) return true; continue }
    if (name === entry) return true
  }
  return false
}

/**
 * The hosts that must stay direct whatever the owner listed: loopback, private and link-local
 * ranges, `.local`/`.internal`, and every name without a dot (a docker service name such as `gora-speech`).
 */
export function isInternalHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "")
  if (!name) return true
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || name.endsWith(".internal")) return true
  const family = isIP(name)
  if (family === 4) return ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "0.0.0.0/8"].some((cidr) => inCidr(name, cidr))
  if (family === 6) return name === "::1" || name === "::" || /^f[cd][0-9a-f]{2}:/.test(name) || /^fe[89ab][0-9a-f]:/.test(name)
  return !name.includes(".")
}

/** The one rule used by the dispatcher of the server's own requests. */
export function bypassesProxy(host: string, port: number | null, extraNoProxy = ""): boolean {
  return isInternalHost(host) || matchesNoProxy(host, port, [...DEFAULT_NO_PROXY, ...splitNoProxy(extraNoProxy)])
}

export type EgressDispatcherKind = "direct" | "http-proxy" | "socks"

/** Which dispatcher the server's own fetches use for the current settings. */
export function dispatcherKindFor(enabled: boolean, proxy: ParsedProxyUrl | null): EgressDispatcherKind {
  if (!enabled || !proxy) return "direct"
  return proxy.kind === "socks" ? "socks" : "http-proxy"
}

/** What the Settings page and the status bar read. Never carries the password. */
export interface EgressProxyStatus {
  enabled: boolean
  /** The proxy is applied right now (enabled and the URL is valid). */
  active: boolean
  url: string
  username: string
  hasPassword: boolean
  extraNoProxy: string
  kind: EgressDispatcherKind
  /** When the toggle or the URL last changed; null since the server started. */
  switchedAt: number | null
  /** Runs that started before `switchedAt` and still run on the previous route. */
  runsBeforeSwitch: Array<{ id: string; provider: string; startedAt: number }>
  lastIp: { ip: string; at: number; viaProxy: boolean } | null
  lastError: { message: string; at: number } | null
  encryptionAvailable: boolean
}
