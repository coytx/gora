import { spawn, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

const kvStore = new Map<string, string>()
vi.mock("../../lib/db/kv", () => ({ kv: { get: (k: string) => kvStore.get(k) ?? null, set: (k: string, v: string) => void kvStore.set(k, v as string) } }))

import { bootGuard } from "../boot-guard"
import { buildHelper, rollbackPathFor } from "../helper-script"
import { clearPending, loadPending, loadPersisted, savePending, savePersisted } from "../state"
import { artifactPathMatches, parseAnswer, Updater, type UpdaterDeps } from "../updater"
import { makeKey, publishWithCli, serveUpdates, serverQuery, tempDir, writeArtifact, type CliPublish, type TestKey } from "./release-fixture"

let key: TestKey
let otherKey: TestKey
const live: Updater[] = []
const closers: Array<() => Promise<void>> = []

beforeAll(async () => {
  key = await makeKey("a")
  otherKey = await makeKey("b")
})
afterEach(async () => { for (const u of live.splice(0)) u.stop(); for (const c of closers.splice(0)) await c(); kvStore.clear() })

interface Env {
  root: string
  userData: string
  app: string
  serverVersion: { value: string }
  publish: (over?: CliPublish, bytes?: Buffer, signWith?: TestKey) => Promise<{ dir: string }>
  make: (over?: Partial<UpdaterDeps>) => Updater
  deps: (over?: Partial<UpdaterDeps>) => UpdaterDeps
  spawned: Array<[string, string[]]>
  quit: ReturnType<typeof vi.fn>
  served: Awaited<ReturnType<typeof serveUpdates>>
}

async function env(runHelpers = true): Promise<Env> {
  const root = await tempDir("store")
  const userData = await tempDir("userdata")
  const appDir = await tempDir("app")
  const app = join(appDir, "Gora.AppImage")
  await writeFile(app, "old-app")
  const served = await serveUpdates(root)
  closers.push(served.close)
  const serverVersion = { value: "0.0.114" }
  const spawned: Array<[string, string[]]> = []
  const quit = vi.fn()
  const dead = spawnSync("true").pid!
  const publish: Env["publish"] = (over = {}, bytes = Buffer.from("new-app-binary-contents"), signWith) => publishWithCli(root, signWith ?? key, bytes, { ...(signWith && signWith !== key ? { rotateKey: true } : {}), ...over })
  const deps = (over: Partial<UpdaterDeps> = {}): UpdaterDeps => ({
    userData, platform: "linux", arch: "x64", isPackaged: true, serverMode: true, appVersion: "0.0.114", currentBuild: 100, execPath: "/opt/gora/gora", appImagePath: app,
    pid: dead, publicKeys: [key.publicKey],
    query: serverQuery(root, () => serverVersion.value),
    fetchResource: served.fetchResource,
    exec: async () => ({ stdout: "", stderr: "" }),
    spawnHelper: (command, args) => { spawned.push([command, args]); if (runHelpers) spawnSync(command, args) },
    quit, log: () => {}, freeBytes: async () => 1e12, intervalMs: 1e9, firstCheckDelayMs: 1e9, healthTimeoutMs: 60_000, stableMs: 10, helperWatch: false, selfTest: false,
    ...over,
  })
  const make = (over: Partial<UpdaterDeps> = {}) => { const u = new Updater(deps(over)); live.push(u); return u }
  return { root, userData, app, serverVersion, publish, make, deps, spawned, quit, served }
}

describe("check and download", () => {
  it("stages a newer verified build and reports it ready", async () => {
    const e = await env()
    await e.publish()
    const u = e.make()
    const status = await u.check({ manual: true })
    expect(status.phase).toBe("ready")
    expect(status.available).toMatchObject({ version: "0.0.114", build: 200, notes: { en: "New" } })
    const staged = loadPersisted(e.userData).staged!
    expect((await stat(staged.payload)).mode & 0o111).not.toBe(0)
    expect(await readFile(staged.payload, "utf8")).toBe("new-app-binary-contents")
  })
  it("does nothing when the server holds nothing newer", async () => {
    const e = await env()
    expect((await e.make().check({ manual: true })).lastCheckResult).toBe("no-releases")
    await e.publish({ build: 100 })
    const status = await e.make().check({ manual: true })
    expect(status.lastCheckResult).toBe("up-to-date")
    expect(status.phase).toBe("idle")
    // A client already on a newer build never goes back to the older one the server still holds.
    const newer = await e.make({ currentBuild: 300 }).check({ manual: true })
    expect(newer.available).toBeNull()
    expect(newer.lastCheckResult).toBe("up-to-date")
  })
  it("rejects a manifest signed with another key", async () => {
    const e = await env()
    await e.publish({}, undefined, otherKey)
    expect(otherKey.publicKey).not.toBe(key.publicKey)
    const status = await e.make().check({ manual: true })
    expect(status.lastCheckResult).toBe("bad-signature")
    expect(status.phase).toBe("idle")
    expect(loadPersisted(e.userData).staged).toBeNull()
  })
  it("rejects an artifact whose bytes differ from the signed hash", async () => {
    // a server that lies (or a proxy): the client still checks the hash itself
    const e = await env()
    await e.publish()
    const base = e.served.fetchResource
    const status = await e.make({ fetchResource: async (path, init) => { const r = await base(path, init); return new Response("x".repeat(23), { status: r.status, headers: r.headers }) } }).check({ manual: true })
    expect(status.lastCheckResult).toBe("invalid")
    expect(status.phase).toBe("idle")
    expect(loadPersisted(e.userData).staged).toBeNull()
  })
  it("a release directory overwritten on the server is refused by the server itself, and nothing is staged", async () => {
    const e = await env()
    const r = await e.publish()
    await writeFile(join(r.dir, "Gora.AppImage"), Buffer.from("x".repeat(23)))
    const status = await e.make().check({ manual: true })
    expect(status.lastCheckResult).toBe("unreachable")
    expect(status.phase).toBe("idle")
    expect(loadPersisted(e.userData).staged).toBeNull()
  })
  it("does not offer a build the server is too old for", async () => {
    const e = await env()
    await e.publish({ minServer: "0.0.200" })
    e.serverVersion.value = "0.0.114"
    expect((await e.make().check({ manual: true })).available).toBeNull()
  })
  it("refuses an answer whose artifact path does not match the signed manifest", async () => {
    const e = await env()
    await e.publish()
    const base = e.deps()
    const status = await e.make({ query: async (p, i) => { const a = (await base.query(p, i)) as { release: { artifactPath: string } }; a.release.artifactPath = "/updates/desktop-linux-x64/stable/other/Gora.AppImage"; return a } }).check({ manual: true })
    expect(status.lastCheckResult).toBe("invalid")
  })
  it("reports an unreachable server without losing a staged build", async () => {
    const e = await env()
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    const down = e.make({ query: async () => { throw new Error("offline") } })
    const status = await down.check({ manual: true })
    expect(status.lastCheckResult).toBe("unreachable")
    expect(loadPersisted(e.userData).staged).not.toBeNull()
  })
  it("refuses to download without enough disk space", async () => {
    const e = await env()
    await e.publish()
    const status = await e.make({ freeBytes: async () => 10 }).check({ manual: true })
    expect(status.lastError).toMatch(/disk space/)
    expect(status.phase).toBe("idle")
  })
  it("drops a staged build the server stopped offering", async () => {
    const e = await env()
    const r = await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    const staged = loadPersisted(e.userData).staged!
    await (await import("node:fs/promises")).rm(r.dir, { recursive: true })
    await u.check({ manual: true })
    expect(loadPersisted(e.userData).staged).toBeNull()
    expect(existsSync(staged.dir)).toBe(false)
  })
  it("switching channel checks that channel", async () => {
    const e = await env()
    await e.publish({ channel: "beta", build: 300 })
    const u = e.make()
    expect((await u.check({ manual: true })).available).toBeNull()
    u.setChannel("beta")
    await u.check({ manual: true })
    expect(u.getStatus().available?.build).toBe(300)
    expect(loadPersisted(e.userData).channel).toBe("beta")
    u.setChannel(null)
    expect(loadPersisted(e.userData).channel).toBeNull()
  })
  it("follows the server's default channel unless told otherwise", async () => {
    const e = await env()
    await e.publish({ channel: "beta", build: 300 })
    const u = e.make()
    expect((await u.check({ manual: true })).available).toBeNull()
    kvStore.set("updates_channel", "beta")
    const status = await u.check({ manual: true })
    expect(status.available?.build).toBe(300)
    expect(status).toMatchObject({ channel: null, serverChannel: "beta" })
  })
  it("refuses everything when no release key is pinned", async () => {
    const e = await env()
    await e.publish()
    const status = await e.make({ publicKeys: [] }).check({ manual: true })
    expect(status.lastCheckResult).toBe("invalid")
    expect(loadPersisted(e.userData).staged).toBeNull()
  })
  it("takes a release published by the real CLI and served by the real handler, ranges and all", async () => {
    const e = await env()
    const bytes = Buffer.from("x".repeat(6000))
    await e.publish({ version: "0.0.115", build: 1 }, bytes)
    // A half-downloaded file left from an earlier run is resumed with Range.
    const stageRoot = join(e.userData, "updates", "staging", "0.0.115-1")
    await (await import("node:fs/promises")).mkdir(stageRoot, { recursive: true })
    await writeFile(join(stageRoot, "Gora.AppImage.part"), bytes.subarray(0, 1000))
    const status = await e.make().check({ manual: true })
    expect(status.phase).toBe("ready")
    expect(e.served.requests.some((r) => r.includes("/updates/desktop-linux-x64/stable/0.0.115-1/Gora.AppImage") && r.includes("bytes=1000-"))).toBe(true)
    expect(await readFile(loadPersisted(e.userData).staged!.payload)).toEqual(bytes)
  })
  it("a release outside the signed server range is refused by the client itself, whatever the server says", async () => {
    const e = await env()
    await e.publish({ minServer: "0.0.114", maxServer: "0.0.200" })
    const base = e.deps()
    // A server that does not filter and claims `available` for a server version the manifest does not allow.
    const status = await e.make({ query: async (p, i) => { const a = (await base.query(p, i)) as Record<string, unknown>; a.serverVersion = "0.0.300"; a.status = "available"; return a } }).check({ manual: true })
    expect(status.lastCheckResult).toBe("server-too-new")
    expect(status.available).toBeNull()
  })
  it("is disabled only outside a packaged app on a supported platform; other installs are notify-only", async () => {
    const e = await env()
    expect(e.make({ isPackaged: false }).disabledReason).toBe("not-packaged")
    expect(e.make({ serverMode: false }).disabledReason).toBeNull()
    expect(e.make({ arch: "arm64" }).disabledReason).toBe("unsupported-platform")
    expect(e.make({ appImagePath: undefined }).disabledReason).toBeNull()
    expect(e.make({ appImagePath: undefined }).getStatus().notifyOnly).toBe(true)
    expect(e.make().getStatus().notifyOnly).toBe(false)
    expect((await e.make({ isPackaged: false }).check({ manual: true })).phase).toBe("disabled")
  })
})

describe("install, health and rollback", () => {
  it("installs on restart, then confirms health on the next start", async () => {
    const e = await env()
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    expect(u.install({ restartNow: true })).toBe(true)
    expect(e.quit).toHaveBeenCalledTimes(1)
    expect(e.spawned[0]![0]).toBe("/bin/sh")
    expect(await readFile(e.app, "utf8")).toBe("new-app-binary-contents")
    expect(await readFile(rollbackPathFor(e.app), "utf8")).toBe("old-app")
    expect(loadPending(e.userData)).toMatchObject({ fromBuild: 100, toBuild: 200, attempts: 0 })

    const next = e.make({ currentBuild: 200 })
    next.start()
    expect(next.getStatus()).toMatchObject({ unconfirmed: true, canRollback: true, rollbackVersion: "0.0.114" })
    next.reportWindowLoaded()
    expect(loadPending(e.userData)).not.toBeNull()
    await new Promise((r) => setTimeout(r, 60))
    expect(next.getStatus().unconfirmed).toBe(false)
    expect(loadPending(e.userData)).toBeNull()
    expect(existsSync(rollbackPathFor(e.app))).toBe(true)
  })
  it("rolls back by itself when the new build's window never loads", async () => {
    const e = await env()
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    u.install({ restartNow: true })
    e.quit.mockClear()
    const next = e.make({ currentBuild: 200, healthTimeoutMs: 30 })
    next.start()
    await new Promise((r) => setTimeout(r, 120))
    expect(e.quit).toHaveBeenCalledTimes(1)
    expect(await readFile(e.app, "utf8")).toBe("old-app")
    expect(loadPersisted(e.userData)).toMatchObject({ blockedBuilds: [200], lastRollbackReason: expect.stringContaining("health") })
    const back = e.make({ currentBuild: 100 })
    expect((await back.check({ manual: true })).lastCheckResult).toBe("blocked")
  })
  it("does not roll back a good build because the server is unreachable, and never blocks it", async () => {
    const e = await env()
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    u.install({ restartNow: true })
    e.quit.mockClear()
    // First start after the install: window loads, the server is down (offline, restarting, VPN off).
    const next = e.make({ currentBuild: 200, healthTimeoutMs: 40, stableMs: 20, query: async () => { throw new Error("ECONNREFUSED") } })
    next.start()
    next.reportWindowLoaded()
    await new Promise((r) => setTimeout(r, 150))
    expect(e.quit).not.toHaveBeenCalled()
    expect(next.getStatus().unconfirmed).toBe(false)
    expect(loadPending(e.userData)).toBeNull()
    expect(loadPersisted(e.userData).blockedBuilds).toEqual([])
    expect(await readFile(e.app, "utf8")).toBe("new-app-binary-contents")
  })
  it("rolls back when the renderer dies right after the install", async () => {
    const e = await env()
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    u.install({ restartNow: true })
    e.quit.mockClear()
    const next = e.make({ currentBuild: 200, stableMs: 1000 })
    next.start()
    next.reportWindowLoaded()
    next.reportRendererGone("clean-exit")
    expect(e.quit).not.toHaveBeenCalled()
    next.reportRendererGone("crashed")
    expect(e.quit).toHaveBeenCalledTimes(1)
    expect(await readFile(e.app, "utf8")).toBe("old-app")
    expect(loadPersisted(e.userData)).toMatchObject({ blockedBuilds: [200], lastRollbackReason: expect.stringContaining("renderer") })
  })
  it("the boot guard rolls back at once after repeated starts without confirmation", async () => {
    const e = await env()
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    u.install({ restartNow: true })
    const exit = vi.fn()
    const guard = () => bootGuard({ userData: e.userData, currentBuild: 200, platform: "linux", execPath: "/opt/gora/gora", appImagePath: e.app, pid: spawnSync("true").pid!, spawnHelper: (c, a) => { spawnSync(c, a) }, exit, log: () => {} })
    expect(guard()).toBe("counted")
    expect(guard()).toBe("counted")
    expect(loadPending(e.userData)?.attempts).toBe(2)
    expect(exit).not.toHaveBeenCalled()
    expect(guard()).toBe("rolling-back")
    expect(exit).toHaveBeenCalledTimes(1)
    expect(await readFile(e.app, "utf8")).toBe("old-app")
    expect(loadPending(e.userData)).toBeNull()
    expect(loadPersisted(e.userData)).toMatchObject({ blockedBuilds: [200] })
  })
  it("the boot guard ignores starts of other builds and refunds attempts on a clean quit", async () => {
    const e = await env()
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    u.install({ restartNow: true })
    const exit = vi.fn()
    const guard = (currentBuild: number) => bootGuard({ userData: e.userData, currentBuild, platform: "linux", execPath: "/x", appImagePath: e.app, pid: 1, spawnHelper: () => {}, exit, log: () => {} })
    expect(guard(100)).toBe("none")
    expect(guard(200)).toBe("counted")
    const next = e.make({ currentBuild: 200, stableMs: 1e9 })
    next.start()
    next.reportWindowLoaded()
    next.onWillQuit()
    expect(loadPending(e.userData)?.attempts).toBe(0)
    expect(existsSync(join(e.userData, "updates", "clean-quit"))).toBe(true)
    guard(200)
    expect(existsSync(join(e.userData, "updates", "clean-quit"))).toBe(false)
  })
  it("reads why the helper rolled back and blocks that build", async () => {
    const e = await env(false)
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    u.install({ restartNow: true })
    await writeFile(join(e.userData, "updates", "helper-rollback-reason"), "the new build exited before it confirmed it was healthy\n")
    const back = e.make({ currentBuild: 100 })
    back.start()
    expect(back.getStatus().lastRollbackReason).toBe("health: the new build exited before it confirmed it was healthy")
    expect(loadPersisted(e.userData).blockedBuilds).toEqual([200])
    expect(existsSync(join(e.userData, "updates", "helper-rollback-reason"))).toBe(false)
  })
  it("installs only after the staged app answers its self-test, and blocks a build that does not", async () => {
    const answer = (text: string) => Buffer.from(`#!/bin/sh\n${text}\n`)
    // good build: writes the handshake the helper expects
    const good = await env()
    await good.publish({}, answer(`printf 'gora-selftest ok 0.0.114+200' > "$GORA_UPDATE_SELFTEST"`))
    const g = good.make({ selfTest: { seconds: 10 } })
    await g.check({ manual: true })
    expect(g.install({ restartNow: true })).toBe(true)
    expect((await readFile(good.app, "utf8"))).toContain("gora-selftest ok")
    expect(existsSync(rollbackPathFor(good.app))).toBe(true)

    // broken build: never answers; the installed app stays, the reason is recorded, the build is blocked
    const bad = await env()
    await bad.publish({}, answer("exit 1"))
    const b = bad.make({ selfTest: { seconds: 10 } })
    await b.check({ manual: true })
    expect(b.install({ restartNow: false })).toBe(true)
    expect(await readFile(bad.app, "utf8")).toBe("old-app")
    expect(existsSync(rollbackPathFor(bad.app))).toBe(false)
    expect(existsSync(`${bad.app}.incoming`)).toBe(false)
    const next = bad.make({ currentBuild: 100 })
    next.start()
    expect(loadPending(bad.userData)).toBeNull()
    expect(loadPersisted(bad.userData).blockedBuilds).toEqual([200])
    expect(next.getStatus().lastRollbackReason).toMatch(/self-test failed/)
    expect((await next.check({ manual: true })).lastCheckResult).toBe("blocked")
  }, 60_000)
  it("notes an install that did not take effect without blocking a build nothing was found wrong with", async () => {
    const e = await env(false)
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    u.install({ restartNow: true })
    const next = e.make({ currentBuild: 100 })
    next.start()
    expect(loadPending(e.userData)).toBeNull()
    expect(next.getStatus().lastError).toMatch(/did not take effect/)
    expect(loadPersisted(e.userData).blockedBuilds).toEqual([])
    expect(loadPersisted(e.userData).failedInstalls).toEqual([200])
    expect((await next.check({ manual: true })).available?.build).toBe(200)
  })
  it("blocks a build whose install fails three times without ever saying why", async () => {
    const e = await env(false)
    await e.publish()
    for (let attempt = 1; attempt <= 3; attempt++) {
      const u = e.make()
      u.start()
      expect(loadPersisted(e.userData).blockedBuilds).toEqual([])
      expect((await u.check({ manual: true })).lastCheckResult).toBe("available")
      expect(u.install({ restartNow: true })).toBe(true)
    }
    const after = e.make()
    after.start()
    expect(loadPersisted(e.userData).failedInstalls).toEqual([200, 200, 200])
    expect(loadPersisted(e.userData).blockedBuilds).toEqual([200])
    expect((await after.check({ manual: true })).lastCheckResult).toBe("blocked")
  })
  it("does not block a build because the app never quit or a step was transient; blocks one the helper refused", async () => {
    for (const [reason, blocked] of [["app-did-not-quit", false], ["transient: could not move the installed app aside", false], ["refused: the new bundle failed codesign verification", true], ["self-test failed: the new build did not answer within 40s", true]] as const) {
      const e = await env(false)
      await e.publish()
      const u = e.make()
      await u.check({ manual: true })
      u.install({ restartNow: true })
      await writeFile(join(e.userData, "updates", "helper-rollback-reason"), `${reason}\n`)
      const back = e.make({ currentBuild: 100 })
      back.start()
      expect(loadPersisted(e.userData).blockedBuilds, reason).toEqual(blocked ? [200] : [])
      expect(back.getStatus().lastError).toContain(reason.split(":").slice(1).join(":").trim() || reason)
    }
  })
  it("a quit that never happens does not wedge the updater or block the build", async () => {
    const e = await env(false)
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    expect(u.install({ restartNow: true })).toBe(true)
    expect(e.quit).toHaveBeenCalledTimes(1)
    expect(u.getStatus().phase).toBe("installing")
    expect(u.install({ restartNow: true })).toBe(false)
    // «Перезапустить» → app.quit() → the before-quit handler cancelled it
    u.reportQuitCancelled()
    expect(u.getStatus()).toMatchObject({ phase: "ready", available: { build: 200 } })
    expect(loadPending(e.userData)).toBeNull()
    expect(existsSync(join(e.userData, "updates", "helper-cancel"))).toBe(true)
    const at = u.getStatus().lastCheckAt
    expect((await u.check({ manual: true })).lastCheckAt).not.toBe(at)
    expect(u.install({ restartNow: true })).toBe(true)
    // the process restarts without ever having swapped: nothing is blocked
    u.reportQuitCancelled()
    const next = e.make({ currentBuild: 100 })
    next.start()
    expect(loadPersisted(e.userData).blockedBuilds).toEqual([])
    expect(loadPersisted(e.userData).staged?.build).toBe(200)
  })
  it("gives the install up by itself when nothing quit in time, and does nothing when no install waits", async () => {
    const e = await env(false)
    await e.publish()
    const u = e.make({ quitTimeoutMs: 40 })
    u.reportQuitCancelled()
    await u.check({ manual: true })
    u.install({ restartNow: true })
    await new Promise((r) => setTimeout(r, 120))
    expect(u.getStatus().phase).toBe("ready")
    expect(loadPending(e.userData)).toBeNull()
    expect(u.install({ restartNow: false })).toBe(true)
  })
  it("a waiting helper stops when the quit is cancelled and does not swap on a later quit", async () => {
    const e = await env(false)
    await e.publish()
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" })
    try {
      const u = e.make({ pid: sleeper.pid! })
      await u.check({ manual: true })
      u.install({ restartNow: false })
      const helper = spawn(e.spawned[0]![0], e.spawned[0]![1], { stdio: "ignore" })
      const done = new Promise<number | null>((r) => helper.on("exit", r))
      await new Promise((r) => setTimeout(r, 700))
      u.reportQuitCancelled()
      expect(await done).toBe(0)
      sleeper.kill()
      await new Promise((r) => setTimeout(r, 200))
      expect(await readFile(e.app, "utf8")).toBe("old-app")
      expect(existsSync(rollbackPathFor(e.app))).toBe(false)
      expect(existsSync(`${e.app}.incoming`)).toBe(false)
    } finally { sleeper.kill() }
  }, 20_000)
  it("a helper whose app never quits writes that down instead of leaving a silent failure", async () => {
    const e = await env()
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" })
    try {
      const reason = join(e.userData, "reason")
      const script = join(e.userData, "h.sh")
      await writeFile(script, buildHelper({ platform: "linux", kind: "install", pid: sleeper.pid!, current: e.app, payload: join(e.userData, "none"), relaunch: false, logPath: join(e.userData, "h.log"), waitSeconds: 1, reasonFile: reason }))
      expect(spawnSync("/bin/sh", [script]).status).toBe(1)
      expect((await readFile(reason, "utf8")).trim()).toBe("app-did-not-quit")
      expect(await readFile(e.app, "utf8")).toBe("old-app")
    } finally { sleeper.kill() }
  }, 20_000)
  it("a refused swap keeps the rollback record of the previous update", async () => {
    const answer = (text: string) => Buffer.from(`#!/bin/sh\n${text}\n`)
    const e = await env()
    await e.publish({}, answer(`printf 'gora-selftest ok 0.0.114+200' > "$GORA_UPDATE_SELFTEST"`))
    const first = e.make({ selfTest: { seconds: 10 } })
    await first.check({ manual: true })
    expect(first.install({ restartNow: true })).toBe(true)
    // build 200 is running; the copy of build 100 is its rollback
    expect(loadPersisted(e.userData).rollback).toMatchObject({ build: 100 })
    const second = e.make({ currentBuild: 200, selfTest: { seconds: 5 } })
    second.start()
    second.reportWindowLoaded()
    await new Promise((r) => setTimeout(r, 50))
    await e.publish({ build: 300 }, answer("exit 1"))
    await second.check({ manual: true })
    expect(second.install({ restartNow: false })).toBe(true)
    // the self-test refused build 300: the installed app is still build 200 and the copy on disk is still build 100's
    expect(await readFile(e.app, "utf8")).toContain("gora-selftest ok 0.0.114+200")
    expect(await readFile(rollbackPathFor(e.app), "utf8")).toBe("old-app")
    expect(loadPersisted(e.userData).rollback).toMatchObject({ build: 200 })
    const next = e.make({ currentBuild: 200 })
    next.start()
    expect(loadPersisted(e.userData).rollback).toMatchObject({ build: 100, path: rollbackPathFor(e.app) })
    expect(loadPersisted(e.userData).blockedBuilds).toEqual([300])
    expect(next.getStatus().canRollback).toBe(true)
  }, 60_000)
  it("installs a staged update on quit without relaunching, only when allowed", async () => {
    const e = await env(false)
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    u.setInstallOnQuit(false)
    u.onWillQuit()
    expect(e.spawned).toHaveLength(0)
    u.setInstallOnQuit(true)
    u.onWillQuit()
    expect(e.spawned).toHaveLength(1)
    expect(e.quit).not.toHaveBeenCalled()
    const script = await readFile(e.spawned[0]![1][0]!, "utf8")
    expect(script).not.toContain("setsid")
    expect(script).toContain("relaunch() { true; }")
    u.onWillQuit()
    expect(e.spawned).toHaveLength(1)
  })
  it("rolls back on request and never offers the rolled-back build again", async () => {
    const e = await env()
    await e.publish()
    const u = e.make()
    await u.check({ manual: true })
    u.install({ restartNow: true })
    const after = e.make({ currentBuild: 200 })
    after.start()
    after.reportWindowLoaded(); after.reportServerConnected()
    e.quit.mockClear()
    expect(after.rollback()).toBe(true)
    expect(e.quit).toHaveBeenCalled()
    expect(await readFile(e.app, "utf8")).toBe("old-app")
    expect(loadPersisted(e.userData).blockedBuilds).toContain(200)
    expect(e.make({ currentBuild: 100 }).rollback()).toBe(false)
  })
  it("cannot install without a staged build", async () => {
    const e = await env()
    expect(e.make().install({ restartNow: true })).toBe(false)
    expect(e.spawned).toHaveLength(0)
  })
  it("clears stale staging after the build it held is running", async () => {
    const e = await env()
    const dir = await tempDir("stale")
    const payload = await writeArtifact(dir, "x", Buffer.from("x"))
    savePersisted(e.userData, { ...loadPersisted(e.userData), staged: { version: "0.0.114", build: 200, notes: { ru: "", en: "" }, dir, payload, sha256: "a".repeat(64), verifiedAt: 1 } })
    const u = e.make({ currentBuild: 200 })
    u.start()
    expect(loadPersisted(e.userData).staged).toBeNull()
    clearPending(e.userData)
    savePending(e.userData, { fromVersion: "x", fromBuild: 1, toVersion: "x", toBuild: 1, installedAt: 0, attempts: 0 })
    expect(loadPending(e.userData)?.toBuild).toBe(1)
  })
})

describe("the server's real answers", () => {
  it("parseAnswer reads every status the server produces, with and without a release", async () => {
    const e = await env()
    const ask = (over: Record<string, unknown> = {}) => serverQuery(e.root, () => e.serverVersion.value)("updates.latest", { product: "desktop-linux-x64", ...over })
    expect(parseAnswer(await ask())).toMatchObject({ status: "none", release: null })
    await e.publish()
    const available = parseAnswer(await ask({ currentVersion: "0.0.114", currentBuild: 100 }))
    expect(available).toMatchObject({ status: "available", channel: "stable", serverVersion: "0.0.114", release: { artifactPath: "/updates/desktop-linux-x64/stable/0.0.114-200/Gora.AppImage" } })
    expect(available.release!.manifestText).toContain('"artifact": "Gora.AppImage"')
    expect(parseAnswer(await ask({ currentVersion: "0.0.114", currentBuild: 200 }))).toMatchObject({ status: "up-to-date" })
    expect(parseAnswer(await ask({ channel: "beta" }))).toMatchObject({ status: "none", release: null })
    e.serverVersion.value = "0.0.100"
    expect(parseAnswer(await ask())).toMatchObject({ status: "blocked" })
    expect(parseAnswer({ status: "unavailable", channel: "stable", serverVersion: "0.0.0", reason: "no-store" })).toMatchObject({ status: "unavailable", release: null })
    expect(() => parseAnswer({ serverVersion: "1.0.0", release: null })).toThrow()
    expect(() => parseAnswer({ status: "available", channel: "stable", serverVersion: "1.0.0", release: { manifestJson: "x" } })).toThrow()
  })
  it("accepts only the signed release directory <version>-<build>, product, channel and file", () => {
    const m = { product: "desktop-mac-arm64", channel: "stable", version: "0.0.114", build: 200, artifact: "Gora.zip" } as const
    expect(artifactPathMatches("/updates/desktop-mac-arm64/stable/0.0.114-200/Gora.zip", m)).toBe(true)
    for (const bad of ["/updates/desktop-mac-arm64/stable/0.0.114/Gora.zip", "/updates/desktop-mac-arm64/stable/0.0.114-201/Gora.zip", "/updates/desktop-mac-arm64/stable/0.0.114-2000/Gora.zip","/releases/desktop-mac-arm64/stable/0.0.114/Gora.zip", "/updates/desktop-win-x64/stable/0.0.114/Gora.zip", "/updates/desktop-mac-arm64/beta/0.0.114/Gora.zip",
      "/updates/desktop-mac-arm64/stable/0.0.115/Gora.zip", "/updates/desktop-mac-arm64/stable/0.0.114/Other.zip", "/updates/desktop-mac-arm64/stable/0.0.114/../x/Gora.zip", "/updates/desktop-mac-arm64/stable/0.0.114/a/Gora.zip"]) {
      expect(artifactPathMatches(bad, m), bad).toBe(false)
    }
  })
})
