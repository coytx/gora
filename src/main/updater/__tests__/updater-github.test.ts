import { spawnSync } from "node:child_process"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("../../lib/db/kv", () => ({ kv: { get: () => null, set: () => undefined } }))

import { loadPersisted, savePersisted, updatesDir } from "../state"
import { Updater, type UpdaterDeps } from "../updater"
import type { Exec } from "../mac-verify"
import { fakeGithubFetch, signedRelease, startFakeGithub, type FakeGithub } from "./fake-github"
import { makeKey, publishWithCli, serveUpdates, serverQuery, tempDir, type TestKey } from "./release-fixture"

let ghKey: TestKey
let serverKey: TestKey
const live: Updater[] = []
const closers: Array<() => Promise<void>> = []
beforeAll(async () => { ghKey = await makeKey("gh-key"); serverKey = await makeKey("srv-key") })
afterEach(async () => { for (const u of live.splice(0)) u.stop(); for (const c of closers.splice(0)) await c() })

const ART = (v: string) => `Gora-${v}-linux-x86_64.AppImage`
const bytesOf = (v: string) => Buffer.from(`#!/bin/sh\n# gh ${v}\n${"x".repeat(200_000)}`)

async function release(g: FakeGithub, version: string, over: { build?: number; latest?: boolean; minServer?: string; sign?: TestKey; bytes?: Buffer; product?: "desktop-mac-arm64" | "desktop-linux-x64"; artifactName?: string } = {}) {
  const bytes = over.bytes ?? bytesOf(version)
  const artifactName = over.artifactName ?? ART(version)
  const signed = await signedRelease({ keyPath: ghKey.privatePath, ...(over.sign ? { signWithPath: over.sign.privatePath } : {}), version, build: over.build ?? 1_765_300_000, artifactName, artifact: bytes, minServer: over.minServer ?? "0.0.1", ...(over.product ? { product: over.product } : {}) })
  g.releases.push({ tag: `v${version}`, files: signed.files })
  if (over.latest !== false) g.latest = `v${version}`
  return signed
}

async function setup(over: Partial<UpdaterDeps> = {}, opts: { server?: boolean } = {}) {
  const g = await startFakeGithub()
  closers.push(() => g.close())
  const userData = await tempDir("ud")
  const appDir = await tempDir("app")
  const app = join(appDir, "Gora.AppImage")
  await writeFile(app, "old-app")
  const spawned: Array<[string, string[]]> = []
  const root = await tempDir("store")
  const served = await serveUpdates(root)
  closers.push(served.close)
  const serverVersion = { value: "0.0.114" }
  const dead = spawnSync("true").pid!
  const deps = (extra: Partial<UpdaterDeps> = {}): UpdaterDeps => ({
    userData, platform: "linux", arch: "x64", isPackaged: true, serverMode: opts.server === true, appVersion: "0.0.115", currentBuild: 100, execPath: "/opt/gora/gora", appImagePath: app, pid: dead,
    publicKeys: [serverKey.publicKey], githubKeys: [ghKey.publicKey], github: { webBase: g.web, apiBase: g.api, fetch: fakeGithubFetch() },
    query: opts.server ? serverQuery(root, () => serverVersion.value) : async () => { throw new Error("not connected") },
    fetchResource: opts.server ? served.fetchResource : async () => { throw new Error("not connected") },
    exec: async () => ({ stdout: "", stderr: "" }), spawnHelper: (c, a) => { spawned.push([c, a]) }, quit: vi.fn(), log: () => {}, freeBytes: async () => 1e12,
    intervalMs: 1e9, firstCheckDelayMs: 1e9, helperWatch: false, selfTest: false, ...over, ...extra,
  })
  const make = (extra: Partial<UpdaterDeps> = {}) => { const u = new Updater(deps(extra)); live.push(u); return u }
  const publishServer = (version: string, build: number, bytes = Buffer.from("server-build-bytes")) => publishWithCli(root, serverKey, bytes, { version, build, minServer: "0.0.114", name: "Gora.AppImage" })
  return { g, userData, app, make, deps, serverVersion, publishServer, spawned }
}

