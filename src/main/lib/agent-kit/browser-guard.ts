/**
 * The browser tools (Gora's built-in MCP servers `interix` and `scrapling`) open any address the model gives them, so
 * a model could point them at the server's own admin ports, the cloud metadata address or another machine of the LAN.
 * WebFetch refuses those (web-tools.ts); here the browser tools refuse them the same way: every URL in a call's
 * arguments is checked by name and by the addresses its name resolves to, before the call goes to the server.
 *
 * What this cannot see: a page that redirects or loads a script that talks to a private address after the first load,
 * and a name that resolves differently a moment later (rebinding). It stops what the model asks for directly.
 * The owner who wants the browser tool on a local dev server sets `GORA_API_AGENT_BROWSER_PRIVATE=allow`.
 */
import dns from "node:dns"
import net from "node:net"
import { isPrivateAddress, webFetchUrlProblem } from "./web-tools"

/** Built-in MCP servers whose tools open pages. */
export const BROWSER_SERVERS = ["interix", "scrapling"] as const

const REFUSED_SCHEMES = new Set(["file:", "ftp:", "gopher:", "chrome:", "about:", "view-source:", "ws:", "wss:"])

export function browserPrivateAllowed(): boolean {
  return process.env.GORA_API_AGENT_BROWSER_PRIVATE?.trim().toLowerCase() === "allow"
}

/** Every string in `value` that is a URL or an address a page could be opened at (a `url`, `href` or `address` field, or any `scheme://…` / `//host` text). */
export function urlsIn(value: unknown, depth = 0): string[] {
  if (depth > 6 || value === null || value === undefined) return []
  if (typeof value === "string") return /^\s*(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|(?:file|about|chrome|view-source|data|javascript):)/i.test(value) ? [value.trim()] : []
  if (Array.isArray(value)) return value.flatMap((item) => urlsIn(item, depth + 1))
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
      if (typeof item === "string" && /^(?:url|href|uri|address|target|link|page|start_url|origin)$/i.test(key) && !/^\s*(?:back|forward|reload|refresh)\s*$/i.test(item) && item.trim()) return [item.trim()]
      return urlsIn(item, depth + 1)
    })
  }
  return []
}

/** Why a browser tool may not open `raw`, or null. */
export async function browserUrlProblem(raw: string, resolve: typeof dns.promises.lookup = dns.promises.lookup): Promise<string | null> {
  let candidate = raw
  if (candidate.startsWith("//")) candidate = `https:${candidate}`
  // A bare host such as `example.com/page` is a page too.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) candidate = `https://${candidate}`
  let url: URL
  try { url = new URL(candidate) } catch { return "Not a valid URL." }
  if (REFUSED_SCHEMES.has(url.protocol)) return `The browser tool does not open ${url.protocol} addresses.`
  if (url.protocol === "data:" || url.protocol === "javascript:" || url.protocol === "blob:") return null
  const problem = webFetchUrlProblem(url.toString())
  if (problem) return problem.replace("WebFetch does not open", "the browser tool does not open")
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (net.isIP(host)) return null
  try {
    const list = await resolve(host, { all: true })
    if (list.some((entry) => isPrivateAddress(entry.address))) return "This address points inside a private network, which the browser tool does not open."
  } catch { /* an unresolvable name: the browser reports it itself */ }
  return null
}

/** Wrap the browser MCP tools in `tools` (names `mcp__interix__…`, `mcp__scrapling__…`) so a private address is refused. Returns how many were wrapped. */
export function guardBrowserTools(tools: Record<string, any>, resolve?: typeof dns.promises.lookup): number {
  if (browserPrivateAllowed()) return 0
  let wrapped = 0
  for (const [name, tool] of Object.entries(tools)) {
    const server = /^mcp__([^_]+(?:_[^_]+)*?)__/.exec(name)?.[1]
    if (!server || !(BROWSER_SERVERS as readonly string[]).includes(server) || typeof tool?.execute !== "function") continue
    const execute = tool.execute
    tool.execute = async (args: unknown, options: unknown) => {
      for (const url of urlsIn(args)) {
        const problem = await browserUrlProblem(url, resolve)
        if (problem) throw new Error(`${problem} (${url.slice(0, 120)})`)
      }
      return execute(args, options)
    }
    wrapped++
  }
  return wrapped
}
