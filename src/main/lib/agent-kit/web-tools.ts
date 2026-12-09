/**
 * WebFetch and WebSearch for an API agent, shaped like Claude Code's so the chat draws the same rows.
 *
 * WebFetch reads one page: http(s) only, never a private network (loopback, LAN, link-local, the cloud metadata
 * address, docker bridges: checked on the name AND on every address the name resolves to, at connect time, so a
 * DNS answer cannot send the request inward), redirects followed by hand with the same check on each hop, at most
 * 2 MB read and 20 s spent. WebSearch asks the owner's own SearXNG (deploy/searxng; the Gora server reaches it on
 * its docker network only): offered only when GORA_SEARXNG_URL (or the stored setting `searxng_url`) is set.
 */
import dns from "node:dns"
import http from "node:http"
import https from "node:https"
import net from "node:net"
import zlib from "node:zlib"
import { tool } from "ai"
import { z } from "zod"
import { isPrivateNetworkUrl } from "../../../shared/private-network"
import { kv } from "../db/kv"

export const SEARXNG_URL_KEY = "searxng_url"
export const WEB_FETCH_MAX_BYTES = 2_000_000
export const WEB_FETCH_TIMEOUT_MS = 20_000
export const WEB_FETCH_MAX_REDIRECTS = 5
/** What one WebFetch hands the model: more than this is cut with a note. */
export const WEB_FETCH_MAX_CHARS = 40_000
const SEARCH_TIMEOUT_MS = 15_000
const SEARCH_RESULTS = 10
/** A search is cheap but not free for a shared engine: this many per minute for the whole server. */
const SEARCHES_PER_MINUTE = 30

/** The SearXNG address the owner configured, or null (WebSearch is then not offered). */
export function searxngUrl(): string | null {
  const raw = process.env.GORA_SEARXNG_URL?.trim() || (() => { try { return String(kv.get(SEARXNG_URL_KEY) ?? "").trim() } catch { return "" } })()
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString().replace(/\/+$/, "") : null
  } catch { return null }
}