describe("GitHub source in the updater (standalone, no server)", () => {
  it("a user who just downloaded Gora from GitHub gets the update: check, verify, download through the redirect, stage", async () => {
    const e = await setup()
    await release(e.g, "0.0.116")
    const u = e.make()
    expect(u.disabledReason).toBeNull()
    const s = await u.check({ manual: true })
    expect(s.phase).toBe("ready")
    expect(s.lastCheckResult).toBe("available")
    expect(s.available).toMatchObject({ version: "0.0.116", source: "github", releaseUrl: `${e.g.web}/coytx/gora/releases/tag/v0.0.116`, notes: { en: "from the release" } })
    const staged = loadPersisted(e.userData).staged!
    expect(staged).toMatchObject({ source: "github", version: "0.0.116" })
    expect((await stat(staged.payload)).mode & 0o111).not.toBe(0)
    expect(await readFile(staged.payload)).toEqual(bytesOf("0.0.116"))
    expect(e.g.requests.some((r) => r.startsWith("ASSET GET") && r.includes(".AppImage"))).toBe(true)
  })
  it("takes only a strictly higher version: never a same-version build, never an older release (identity-signed guard)", async () => {
    const e = await setup({ appVersion: "0.0.116", currentBuild: 5 })
    await release(e.g, "0.0.116", { build: 1_765_300_000 })
    expect((await e.make().check({ manual: true })).lastCheckResult).toBe("up-to-date")
    expect(e.g.requests.some((r) => r.startsWith("ASSET") && r.includes(".AppImage"))).toBe(false)
    const e2 = await setup({ appVersion: "0.0.117", currentBuild: 1 })
    await release(e2.g, "0.0.116")
    expect((await e2.make().check({ manual: true })).available).toBeNull()
  })
  it("refuses a release whose manifest has build 0 and one signed by the wrong key; a bad signature stages nothing", async () => {
    const e = await setup()
    await release(e.g, "0.0.116", { build: 0 })
    const z = await e.make().check({ manual: true })
    expect(z.lastCheckResult).toBe("invalid")
    const e2 = await setup()
    await release(e2.g, "0.0.116", { sign: serverKey })
    const s = await e2.make().check({ manual: true })
    expect(s).toMatchObject({ lastCheckResult: "bad-signature", available: null, phase: "idle" })
    expect(s.lastError).toMatch(/signature/)
    expect(loadPersisted(e2.userData).staged).toBeNull()
  })
  it("a tampered artifact fails the signed sha256 and nothing is staged", async () => {
    const e = await setup()
    await release(e.g, "0.0.116")
    e.g.releases[0]!.files[ART("0.0.116")] = Buffer.from(bytesOf("0.0.116").toString().replace("x", "y"))
    const s = await e.make().check({ manual: true })
    expect(s.lastCheckResult).toBe("invalid")
    expect(loadPersisted(e.userData).staged).toBeNull()
  })
  it("reports an unreachable GitHub, and keeps a staged build through it", async () => {
    const e = await setup()
    await release(e.g, "0.0.116")
    const u = e.make()
    await u.check({ manual: true })
    const stagedBefore = loadPersisted(e.userData).staged
    e.g.latest = null
    e.g.releases = []
    await e.g.close()
    closers.pop()
    const s = await u.check({ manual: true })
    expect(s.lastCheckResult).toBe("github-unreachable")
    expect(loadPersisted(e.userData).staged).toEqual(stagedBefore)
  })
  it("a blocked build is not offered again", async () => {
    const e = await setup()
    await release(e.g, "0.0.116", { build: 777 })
    const u = e.make()
    const st = loadPersisted(e.userData)
    st.blockedBuilds = [777]
    savePersisted(e.userData, st)
    const u2 = e.make()
    expect((await u2.check({ manual: true })).lastCheckResult).toBe("blocked")
    void u
  })
  it("beta follows prereleases through the API; stable does not; the rate limit shows and falls back to the stable pointer", async () => {
    const e = await setup()
    await release(e.g, "0.0.116", { latest: true })
    await release(e.g, "0.0.117-beta.1", { latest: false })
    const u = e.make()
    expect((await u.check({ manual: true })).available?.version).toBe("0.0.116")
    u.setChannel("beta")
    await vi.waitFor(async () => expect((await u.check({ manual: true })).available?.version).toBe("0.0.117-beta.1"), { timeout: 3000 })
    expect(e.g.apiHits).toBeGreaterThan(0)
    e.g.rateLimit = { on: true, resetEpochSeconds: Math.floor(Date.now() / 1000) + 900 }
    loadPersistedClear(e.userData)
    const e2 = await setup({}, {})
    await release(e2.g, "0.0.116")
    e2.g.rateLimit = { on: true, resetEpochSeconds: Math.floor(Date.now() / 1000) + 900 }
    const st = loadPersisted(e2.userData)
    st.channel = "beta"
    savePersisted(e2.userData, st)
    const s = await e2.make().check({ manual: true })
    expect(s.available?.version).toBe("0.0.116")
    expect(s.rateLimitedUntil).toBeGreaterThan(Date.now())
  })
  it("is notify-only where the install cannot be replaced (a .deb, a portable exe): shows the release, downloads nothing", async () => {
    for (const over of [{ appImagePath: undefined }, { portable: true, platform: "win32", execPath: "C:\\x\\Gora.exe" }] as Array<Partial<UpdaterDeps>>) {
      const e = await setup(over)
      if (over.platform === "win32") await release(e.g, "0.0.116", { artifactName: "Gora-Setup-0.0.116-win-x64.exe" })
      else await release(e.g, "0.0.116")
      const e2 = e.make(over.platform === "win32" ? { ...over, arch: "x64" } : over)
      if (over.platform === "win32") {
        // the fixture publishes a linux manifest only; the point here is the notify-only gate
        expect(e2.getStatus().notifyOnly).toBe(true)
        continue
      }
      const s = await e2.check({ manual: true })
      expect(s).toMatchObject({ notifyOnly: true, phase: "idle", lastCheckResult: "available" })
      expect(s.available).toMatchObject({ version: "0.0.116", source: "github" })
      expect(e.g.requests.some((r) => r.startsWith("ASSET") && r.includes(".AppImage"))).toBe(false)
      expect(loadPersisted(e.userData).staged).toBeNull()
      expect(e2.install({ restartNow: false })).toBe(false)
    }
  })
  it("old state files load with the defaults (source auto, no GitHub cache)", async () => {
    const e = await setup()
    await mkdir(updatesDir(e.userData), { recursive: true })
    await writeFile(join(updatesDir(e.userData), "state.json"), JSON.stringify({ channel: "beta", installOnQuit: false, blockedBuilds: [4], staged: { version: "0.0.114", build: 9, notes: { ru: "", en: "" }, dir: "/x", payload: "/x/p", sha256: "a", verifiedAt: 1 } }))
    const p = loadPersisted(e.userData)
    expect(p).toMatchObject({ source: "auto", channel: "beta", installOnQuit: false, blockedBuilds: [4], lastServerVersion: null, github: { listEtag: null, listTags: [], backoffUntil: 0 } })
    expect(p.staged?.source).toBeUndefined()
    expect(e.make().getStatus()).toMatchObject({ source: "auto", channel: "beta" })
  })
  it("setSource persists and survives a restart", async () => {
    const e = await setup()
    const u = e.make()
    u.setSource("github")
    expect(u.getStatus().source).toBe("github")
    expect(loadPersisted(e.userData).source).toBe("github")
    u.setSource("bogus" as never)
    expect(loadPersisted(e.userData).source).toBe("github")
  })
})

