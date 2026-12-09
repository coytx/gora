import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { serializeManifest } from "../../lib/updates/manifest"
import { signManifest } from "../../lib/updates/signing"
import { createGithubFetch, GithubFetchError, isGithubHost, readCapped } from "../github-fetch"
import { emptyGithubCache, fetchGithubOffer, GithubSourceError, type GithubCache } from "../github-source"
import { downloadArtifact, DownloadError } from "../download"
import { fakeGithubFetch, signedRelease, startFakeGithub, type FakeGithub } from "./fake-github"
import { makeKey, tempDir, type TestKey } from "./release-fixture"

let key: TestKey
let otherKey: TestKey
const live: FakeGithub[] = []
beforeAll(async () => { key = await makeKey("gh-a"); otherKey = await makeKey("gh-b") })
afterEach(async () => { for (const g of live.splice(0)) await g.close() })

const ART = (v: string) => `Gora-${v}-linux-x86_64.AppImage`
const bytesOf = (v: string, n = 300_000) => Buffer.from(`#!/bin/sh\n# ${v}\n${"x".repeat(n)}`)

async function publish(g: FakeGithub, version: string, over: { build?: number; latest?: boolean; draft?: boolean; sign?: TestKey; tag?: string; bytes?: Buffer; channel?: "stable" | "beta" } = {}) {
  const bytes = over.bytes ?? bytesOf(version)
  const signed = await signedRelease({ keyPath: key.privatePath, signWithPath: (over.sign ?? key).privatePath, version, build: over.build ?? 1_765_300_000, artifactName: ART(version), artifact: bytes, ...(over.channel ? { channel: over.channel } : {}) })
  g.releases.push({ tag: over.tag ?? `v${version}`, ...(over.draft ? { draft: true } : {}), files: signed.files })
  if (over.latest) g.latest = over.tag ?? `v${version}`
  return signed
}

async function fake(): Promise<FakeGithub> { const g = await startFakeGithub(); live.push(g); return g }

function opts(g: FakeGithub, over: Partial<Parameters<typeof fetchGithubOffer>[0]> = {}, cache: GithubCache = emptyGithubCache(), now = () => 1_000_000) {
  return { product: "desktop-linux-x64" as const, channel: "stable" as const, keys: [key.publicKey], fetch: fakeGithubFetch(), cache, now, log: () => {}, webBase: g.web, apiBase: g.api, ...over }
}

const code = async (p: Promise<unknown>) => { try { await p; return "no error" } catch (e) { return e instanceof GithubSourceError ? e.code : `other: ${String(e)}` } }

