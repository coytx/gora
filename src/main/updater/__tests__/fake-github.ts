/**
 * A fake GitHub on loopback for the GitHub update source: a «github.com» server (the `releases/latest/download` and
 * `releases/download/<tag>` redirects, and an API list) and a separate asset host the redirects point to, like
 * objects.githubusercontent.com. The asset host honours Range and can cut a download off.
 */
import { readFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { createHash } from "node:crypto"
import { serializeManifest, type ReleaseManifest, type ReleaseProduct } from "../../lib/updates/manifest"
import { signManifest } from "../../lib/updates/signing"
import { createGithubFetch } from "../github-fetch"

export interface FakeRelease {
  tag: string
  draft?: boolean
  files: Record<string, Buffer>
}

export interface FakeGithub {
  web: string
  api: string
  assetHost: string
  releases: FakeRelease[]
  /** The tag `releases/latest` points to; null: 404. */
  latest: string | null
  /** API answers 403 with a rate-limit header set when true. */
  rateLimit: { on: boolean; resetEpochSeconds?: number }
  /** The next asset download is cut off after this many bytes (once), then the connection is destroyed. */
  cutAfter: number | null
  /** Redirects of asset requests go to this origin instead of the asset host (a foreign host). */
  redirectAssetsTo: string | null
  requests: string[]
  apiHits: number
  close: () => Promise<void>
}

const listen = (server: Server): Promise<string> => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)))
const closeServer = (server: Server): Promise<void> => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) })

export async function startFakeGithub(): Promise<FakeGithub> {
  const state = { releases: [] as FakeRelease[], latest: null as string | null, rateLimit: { on: false } as FakeGithub["rateLimit"], cutAfter: null as number | null, redirectAssetsTo: null as string | null, requests: [] as string[], apiHits: 0 }
  let assetHost = ""
  const find = (tag: string, file: string) => state.releases.find((r) => r.tag === tag && !r.draft)?.files[file]

  const assets = createServer((req, res) => {
    state.requests.push(`ASSET ${req.method} ${req.url} ${req.headers.range ?? ""}`.trim())
    const [, , tag, ...rest] = (req.url ?? "").split("/")
    const bytes = find(decodeURIComponent(tag ?? ""), decodeURIComponent(rest.join("/")))
    if (!bytes) { res.statusCode = 404; res.end(); return }
    let start = 0
    let status = 200
    const m = /^bytes=(\d+)-/.exec(req.headers.range ?? "")
    if (m) { start = Number(m[1]); status = 206; if (start >= bytes.length) { res.statusCode = 416; res.end(); return } }
    const body = bytes.subarray(start)
    res.statusCode = status
    res.setHeader("content-length", String(body.length))
    if (status === 206) res.setHeader("content-range", `bytes ${start}-${bytes.length - 1}/${bytes.length}`)
    if (state.cutAfter !== null && body.length > state.cutAfter) {
      const cut = state.cutAfter
      state.cutAfter = null
      res.write(body.subarray(0, cut), () => setTimeout(() => res.destroy(), 20))
      return
    }
    res.end(body)
  })

  const web = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x")
    state.requests.push(`WEB ${req.method} ${url.pathname}${url.search}`)
    const origin = state.redirectAssetsTo ?? assetHost
    const redirect = (tag: string, file: string) => { res.statusCode = 302; res.setHeader("location", `${origin}/dl/${tag}/${file}`); res.end() }
    let m = /^\/coytx\/gora\/releases\/latest\/download\/(.+)$/.exec(url.pathname)
    if (m) {
      if (!state.latest || !find(state.latest, m[1]!)) { res.statusCode = 404; res.end(); return }
      redirect(state.latest, m[1]!)
      return
    }
    m = /^\/coytx\/gora\/releases\/download\/([^/]+)\/(.+)$/.exec(url.pathname)
    if (m) {
      if (!find(m[1]!, m[2]!)) { res.statusCode = 404; res.end(); return }
      redirect(m[1]!, m[2]!)
      return
    }
    if (url.pathname === "/api/repos/coytx/gora/releases") {
      state.apiHits++
      if (state.rateLimit.on) {
        res.statusCode = 403
        res.setHeader("x-ratelimit-remaining", "0")
        if (state.rateLimit.resetEpochSeconds) res.setHeader("x-ratelimit-reset", String(state.rateLimit.resetEpochSeconds))
        res.end(JSON.stringify({ message: "API rate limit exceeded" }))
        return
      }
      const list = state.releases.map((r) => ({ tag_name: r.tag, draft: r.draft === true, prerelease: r.tag.includes("-"), body: "UNSIGNED BODY, never used" }))
      const body = JSON.stringify(list)
      const etag = `"${createHash("sha1").update(body).digest("hex")}"`
      if (req.headers["if-none-match"] === etag) { res.statusCode = 304; res.end(); return }
      res.setHeader("etag", etag)
      res.setHeader("content-type", "application/json")
      res.end(body)
      return
    }
    res.statusCode = 404
    res.end()
  })
  assetHost = await listen(assets)
  const webUrl = await listen(web)
  const fake: FakeGithub = {
    web: webUrl, api: `${webUrl}/api`, assetHost,
    get releases() { return state.releases }, set releases(v) { state.releases = v },
    get latest() { return state.latest }, set latest(v) { state.latest = v },
    get rateLimit() { return state.rateLimit }, set rateLimit(v) { state.rateLimit = v },
    get cutAfter() { return state.cutAfter }, set cutAfter(v) { state.cutAfter = v },
    get redirectAssetsTo() { return state.redirectAssetsTo }, set redirectAssetsTo(v) { state.redirectAssetsTo = v },
    get requests() { return state.requests },
    get apiHits() { return state.apiHits },
    close: async () => { await closeServer(web); await closeServer(assets) },
  }
  return fake
}