function loadPersistedClear(_userData: string): void { /* the second setup below starts from a fresh user-data directory */ }

describe("source selection with a connected server", () => {
  it("the same version: the server wins; a higher GitHub version: GitHub wins; a higher server version: the server wins", async () => {
    const e = await setup({}, { server: true })
    await e.publishServer("0.0.116", 900)
    await release(e.g, "0.0.116")
    expect((await e.make().check({ manual: true })).available).toMatchObject({ version: "0.0.116", build: 900, source: "server" })
    const e2 = await setup({}, { server: true })
    await e2.publishServer("0.0.116", 900)
    await release(e2.g, "0.0.117")
    expect((await e2.make().check({ manual: true })).available).toMatchObject({ version: "0.0.117", source: "github" })
    const e3 = await setup({}, { server: true })
    await e3.publishServer("0.0.118", 901)
    await release(e3.g, "0.0.117")
    expect((await e3.make().check({ manual: true })).available).toMatchObject({ version: "0.0.118", source: "server" })
  })
  it("the setting restricts the sources", async () => {
    const e = await setup({}, { server: true })
    await e.publishServer("0.0.116", 900)
    await release(e.g, "0.0.117")
    const u = e.make()
    u.setSource("server")
    await vi.waitFor(async () => expect((await u.check({ manual: true })).available).toMatchObject({ source: "server" }), { timeout: 3000 })
    u.setSource("github")
    await vi.waitFor(async () => expect((await u.check({ manual: true })).available).toMatchObject({ source: "github", version: "0.0.117" }), { timeout: 3000 })
    const e2 = await setup({}, {})
    const s = e2.make()
    s.setSource("server")
    expect((await s.check({ manual: true })).lastCheckResult).toBe("not-server-mode")
  })
  it("checks the server range of a GitHub release against the connected server, and says so when the server is older", async () => {
    const e = await setup({}, { server: true })
    await release(e.g, "0.0.116", { minServer: "0.0.200" })
    const s = await e.make().check({ manual: true })
    expect(s).toMatchObject({ lastCheckResult: "server-too-old", available: null })
    expect(loadPersisted(e.userData).lastServerVersion).toBe("0.0.114")
    // a server that is new enough
    e.serverVersion.value = "0.0.250"
    expect((await e.make().check({ manual: true })).available).toMatchObject({ source: "github" })
  })
  it("uses the last known server version while the server is unreachable, and says server-unknown when there is none", async () => {
    const e = await setup({}, { server: true })
    await release(e.g, "0.0.116", { minServer: "0.0.100" })
    const u = e.make()
    await u.check({ manual: true })
    expect(loadPersisted(e.userData).lastServerVersion).toBe("0.0.114")
    const down = e.make({ query: async () => { throw new Error("server down") }, userData: e.userData })
    expect((await down.check({ manual: true })).available).toMatchObject({ source: "github" })
    const e2 = await setup({ query: async () => { throw new Error("server down") } }, { server: true })
    await release(e2.g, "0.0.116")
    const fresh = e2.make()
    fresh.setSource("github")
    await vi.waitFor(async () => expect((await fresh.check({ manual: true })).lastCheckResult).toBe("server-unknown"), { timeout: 3000 })
  })
  it("one source failing never hides the other", async () => {
    const e = await setup({ query: async () => { throw new Error("server down") } }, { server: true })
    e.serverVersion.value = "0.0.114"
    const st = loadPersisted(e.userData)
    st.lastServerVersion = "0.0.114"
    savePersisted(e.userData, st)
    await release(e.g, "0.0.116")
    const s = await e.make().check({ manual: true })
    expect(s.available).toMatchObject({ source: "github" })
    expect(s.lastError).toBeNull()
    const e2 = await setup({}, { server: true })
    await e2.publishServer("0.0.116", 900)
    await e2.g.close()
    closers.pop()
    const s2 = await e2.make().check({ manual: true })
    expect(s2.available).toMatchObject({ source: "server" })
  })
})