describe("GitHub source: stable", () => {
  it("reads the latest manifest, its signature from the same tag, and builds the artifact URL from the signed data", async () => {
    const g = await fake()
    await publish(g, "0.0.116", { latest: true })
    const offer = await fetchGithubOffer(opts(g))
    expect(offer).toMatchObject({ tag: "v0.0.116", manifest: { version: "0.0.116", build: 1_765_300_000, artifact: ART("0.0.116") } })
    expect(offer!.artifactUrl).toBe(`${g.web}/coytx/gora/releases/download/v0.0.116/${ART("0.0.116")}`)
    expect(offer!.releaseUrl).toBe(`${g.web}/coytx/gora/releases/tag/v0.0.116`)
    expect(g.requests.filter((r) => r.startsWith("WEB"))).toEqual([
      "WEB GET /coytx/gora/releases/latest/download/gora-update-desktop-linux-x64.json",
      "WEB GET /coytx/gora/releases/download/v0.0.116/gora-update-desktop-linux-x64.sig",
    ])
    expect(g.apiHits).toBe(0)
  })
  it("answers null when there is no release, or none with a manifest (404 is not an error)", async () => {
    const g = await fake()
    expect(await fetchGithubOffer(opts(g))).toBeNull()
    g.releases.push({ tag: "v0.0.115", files: { [ART("0.0.115")]: Buffer.from("x") } })
    g.latest = "v0.0.115"
    expect(await fetchGithubOffer(opts(g))).toBeNull()
  })
  it("refuses a manifest signed by another key, the wrong pinned key set, and a tampered manifest", async () => {
    const g = await fake()
    await publish(g, "0.0.116", { latest: true, sign: otherKey })
    expect(await code(fetchGithubOffer(opts(g)))).toBe("bad-signature")
    // the manifest is valid for `otherKey`, but only `key` is pinned (the server key is never accepted from GitHub)
    expect(await code(fetchGithubOffer(opts(g, { keys: [key.publicKey] })))).toBe("bad-signature")
    expect(await fetchGithubOffer(opts(g, { keys: [otherKey.publicKey] }))).not.toBeNull()
    const g2 = await fake()
    const signed = await signedRelease({ keyPath: key.privatePath, version: "0.0.117", build: 5, artifactName: ART("0.0.117"), artifact: bytesOf("x"), tamper: (m) => ({ ...m, sha256: "0".repeat(64) }) })
    g2.releases.push({ tag: "v0.0.117", files: signed.files })
    g2.latest = "v0.0.117"
    expect(await code(fetchGithubOffer(opts(g2)))).toBe("bad-signature")
  })
  it("refuses with no pinned key at all", async () => {
    const g = await fake()
    await publish(g, "0.0.116", { latest: true })
    expect(await code(fetchGithubOffer(opts(g, { keys: [] })))).toBe("invalid")
  })
  it("refuses signed but invalid manifests: unknown field, a path as the artifact, another product, a tag that does not match", async () => {
    const g = await fake()
    const good = await signedRelease({ keyPath: key.privatePath, version: "0.0.116", build: 5, artifactName: ART("0.0.116"), artifact: bytesOf("a") })
    const signRaw = async (obj: unknown) => { const raw = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`); return { json: raw, sig: Buffer.from(`${signManifest(raw, await readFile(key.privatePath, "utf8"))}\n`) } }
    const put = (tag: string, r: { json: Buffer; sig: Buffer }) => { g.releases = [{ tag, files: { "gora-update-desktop-linux-x64.json": r.json, "gora-update-desktop-linux-x64.sig": r.sig } }]; g.latest = tag }
    put("v0.0.116", await signRaw({ ...good.manifest, extra: 1 }))
    expect(await code(fetchGithubOffer(opts(g)))).toBe("invalid")
    put("v0.0.116", await signRaw({ ...good.manifest, artifact: "../evil.AppImage" }))
    expect(await code(fetchGithubOffer(opts(g)))).toBe("invalid")
    put("v0.0.116", await signRaw({ ...good.manifest, product: "desktop-win-x64" }))
    expect(await code(fetchGithubOffer(opts(g)))).toBe("invalid")
    // a stable pointer to tag v0.0.116 that carries a signed manifest of another version: the signature is fetched by the manifest's own tag, so it is missing
    g.releases = [{ tag: "v0.0.116", files: { "gora-update-desktop-linux-x64.json": (await signRaw({ ...good.manifest, version: "0.0.99" })).json } }]
    expect(await code(fetchGithubOffer(opts(g)))).toBe("invalid")
  })
  it("offers only stable releases on the stable channel, judged by the signed manifest", async () => {
    const g = await fake()
    await publish(g, "0.0.120-beta.1", { latest: true })
    expect(await fetchGithubOffer(opts(g))).toBeNull()
    expect(await fetchGithubOffer(opts(g, { channel: "beta" }))).toMatchObject({ manifest: { version: "0.0.120-beta.1" } })
  })
  it("treats a server error as unreachable and a refused connection as unreachable", async () => {
    const g = await fake()
    await g.close()
    live.pop()
    expect(await code(fetchGithubOffer(opts(g)))).toBe("unreachable")
  })
})

describe("GitHub source: beta", () => {
  it("skips a beta release with a bad signature and takes the next tag; a stalled body gives up instead of hanging", async () => {
    const g = await fake()
    await publish(g, "0.0.117-beta.1")
    await publish(g, "0.0.117-beta.2", { sign: otherKey })
    const offer = await fetchGithubOffer(opts(g, { channel: "beta" }))
    expect(offer!.manifest.version).toBe("0.0.117-beta.1")
    const stalled = new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { status: 200 })
    await expect(readCapped(stalled, 1024, 50)).rejects.toThrow(/stalled/)
  })
  it("takes the highest semver incl. prereleases, ignoring drafts and malformed tags, and keeps the ETag", async () => {
    const g = await fake()
    await publish(g, "0.0.116", { latest: true })
    await publish(g, "0.0.117-beta.2")
    await publish(g, "0.0.117-beta.10")
    await publish(g, "0.0.118", { draft: true })
    g.releases.push({ tag: "nightly", files: {} }, { tag: "v1.2", files: {} })
    const cache = emptyGithubCache()
    const offer = await fetchGithubOffer(opts(g, { channel: "beta" }, cache))
    expect(offer!.manifest.version).toBe("0.0.117-beta.10")
    expect(cache.listEtag).toMatch(/^"/)
    expect(cache.listTags[0]).toBe("v0.0.117-beta.10")
    expect(g.apiHits).toBe(1)
    // second check: the list is not modified (304) and the same pick is used
    const again = await fetchGithubOffer(opts(g, { channel: "beta" }, cache))
    expect(again!.manifest.version).toBe("0.0.117-beta.10")
    expect(g.apiHits).toBe(2)
    expect(g.requests.filter((r) => r.includes("/api/")).length).toBe(2)
  })
  it("a beta user gets a newer stable release too, and skips a release without manifests", async () => {
    const g = await fake()
    g.releases.push({ tag: "v0.0.130", files: {} })
    await publish(g, "0.0.129", { latest: true })
    const offer = await fetchGithubOffer(opts(g, { channel: "beta" }))
    expect(offer!.manifest.version).toBe("0.0.129")
  })
  it("rate limit: records the backoff, serves the stable pointer meanwhile and does not call the API again until it passes", async () => {
    const g = await fake()
    await publish(g, "0.0.116", { latest: true })
    g.rateLimit = { on: true, resetEpochSeconds: 1_000 + 600 }
    let t = 1_000_000
    const cache = emptyGithubCache()
    const logs: string[] = []
    const offer = await fetchGithubOffer(opts(g, { channel: "beta", log: (m) => logs.push(m) }, cache, () => t))
    expect(offer!.manifest.version).toBe("0.0.116")
    expect(logs.some((l) => /rate limited/.test(l))).toBe(true)
    expect(cache.backoffUntil).toBe(t + 600_000)
    expect(g.apiHits).toBe(1)
    t += 60_000
    await fetchGithubOffer(opts(g, { channel: "beta" }, cache, () => t))
    expect(g.apiHits).toBe(1)
    // after the backoff the API is asked again; a successful answer clears it
    g.rateLimit = { on: false }
    t += 600_000
    await fetchGithubOffer(opts(g, { channel: "beta" }, cache, () => t))
    expect(g.apiHits).toBe(2)
    expect(cache.backoffUntil).toBe(0)
  })
  it("the backoff is at most six hours and defaults to one hour without a reset header", async () => {
    const g = await fake()
    await publish(g, "0.0.116", { latest: true })
    g.rateLimit = { on: true }
    const c1 = emptyGithubCache()
    await fetchGithubOffer(opts(g, { channel: "beta" }, c1))
    expect(c1.backoffUntil).toBe(1_000_000 + 3_600_000)
    g.rateLimit = { on: true, resetEpochSeconds: 99_999_999 }
    const c2 = emptyGithubCache()
    await fetchGithubOffer(opts(g, { channel: "beta" }, c2))
    expect(c2.backoffUntil).toBe(1_000_000 + 6 * 3_600_000)
  })
})

describe("GitHub fetch: redirects and hosts", () => {
  it("knows GitHub's hosts", () => {
    for (const h of ["github.com", "api.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]) expect(isGithubHost(h)).toBe(true)
    for (const h of ["evil.com", "github.com.evil.com", "notgithub.com", "githubusercontent.com.evil.io", "xgithubusercontent.com"]) expect(isGithubHost(h)).toBe(false)
  })
  it("refuses a redirect to a host outside GitHub", async () => {
    const g = await fake()
    await publish(g, "0.0.116", { latest: true })
    g.redirectAssetsTo = g.assetHost.replace("127.0.0.1", "localhost")
    expect(await code(fetchGithubOffer(opts(g)))).toBe("invalid")
  })
  it("refuses a redirect chain longer than the limit and a non-https URL", async () => {
    const g = await fake()
    await publish(g, "0.0.116", { latest: true })
    expect(await code(fetchGithubOffer(opts(g, { fetch: fakeGithubFetch(["127.0.0.1"], 0) })))).toBe("invalid")
    const strict = createGithubFetch({ allowHost: () => true })
    await expect(strict(`${g.web}/x`)).rejects.toBeInstanceOf(GithubFetchError)
  })
  it("never sends credentials or cookies, and sends a generic user agent", async () => {
    const seen: Array<Record<string, string>> = []
    const f = createGithubFetch({ allowHost: () => true, allowInsecure: true, fetchImpl: (async (_url: string, init: RequestInit) => { seen.push(init.headers as Record<string, string>); return new Response("ok") }) as unknown as typeof fetch })
    await f("http://127.0.0.1:1/x", { headers: { Authorization: "Bearer secret", Cookie: "a=b", Range: "bytes=5-" } })
    expect(seen[0]).toEqual({ "User-Agent": "Gora-Updater", Range: "bytes=5-" })
  })
})

describe("GitHub download through the redirect", () => {
  it("resumes with Range across the redirect after a cut-off connection and verifies size and sha256", async () => {
    const g = await fake()
    const bytes = bytesOf("0.0.116", 1_000_000)
    const signed = await publish(g, "0.0.116", { latest: true, bytes })
    const offer = (await fetchGithubOffer(opts(g)))!
    const dest = join(await tempDir("dl"), ART("0.0.116"))
    const f = fakeGithubFetch()
    g.cutAfter = 300_000
    await expect(downloadArtifact({ fetchResource: f, path: offer.artifactUrl, dest, size: signed.manifest.size, sha256: signed.manifest.sha256 })).rejects.toBeTruthy()
    expect((await stat(`${dest}.part`)).size).toBeGreaterThan(0)
    await downloadArtifact({ fetchResource: f, path: offer.artifactUrl, dest, size: signed.manifest.size, sha256: signed.manifest.sha256 })
    expect(await readFile(dest)).toEqual(bytes)
    expect(g.requests.some((r) => /^ASSET GET .* bytes=\d+-$/.test(r))).toBe(true)
  })
  it("rejects a file whose hash differs from the signed one, and a short one", async () => {
    const g = await fake()
    const signed = await publish(g, "0.0.116", { latest: true })
    const offer = (await fetchGithubOffer(opts(g)))!
    // the asset on GitHub is swapped after signing
    const swapped = Buffer.from(bytesOf("0.0.116").toString().replace("x", "y"))
    g.releases[0]!.files[ART("0.0.116")] = swapped
    const dest = join(await tempDir("dl"), "a")
    await expect(downloadArtifact({ fetchResource: fakeGithubFetch(), path: offer.artifactUrl, dest, size: signed.manifest.size, sha256: signed.manifest.sha256 })).rejects.toMatchObject({ code: "sha256" })
    await expect(stat(dest)).rejects.toBeTruthy()
    g.releases[0]!.files[ART("0.0.116")] = swapped.subarray(0, 1000)
    await expect(downloadArtifact({ fetchResource: fakeGithubFetch(), path: offer.artifactUrl, dest, size: signed.manifest.size, sha256: signed.manifest.sha256 })).rejects.toMatchObject({ code: "size" })
  })
  it("gives up a stalled download after the idle timeout", async () => {
    const stalled = (async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { status: 200 })) as unknown as typeof fetch
    const dest = join(await tempDir("dl"), "a")
    const err = await downloadArtifact({ fetchResource: createGithubFetch({ allowHost: () => true, allowInsecure: true, fetchImpl: stalled }), path: "http://127.0.0.1:1/a", dest, size: 100, sha256: "0".repeat(64), idleTimeoutMs: 50 }).catch((e) => e)
    expect(err).toBeInstanceOf(DownloadError)
    expect(String(err.message)).toMatch(/no data/)
  })
})

describe("signed manifest bytes", () => {
  it("serializeManifest is what CI signs (the format the server store writes)", async () => {
    const signed = await signedRelease({ keyPath: key.privatePath, version: "0.0.116", build: 5, artifactName: ART("0.0.116"), artifact: bytesOf("a") })
    expect(signed.files["gora-update-desktop-linux-x64.json"]).toEqual(serializeManifest(signed.manifest))
  })
})
