/**
 * The GitHub source of the desktop updater: finds the signed update manifest of a release of github.com/coytx/gora.
 *
 * GitHub only carries bytes. What is trusted is the Ed25519 signature on `gora-update-<product>.json` (asset `.sig`),
 * checked against the key pinned in the app, and the signed `sha256`/`size` of the artifact. The download URL is built
 * from the signed version and artifact name; nothing from the unsigned GitHub API JSON except a tag name is used.
 *
 * Stable reads `releases/latest/download/...` (not an API call, no rate limit). Beta asks the API for the newest release
 * including prereleases (ETag cached, rate limits honoured) and falls back to the stable pointer.
 * Everything environment-specific (fetch, clock, endpoints) is injected so this is unit-tested without a network.
 */
import { compareVersions, isValidVersion, parseManifestBytes, MAX_MANIFEST_BYTES, type ReleaseChannel, type ReleaseManifest, type ReleaseProduct } from "../lib/updates/manifest"
import { verifyManifestSignature } from "../lib/updates/signing"
import { GithubFetchError, readCapped, type GithubFetch } from "./github-fetch"

export const GITHUB_REPO = "coytx/gora"
export const GITHUB_WEB_BASE = "https://github.com"
export const GITHUB_API_BASE = "https://api.github.com"
const API_LIST_MAX_BYTES = 1024 * 1024
const MAX_TAGS_TRIED = 3
const DEFAULT_BACKOFF_MS = 60 * 60_000
const MAX_BACKOFF_MS = 6 * 60 * 60_000
const REQUEST_TIMEOUT_MS = 15_000
const TAG_PATTERN = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

export type GithubErrorCode = "unreachable" | "bad-signature" | "invalid" | "rate-limited"

export class GithubSourceError extends Error {
  constructor(readonly code: GithubErrorCode, message: string, readonly retryAt?: number) {
    super(message)
    this.name = "GithubSourceError"
  }
}

/** What survives between checks (persisted in the updater state). */
export interface GithubCache {
  /** ETag of the last `releases` list answer. */
  listEtag: string | null
  /** The tags (newest first, at most MAX_TAGS_TRIED) picked from that list. */
  listTags: string[]
  /** Until when the API must not be asked (rate limit). */
  backoffUntil: number
}
export const emptyGithubCache = (): GithubCache => ({ listEtag: null, listTags: [], backoffUntil: 0 })

export interface GithubOffer {
  manifest: ReleaseManifest
  /** The exact signed manifest bytes (UTF-8) and its signature, for re-verification and display. */
  manifestText: string
  signature: string
  /** `https://github.com/coytx/gora/releases/download/v<version>/<artifact>`, built from the signed manifest. */
  artifactUrl: string
  /** `https://github.com/coytx/gora/releases/tag/v<version>`. */
  releaseUrl: string
  tag: string
}

export interface GithubSourceOptions {
  product: ReleaseProduct
  /** Channel the user follows: `beta` accepts stable and prerelease releases, `stable` only stable ones. */
  channel: ReleaseChannel
  keys: readonly string[]
  fetch: GithubFetch
  cache: GithubCache
  now: () => number
  log: (message: string) => void
  webBase?: string
  apiBase?: string
  repo?: string
}

