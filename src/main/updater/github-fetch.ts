/**
 * HTTP for the GitHub update source. `githubResourceFetch` takes an absolute URL where the server flow takes a path, so it
 * fits `ResourceFetch` (the downloader's seam). It follows redirects by hand: GitHub answers asset URLs with a 302 to an
 * object-storage host, and every hop must be https on a GitHub host, at most 5 hops, never with credentials. The `Range`
 * header is sent again on each hop, so a resumed download works across the redirect.
 */
import type { ResourceFetch } from "./download"

export const GITHUB_MAX_REDIRECTS = 5
export const GITHUB_USER_AGENT = "Gora-Updater"

/** github.com and the hosts GitHub serves release assets from. */
export function isGithubHost(host: string): boolean {
  const h = host.toLowerCase()
  return h === "github.com" || h === "api.github.com" || h === "githubusercontent.com" || h.endsWith(".githubusercontent.com")
}

export class GithubFetchError extends Error {
  constructor(readonly code: "redirect" | "network", message: string) {
    super(message)
    this.name = "GithubFetchError"
  }
}

export interface GithubFetchOptions {
  fetchImpl?: typeof fetch
  /** Which hosts a request or redirect may go to. Default: GitHub's. Tests point it at loopback. */
  allowHost?: (host: string) => boolean
  /** Tests only: allow `http:`. */
  allowInsecure?: boolean
  maxRedirects?: number
}

export type GithubFetch = ResourceFetch

export function createGithubFetch(options: GithubFetchOptions = {}): GithubFetch {
  const doFetch = options.fetchImpl ?? fetch
  const allowHost = options.allowHost ?? isGithubHost
  const maxRedirects = options.maxRedirects ?? GITHUB_MAX_REDIRECTS
  return async (url, init = {}) => {
    let current = url
    for (let hop = 0; hop <= maxRedirects; hop++) {
      let target: URL
      try { target = new URL(current) } catch { throw new GithubFetchError("redirect", "not a URL") }
      if (target.protocol !== "https:" && !(options.allowInsecure && target.protocol === "http:")) throw new GithubFetchError("redirect", `refusing a non-https URL (${target.protocol})`)
      if (!allowHost(target.hostname)) throw new GithubFetchError("redirect", `refusing a host outside GitHub (${target.hostname})`)
      // Only these headers go out, on every hop: no cookie, no Authorization, nothing the caller did not ask for.
      const headers: Record<string, string> = { "User-Agent": GITHUB_USER_AGENT, ...(init.headers ?? {}) }
      for (const name of Object.keys(headers)) if (/^(authorization|cookie)$/i.test(name)) delete headers[name]
      const response = await doFetch(current, { method: init.method ?? "GET", headers, redirect: "manual", signal: init.signal, credentials: "omit" })
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        const location = response.headers.get("location")
        await response.body?.cancel().catch(() => {})
        if (!location) throw new GithubFetchError("redirect", `redirect ${response.status} without a Location`)
        try { current = new URL(location, target).toString() } catch { throw new GithubFetchError("redirect", "bad redirect Location") }
        continue
      }
      return response
    }
    throw new GithubFetchError("redirect", `more than ${maxRedirects} redirects`)
  }
}

/** Reads at most `max` bytes of a response body as text; throws when the body is larger. */
export async function readCapped(response: Response, max: number, timeoutMs = 20_000): Promise<string> {
  const length = Number(response.headers.get("content-length") ?? "0")
  if (length > max) throw new Error(`response is larger than ${max} bytes`)
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  // A body that stalls after the headers must not hang the caller: idle timeout per read.
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stalled = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error("the response body stalled")); void reader.cancel().catch(() => {}) }, timeoutMs) })
    const { done, value } = await Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer))
    if (done) break
    total += value.byteLength
    if (total > max) { await reader.cancel().catch(() => {}); throw new Error(`response is larger than ${max} bytes`) }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}