/** An address (not a name) in a range a public page can never legitimately live in. */
export function isPrivateAddress(address: string): boolean {
  let ip = address.trim().toLowerCase().replace(/^\[|\]$/g, "")
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
  if (mapped) ip = mapped[1]!
  // The URL parser writes an IPv4-mapped address in hex (::ffff:7f00:1).
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip)
  if (hex) { const hi = parseInt(hex[1]!, 16); const lo = parseInt(hex[2]!, 16); ip = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}` }
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number) as [number, number]
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
  }
  if (net.isIPv6(ip)) return ip === "::" || ip === "::1" || /^(fc|fd|fe[89ab])/.test(ip) || ip.startsWith("ff") || ip.startsWith("64:ff9b") || ip.startsWith("2001:db8")
  return false
}

/** Why this URL may not be fetched, or null. Checks the form and the name; the addresses are checked at connect time. */
export function webFetchUrlProblem(raw: string): string | null {
  let url: URL
  try { url = new URL(raw) } catch { return "Not a valid URL." }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Only http and https pages can be fetched."
  if (url.username || url.password) return "A URL with a login or password is refused."
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (!host.includes(".") && !net.isIP(host)) return "This address points inside a private network (a name without a domain)."
  if (isPrivateNetworkUrl(url.toString()) || isPrivateAddress(host) || host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home.arpa") || host === "metadata.google.internal") {
    return "This address points inside a private network, which WebFetch does not open."
  }
  return null
}

/** `dns.lookup` that refuses to resolve into a private address. */
export function guardedLookup(hostname: string, options: any, callback: (error: Error | null, address?: any, family?: number) => void): void {
  dns.lookup(hostname, { ...(typeof options === "object" ? options : {}), all: true }, (error, addresses) => {
    if (error) return callback(error)
    const list = Array.isArray(addresses) ? addresses : []
    if (!list.length) return callback(new Error(`No address for ${hostname}`))
    if (list.some((entry) => isPrivateAddress(entry.address))) return callback(new Error("This address points inside a private network, which WebFetch does not open."))
    if (options && typeof options === "object" && options.all) return callback(null, list)
    callback(null, list[0]!.address, list[0]!.family)
  })
}

export interface RawResponse { status: number; headers: Record<string, string>; body: Buffer; truncated: boolean }
export type RequestFn = (url: URL, options: { signal: AbortSignal; maxBytes: number }) => Promise<RawResponse>

/** One GET with the connect-time address check; the body is read up to `maxBytes`. */
export const guardedRequest: RequestFn = (url, { signal, maxBytes }) => new Promise((resolve, reject) => {
  const lib = url.protocol === "https:" ? https : http
  const req = lib.request(url, {
    method: "GET", lookup: guardedLookup as never, signal,
    headers: { "user-agent": "Mozilla/5.0 (compatible; GoraAgent/1.0)", accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain,application/json;q=0.8,*/*;q=0.5", "accept-encoding": "gzip, deflate, br" },
  }, (res) => {
    const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase()
    const stream: NodeJS.ReadableStream = encoding === "gzip" ? res.pipe(zlib.createGunzip()) : encoding === "deflate" ? res.pipe(zlib.createInflate()) : encoding === "br" ? res.pipe(zlib.createBrotliDecompress()) : res
    const chunks: Buffer[] = []
    let size = 0
    let truncated = false
    const finish = () => resolve({ status: res.statusCode ?? 0, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v ?? "")])), body: Buffer.concat(chunks), truncated })
    stream.on("data", (chunk: Buffer) => {
      if (truncated) return
      size += chunk.length
      chunks.push(size > maxBytes ? chunk.subarray(0, chunk.length - (size - maxBytes)) : chunk)
      if (size >= maxBytes) { truncated = true; res.destroy(); finish() }
    })
    stream.on("end", () => { if (!truncated) finish() })
    stream.on("error", (error) => { if (!truncated) reject(error) })
    res.on("error", (error) => { if (!truncated) reject(error) })
  })
  req.on("error", reject)
  req.end()
})

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": " " }

/** More HTML than this is not read for its text: a hostile page cannot make the conversion slow. */
const HTML_TEXT_MAX_CHARS = 400_000
const RAW_TEXT_TAGS = new Set(["script", "style", "noscript", "svg", "template", "head"])
const BLOCK_END_TAGS = new Set(["p", "div", "section", "article", "tr", "table", "ul", "ol", "pre", "blockquote", "header", "footer", "main"])
const MAX_TAG_CHARS = 4_000

/**
 * A page as readable text: scripts and styles dropped, headings and links kept in a Markdown-ish form. One pass with
 * `indexOf` (no backtracking pattern runs over the page), so the time is linear in the size whatever the page holds.
 */
export function htmlToText(html: string): string {
  const source = html.length > HTML_TEXT_MAX_CHARS ? html.slice(0, HTML_TEXT_MAX_CHARS) : html
  const lower = source.toLowerCase()
  let out = ""
  let link: { href: string; from: number } | null = null
  let i = 0
  let noMoreClose = false
  while (i < source.length) {
    const lt = source.indexOf("<", i)
    if (lt < 0) { out += source.slice(i); break }
    out += source.slice(i, lt)
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4)
      if (end < 0) break
      i = end + 3
      continue
    }
    const next = source.charCodeAt(lt + 1)
    const isLetter = (next >= 65 && next <= 90) || (next >= 97 && next <= 122)
    if (!isLetter && next !== 47 && next !== 33 && next !== 63) { out += "<"; i = lt + 1; continue }
    if (noMoreClose) { break }
    const gt = source.indexOf(">", lt + 1)
    if (gt < 0) { noMoreClose = true; break }
    const tag = source.slice(lt + 1, Math.min(gt, lt + 1 + MAX_TAG_CHARS))
    const closing = tag.startsWith("/")
    const name = /^\/?([a-zA-Z][a-zA-Z0-9]*)/.exec(tag)?.[1]?.toLowerCase() ?? ""
    i = gt + 1
    if (!name) continue
    if (!closing && RAW_TEXT_TAGS.has(name)) {
      const end = lower.indexOf(`</${name}`, i)
      if (end < 0) break
      const endGt = source.indexOf(">", end)
      i = endGt < 0 ? source.length : endGt + 1
      continue
    }
    if (name === "a") {
      if (closing) {
        if (link) {
          const label = out.slice(link.from).trim()
          out = out.slice(0, link.from) + (label && !link.href.startsWith("#") && !/^javascript:/i.test(link.href) ? `[${label}](${link.href})` : label)
          link = null
        }
      } else {
        const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)
        link = href ? { href: (href[1] ?? href[2] ?? "").trim(), from: out.length } : null
      }
    } else if (/^h[1-6]$/.test(name)) out += closing ? "\n\n" : `\n\n${"#".repeat(Number(name[1]))} `
    else if (name === "li" && !closing) out += "\n- "
    else if ((name === "br" || name === "hr") && !closing) out += "\n"
    else if (closing && BLOCK_END_TAGS.has(name)) out += "\n\n"
    else if (closing && (name === "td" || name === "th")) out += " | "
  }
  const text = out.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => ENTITIES[m] ?? m).replace(/&#(\d{1,7});/g, (_m, n: string) => { try { return String.fromCodePoint(Number(n)) } catch { return "" } })
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim()
}

export interface WebFetchResult { url: string; finalUrl: string; status: number; contentType: string; content: string; truncated: boolean; prompt?: string }

export async function webFetch(input: { url: string; prompt?: string }, deps: { request?: RequestFn; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<WebFetchResult> {
  const request = deps.request ?? guardedRequest
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? WEB_FETCH_TIMEOUT_MS)
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout
  let current = new URL(input.url)
  for (let hop = 0; hop <= WEB_FETCH_MAX_REDIRECTS; hop++) {
    const problem = webFetchUrlProblem(current.toString())
    if (problem) throw new Error(problem)
    let response: RawResponse
    try { response = await request(current, { signal, maxBytes: WEB_FETCH_MAX_BYTES }) }
    catch (error) {
      if (timeout.aborted) throw new Error(`The page did not answer within ${Math.round((deps.timeoutMs ?? WEB_FETCH_TIMEOUT_MS) / 1000)} s.`)
      throw error instanceof Error ? error : new Error(String(error))
    }
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
      try { current = new URL(response.headers.location, current) } catch { throw new Error("The page redirects to an invalid address.") }
      continue
    }
    if (response.status >= 400) throw new Error(`The page answered HTTP ${response.status}.`)
    const contentType = (response.headers["content-type"] ?? "").toLowerCase()
    if (contentType && !/^(text\/|application\/(json|xml|xhtml|rss|atom|javascript|x-www-form)|[^;]*\+(json|xml))/.test(contentType)) {
      throw new Error(`This is not a text page (${contentType.split(";")[0]}); download it with Bash if you need the file.`)
    }
    const raw = response.body.toString("utf8")
    const isHtml = /html/.test(contentType) || /^\s*<(!doctype|html)/i.test(raw)
    let content = isHtml ? htmlToText(raw) : raw.trim()
    let truncated = response.truncated
    if (content.length > WEB_FETCH_MAX_CHARS) { content = `${content.slice(0, WEB_FETCH_MAX_CHARS)}\n[… cut: the page is longer]`; truncated = true }
    return { url: input.url, finalUrl: current.toString(), status: response.status, contentType: contentType.split(";")[0] ?? "", content, truncated, ...(input.prompt ? { prompt: input.prompt } : {}) }
  }
  throw new Error(`Too many redirects (more than ${WEB_FETCH_MAX_REDIRECTS}).`)
}

export interface SearchHit { title: string; url: string; content: string }
const recentSearches: number[] = []

/** One agent's share of the server-wide minute: no single chat can use it all. */
const SEARCHES_PER_MINUTE_EACH = 10

export async function webSearch(input: { query: string; allowed_domains?: string[]; blocked_domains?: string[] }, deps: { baseUrl: string; fetcher?: typeof fetch; signal?: AbortSignal; now?: () => number; /** This agent's own recent searches (a list the caller keeps). */ mine?: number[] }): Promise<{ query: string; results: SearchHit[] }> {
  const now = (deps.now ?? Date.now)()
  while (recentSearches.length && recentSearches[0]! < now - 60_000) recentSearches.shift()
  if (deps.mine) while (deps.mine.length && deps.mine[0]! < now - 60_000) deps.mine.shift()
  if (recentSearches.length >= SEARCHES_PER_MINUTE || (deps.mine && deps.mine.length >= SEARCHES_PER_MINUTE_EACH)) throw new Error("Too many searches in the last minute: wait a little, or use what you already found.")
  recentSearches.push(now)
  deps.mine?.push(now)
  // A search that did not reach the engine does not use up the minute.
  const refund = () => { const at = recentSearches.lastIndexOf(now); if (at >= 0) recentSearches.splice(at, 1); const mine = deps.mine?.lastIndexOf(now) ?? -1; if (mine >= 0) deps.mine!.splice(mine, 1) }
  try { return await runSearch(input, deps) } catch (error) { refund(); throw error }
}

async function runSearch(input: { query: string; allowed_domains?: string[]; blocked_domains?: string[] }, deps: { baseUrl: string; fetcher?: typeof fetch; signal?: AbortSignal }): Promise<{ query: string; results: SearchHit[] }> {
  const url = new URL(`${deps.baseUrl}/search`)
  url.searchParams.set("q", input.query)
  url.searchParams.set("format", "json")
  url.searchParams.set("safesearch", "1")
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS)
  const response = await (deps.fetcher ?? fetch)(url, { redirect: "error", headers: { accept: "application/json" }, signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout })
  if (response.status === 403) throw new Error("The search service refused the request (JSON output is not enabled in its settings).")
  if (response.status === 429) throw new Error("The search service is rate-limiting: try again in a minute.")
  if (!response.ok) throw new Error(`The search service answered HTTP ${response.status}.`)
  const data = await response.json().catch(() => null) as { results?: Array<{ title?: unknown; url?: unknown; content?: unknown }> } | null
  const host = (value: string) => { try { return new URL(value).hostname.replace(/^www\./, "") } catch { return "" } }
  const matches = (value: string, list: string[]) => list.some((domain) => { const d = domain.toLowerCase().replace(/^www\./, ""); const h = host(value); return h === d || h.endsWith(`.${d}`) })
  const results = (data?.results ?? [])
    .filter((item) => typeof item.url === "string" && (() => { try { const u = new URL(item.url as string); return /^https?:$/.test(u.protocol) && u.hostname.includes(".") && !/^https?:\/\/\//.test(String(item.url)) } catch { return false } })())
    .map((item) => ({ title: String(item.title ?? "").slice(0, 200), url: String(item.url), content: String(item.content ?? "").slice(0, 400) }))
    .filter((item) => (!input.allowed_domains?.length || matches(item.url, input.allowed_domains)) && !(input.blocked_domains?.length && matches(item.url, input.blocked_domains)))
    .slice(0, SEARCH_RESULTS)
  return { query: input.query, results }
}

/** The AI SDK tools: WebFetch always, WebSearch only with a configured SearXNG. */
export function createWebTools(options: { searchUrl?: string | null; fetcher?: typeof fetch; request?: RequestFn } = {}): Record<string, any> {
  const tools: Record<string, any> = {}
  tools.WebFetch = tool({
    description: "Fetch one web page (http or https) and return its text. Pages on private networks (localhost, a LAN, a server's own addresses) are refused. Use it to read documentation or an article you have a URL for; at most 2 MB are read. `prompt` says what you are looking for (kept with the result).",
    inputSchema: z.object({ url: z.string().min(1).describe("The full URL."), prompt: z.string().optional().describe("What to look for on the page.") }),
    execute: async (args, callOptions) => webFetch(args, { request: options.request, signal: (callOptions as { abortSignal?: AbortSignal } | undefined)?.abortSignal }),
  })
  const searchUrl = options.searchUrl === undefined ? searxngUrl() : options.searchUrl
  const mine: number[] = []
  if (searchUrl) {
    tools.WebSearch = tool({
      description: "Search the web (the owner's own SearXNG) and return up to 10 results with title, url and a snippet. Then WebFetch the page you need. allowed_domains / blocked_domains narrow the results.",
      inputSchema: z.object({ query: z.string().min(2).max(400), allowed_domains: z.array(z.string()).max(20).optional(), blocked_domains: z.array(z.string()).max(20).optional() }),
      execute: async (args, callOptions) => webSearch(args, { baseUrl: searchUrl, mine, fetcher: options.fetcher, signal: (callOptions as { abortSignal?: AbortSignal } | undefined)?.abortSignal }),
    })
  }
  return tools
}