/** `null`: the repository has no release with a manifest for this product (not an error). */
export async function fetchGithubOffer(o: GithubSourceOptions): Promise<GithubOffer | null> {
  const ctx = { ...o, web: o.webBase ?? GITHUB_WEB_BASE, api: o.apiBase ?? GITHUB_API_BASE, repo: o.repo ?? GITHUB_REPO }
  if (ctx.keys.length === 0) throw new GithubSourceError("invalid", "no GitHub release public key is pinned in this app")
  if (o.channel === "beta") {
    let tags: string[] = []
    try { tags = await listTags(ctx) } catch (error) {
      if (error instanceof GithubSourceError && error.code === "rate-limited") o.log(`github API is rate limited, using the stable pointer (${error.message})`)
      else throw error
    }
    for (const tag of tags) {
      let offer: GithubOffer | null
      try { offer = await fetchByTag(ctx, tag) } catch (error) {
        // One botched release (bad signature, broken manifest) must not freeze every beta client: try the next tag.
        // Network and rate-limit errors are not about the release and still end the check.
        if (error instanceof GithubSourceError && (error.code === "bad-signature" || error.code === "invalid")) { o.log(`skipping ${tag}: ${error.message}`); continue }
        throw error
      }
      if (offer) return acceptChannel(offer, o.channel)
    }
    // Nothing usable in the list (or the API is out of reach): the stable pointer still works without the API.
  }
  const latest = await fetchLatest(ctx)
  return latest ? acceptChannel(latest, o.channel) : null
}

type Ctx = GithubSourceOptions & { web: string; api: string; repo: string }

function acceptChannel(offer: GithubOffer, followed: ReleaseChannel): GithubOffer | null {
  if (followed === "beta") return offer
  // Stable follows stable releases only, judged by the signed manifest, not by a flag GitHub shows.
  return offer.manifest.channel === "stable" && !offer.manifest.version.includes("-") ? offer : null
}

const manifestUrl = (c: Ctx, tag: string, product: string, ext: "json" | "sig") => `${c.web}/${c.repo}/releases/download/${tag}/gora-update-${product}.${ext}`

async function get(c: Ctx, url: string, headers: Record<string, string> = {}): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    return await c.fetch(url, { headers, signal: controller.signal })
  } catch (error) {
    if (error instanceof GithubFetchError) throw new GithubSourceError("invalid", error.message)
    throw new GithubSourceError("unreachable", error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
  }
}

async function readText(response: Response, max: number): Promise<string> {
  try { return await readCapped(response, max) } catch (error) { throw new GithubSourceError("invalid", error instanceof Error ? error.message : String(error)) }
}

/** Stable pointer: the manifest of the latest release, then its signature from the SAME tag (the pointer may move in between). */
async function fetchLatest(c: Ctx): Promise<GithubOffer | null> {
  const first = await get(c, `${c.web}/${c.repo}/releases/latest/download/gora-update-${c.product}.json`)
  if (first.status === 404) { await first.body?.cancel().catch(() => {}); return null }
  if (!first.ok) { await first.body?.cancel().catch(() => {}); throw statusError(first) }
  const text = await readText(first, MAX_MANIFEST_BYTES)
  const version = peekVersion(text)
  const sig = await get(c, manifestUrl(c, `v${version}`, c.product, "sig"))
  if (sig.status === 404) { await sig.body?.cancel().catch(() => {}); throw new GithubSourceError("invalid", `release v${version} has a manifest but no signature`) }
  if (!sig.ok) { await sig.body?.cancel().catch(() => {}); throw statusError(sig) }
  return verified(c, text, await readText(sig, 1024))
}

/** A release by tag; null when it has no manifest for this product. */
async function fetchByTag(c: Ctx, tag: string): Promise<GithubOffer | null> {
  const res = await get(c, manifestUrl(c, tag, c.product, "json"))
  if (res.status === 404) { await res.body?.cancel().catch(() => {}); return null }
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw statusError(res) }
  const text = await readText(res, MAX_MANIFEST_BYTES)
  const sig = await get(c, manifestUrl(c, tag, c.product, "sig"))
  if (!sig.ok) { await sig.body?.cancel().catch(() => {}); if (sig.status === 404) return null; throw statusError(sig) }
  const offer = verified(c, text, await readText(sig, 1024))
  if (offer.tag !== tag) throw new GithubSourceError("invalid", `release ${tag} carries the manifest of ${offer.tag}`)
  return offer
}