// ---- macOS: ad-hoc builds and the owner's signed Mac --------------------------------------------------------------

const REQ = 'identifier "home.gora.app" and certificate root = H"59d6"'
function macExec(running: { adhoc: boolean }, candidate: { adhoc: boolean }): Exec {
  return async (_file, args) => {
    const app = args[args.length - 1]!
    const cfg = app === "/Applications/Gora.app" ? running : candidate
    if (args.includes("--verify")) return { stdout: "", stderr: "" }
    if (args.includes("-r-")) return { stdout: "", stderr: `designated => ${cfg.adhoc ? `cdhash H"${app.length}"` : REQ}\n` }
    return { stdout: "", stderr: `Identifier=home.gora.app\n${cfg.adhoc ? "Signature=adhoc\n" : "Authority=Local\n"}TeamIdentifier=not set\n` }
  }
}
async function macSetup(running: { adhoc: boolean }, candidate: { adhoc: boolean }, signing?: "adhoc" | "identity") {
  const e = await setup({
    platform: "darwin", arch: "arm64", execPath: "/Applications/Gora.app/Contents/MacOS/Gora", appImagePath: undefined,
    exec: macExec(running, candidate), extractZip: async (_zip, dest) => { await mkdir(join(dest, "Gora.app"), { recursive: true }) },
    ...(signing ? { runningSigning: signing } : {}),
  })
  await release(e.g, "0.0.116", { product: "desktop-mac-arm64", artifactName: "Gora-0.0.116-mac-arm64.zip" })
  return e
}