/** A `GithubFetch` that may talk to the loopback fake only (the same redirect rules as production, with the fake's host). */
export function fakeGithubFetch(allowedHosts: string[] = ["127.0.0.1"], maxRedirects?: number) {
  return createGithubFetch({ allowHost: (h) => allowedHosts.includes(h), allowInsecure: true, ...(maxRedirects !== undefined ? { maxRedirects } : {}) })
}

export interface SignedFiles {
  files: Record<string, Buffer>
  manifest: ReleaseManifest
}

/** The release assets for one product, as the CI script would publish them. `keyPem` signs. */
export async function signedRelease(o: {
  keyPath: string
  product?: ReleaseProduct
  version: string
  build: number
  artifactName: string
  artifact: Buffer
  channel?: "stable" | "beta"
  minServer?: string
  notes?: { ru: string; en: string }
  tamper?: (m: ReleaseManifest) => ReleaseManifest
  signWithPath?: string
}): Promise<SignedFiles> {
  const product = o.product ?? "desktop-linux-x64"
  let manifest: ReleaseManifest = {
    product, channel: o.channel ?? (o.version.includes("-") ? "beta" : "stable"), version: o.version, build: o.build, minServerVersion: o.minServer ?? "0.0.1",
    artifact: o.artifactName, sha256: createHash("sha256").update(o.artifact).digest("hex"), size: o.artifact.length,
    notes: o.notes ?? { ru: "из релиза", en: "from the release" }, publishedAt: "2026-12-09T00:00:00.000Z", commit: "abcdef123456",
  }
  const bytes = serializeManifest(manifest)
  const sig = signManifest(bytes, await readFile(o.signWithPath ?? o.keyPath, "utf8"))
  if (o.tamper) manifest = o.tamper(manifest)
  const shipped = o.tamper ? serializeManifest(manifest) : bytes
  return { manifest, files: { [`gora-update-${product}.json`]: shipped, [`gora-update-${product}.sig`]: Buffer.from(`${sig}\n`), [o.artifactName]: o.artifact } }
}