function peekVersion(text: string): string {
  try {
    const v = (JSON.parse(text) as { version?: unknown }).version
    if (isValidVersion(v)) return v
  } catch { /* falls through */ }
  throw new GithubSourceError("invalid", "the manifest has no valid version")
}

function verified(c: Ctx, text: string, signature: string): GithubOffer {
  if (!verifyManifestSignature(Buffer.from(text, "utf8"), signature, c.keys)) throw new GithubSourceError("bad-signature", "manifest signature does not verify against the pinned GitHub release key")
  const parsed = parseManifestBytes(Buffer.from(text, "utf8"))
  if (!parsed.ok) throw new GithubSourceError("invalid", parsed.errors.join("; "))
  const manifest = parsed.manifest
  if (manifest.product !== c.product) throw new GithubSourceError("invalid", `manifest is for ${manifest.product}, not ${c.product}`)
  const tag = `v${manifest.version}`
  return {
    manifest, manifestText: text, signature: signature.trim(), tag,
    artifactUrl: `${c.web}/${c.repo}/releases/download/${tag}/${manifest.artifact}`,
    releaseUrl: `${c.web}/${c.repo}/releases/tag/${tag}`,
  }
}

function statusError(response: Response): GithubSourceError {
  if (isRateLimited(response)) return new GithubSourceError("rate-limited", `GitHub answered ${response.status} (rate limit)`)
  return new GithubSourceError("unreachable", `GitHub answered ${response.status}`)
}

function isRateLimited(response: Response): boolean {
  if (response.status === 429) return true
  return response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"))
}

/** Beta: the newest tags from the API (ETag cached). Throws `rate-limited` (and records the backoff) when GitHub says so. */
async function listTags(c: Ctx): Promise<string[]> {
  const cache = c.cache
  if (c.now() < cache.backoffUntil) throw new GithubSourceError("rate-limited", `backing off until ${new Date(cache.backoffUntil).toISOString()}`, cache.backoffUntil)
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }
  if (cache.listEtag && cache.listTags.length > 0) headers["If-None-Match"] = cache.listEtag
  const response = await get(c, `${c.api}/repos/${c.repo}/releases?per_page=10`, headers)
  if (response.status === 304) { await response.body?.cancel().catch(() => {}); return cache.listTags }
  if (isRateLimited(response)) {
    await response.body?.cancel().catch(() => {})
    const reset = Number(response.headers.get("x-ratelimit-reset"))
    const retryAfter = Number(response.headers.get("retry-after"))
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 - c.now() : DEFAULT_BACKOFF_MS
    cache.backoffUntil = c.now() + Math.min(Math.max(wait, 60_000), MAX_BACKOFF_MS)
    throw new GithubSourceError("rate-limited", `GitHub answered ${response.status} (rate limit)`, cache.backoffUntil)
  }
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new GithubSourceError("unreachable", `GitHub answered ${response.status}`) }
  let list: unknown
  try { list = JSON.parse(await readText(response, API_LIST_MAX_BYTES)) } catch (error) { if (error instanceof GithubSourceError) throw error; throw new GithubSourceError("invalid", "the release list is not JSON") }
  if (!Array.isArray(list)) throw new GithubSourceError("invalid", "the release list is not an array")
  const tags: Array<{ tag: string; version: string }> = []
  for (const item of list as Array<{ tag_name?: unknown; draft?: unknown }>) {
    if (!item || typeof item !== "object" || item.draft === true || typeof item.tag_name !== "string") continue
    const m = TAG_PATTERN.exec(item.tag_name)
    if (m && isValidVersion(m[1])) tags.push({ tag: item.tag_name, version: m[1]! })
  }
  tags.sort((a, b) => compareVersions(b.version, a.version))
  const picked = tags.slice(0, MAX_TAGS_TRIED).map((t) => t.tag)
  cache.listEtag = response.headers.get("etag")
  cache.listTags = picked
  cache.backoffUntil = 0
  return picked
}