describe("macOS and the GitHub source", () => {
  it("an ad-hoc app takes an ad-hoc GitHub build although its cdhash differs", async () => {
    const e = await macSetup({ adhoc: true }, { adhoc: true })
    const s = await e.make().check({ manual: true })
    expect(s).toMatchObject({ lastCheckResult: "available", phase: "ready", available: { source: "github" } })
  })
  it("Auto never asks GitHub on a Mac whose app has a signing identity (identity-signed install)", async () => {
    const e = await macSetup({ adhoc: false }, { adhoc: true })
    const s = await e.make().check({ manual: true })
    expect(s.available).toBeNull()
    expect(e.g.requests).toEqual([])
  })
  it("an explicit «GitHub» on a signed Mac downloads once, is refused by the signer check, and the build is then blocked", async () => {
    const e = await macSetup({ adhoc: false }, { adhoc: true })
    const u = e.make()
    u.setSource("github")
    await vi.waitFor(async () => expect((await u.check({ manual: true })).lastCheckResult).toBe("invalid"), { timeout: 3000 })
    expect(loadPersisted(e.userData).blockedBuilds).toContain(1_765_300_000)
    expect(loadPersisted(e.userData).staged).toBeNull()
    expect((await u.check({ manual: true })).lastCheckResult).toBe("blocked")
  })
  it("a staged GitHub build survives a check where GitHub fails and the server says up-to-date; changing the source mid-check reruns it", async () => {
    const e = await setup({}, { server: true })
    await release(e.g, "0.0.117")
    const u = e.make()
    await u.check({ manual: true })
    const stagedBefore = loadPersisted(e.userData).staged
    expect(stagedBefore?.source).toBe("github")
    e.g.latest = null
    e.g.releases = []
    await e.g.close()
    closers.pop()
    await u.check({ manual: true })
    expect(loadPersisted(e.userData).staged).toEqual(stagedBefore)
    // source change while a check runs: the final status reflects the new setting
    const running = u.check({ manual: true })
    u.setSource("server")
    await running
    await vi.waitFor(() => expect(u.getStatus().source).toBe("server"))
    await vi.waitFor(() => expect(u.getStatus().phase).not.toBe("checking"))
    expect(u.getStatus().available?.source ?? "server").toBe("server")
  })
})
