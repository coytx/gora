import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import Database from "better-sqlite3"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { migrate } from "drizzle-orm/better-sqlite3/migrator"
import * as schema from "../db/schema"
import { installRuntime } from "../../runtime"
import { createTestRuntime } from "../../runtime/testing"

const fixture = vi.hoisted(() => ({ db: null as any, sqlite: null as any }))
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => "/tmp/gora-lock-test" }, shell: {}, ipcMain: { handle: () => undefined, on: () => undefined }, BrowserWindow: class { static getAllWindows() { return [] } static fromId() { return null } } }))
vi.mock("../db", async () => ({ ...(await vi.importActual<object>("../db")), getDatabase: () => fixture.db, getSqlite: () => fixture.sqlite }))

installRuntime(createTestRuntime({ profileRoot: "/tmp/gora-lock-test", paths: { legacyProfileRoots: [] } }))

const pv = await import("../project-visibility")
const lock = await import("../projects/private-lock")
const { projectsRouter } = await import("../trpc/routers/projects")

let base = ""
const ctxOf = (identity: any, role?: { preset: string }) => ({ identity, getWindow: () => null, ...(role ? { deviceRoleValue: role } : {}) }) as any
const win = ctxOf({ kind: "local-renderer", windowId: 1 })
const phone = ctxOf({ kind: "device", deviceId: "d1" })
const agent = ctxOf({ kind: "agent", tokenId: "t", scopes: ["tasks:read"], projectId: "p-priv" })
const SECRET = "Тайный-Юрист-9000"

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "gora-lock-")))
  fixture.sqlite = new Database(":memory:")
  fixture.db = drizzle(fixture.sqlite, { schema })
  migrate(fixture.db, { migrationsFolder: resolve(process.cwd(), "drizzle") })
  mkdirSync(join(base, "n"), { recursive: true })
  mkdirSync(join(base, "p"), { recursive: true })
  const insert = fixture.sqlite.prepare("INSERT INTO projects (id, name, path, visibility) VALUES (?, ?, ?, ?)")
  insert.run("p-normal", "Normal", join(base, "n"), "normal")
  insert.run("p-priv", SECRET, join(base, "p"), "private")
  fixture.sqlite.prepare("INSERT INTO chats (id, name, project_id, kind) VALUES ('c-priv', 'x', 'p-priv', 'workspace')").run()
  lock.revokeAllUnlocks()
  lock.invalidateLockCache()
  pv.invalidatePrivateProjectsCache()
})
afterEach(() => { fixture.sqlite.close(); rmSync(base, { recursive: true, force: true }) })

const call = (ctx: any) => projectsRouter.createCaller(ctx)

describe("the code", () => {
  it("stores a salted slow hash, never the code, and accepts 4 to 6 digits only", () => {
    expect(() => lock.setPin("123")).toThrow()
    expect(() => lock.setPin("1234567")).toThrow()
    expect(() => lock.setPin("12ab")).toThrow()
    lock.setPin("4821")
    const raw = fixture.sqlite.prepare("SELECT value FROM hub_runtime WHERE key = ?").get(lock.PRIVATE_PIN_KEY).value as string
    expect(raw).not.toContain("4821")
    const stored = JSON.parse(raw)
    expect(stored.salt.length).toBeGreaterThan(10)
    expect(stored.N).toBeGreaterThanOrEqual(16384)
    lock.setPin("4821")
    expect(JSON.parse(fixture.sqlite.prepare("SELECT value FROM hub_runtime WHERE key = ?").get(lock.PRIVATE_PIN_KEY).value).salt).not.toBe(stored.salt)
    expect(lock.verifyPin("4821").ok).toBe(true)
    expect(lock.verifyPin("0000").ok).toBe(false)
  })

  it("counts wrong attempts for the whole server and locks the code out for a growing time", () => {
    lock.setPin("4821")
    const t0 = 1_000_000
    for (let i = 0; i < 2; i++) expect(lock.verifyPin("0000", undefined, t0)).toMatchObject({ ok: false, reason: "wrong", retryAfterSec: 0 })
    expect(lock.verifyPin("0000", undefined, t0)).toMatchObject({ ok: false, reason: "wrong", attemptsLeft: 0, retryAfterSec: 30 })
    // during the lockout even the right code is refused, and does not count
    expect(lock.verifyPin("4821", undefined, t0 + 10_000)).toMatchObject({ ok: false, reason: "locked-out", retryAfterSec: 20 })
    expect(lock.verifyPin("0000", undefined, t0 + 31_000)).toMatchObject({ ok: false, reason: "wrong", retryAfterSec: 60 })
    expect(lock.lockoutMs(30)).toBe(15 * 60_000)
    expect(lock.verifyPin("4821", undefined, t0 + 100_000).ok).toBe(true)
    // a right code clears the count
    expect(lock.verifyPin("0000", undefined, t0 + 200_000)).toMatchObject({ reason: "wrong", retryAfterSec: 0 })
  })
})

describe("what a locked device sees", () => {
  it("nothing is locked until a code exists", async () => {
    expect(pv.viewerOf(win).owner).toBe(true)
    expect((await call(win).list()).map((p) => p.name)).toContain(SECRET)
  })

  it("an owner device without the code sees no private project; unlocking shows it; locking hides it again", async () => {
    lock.setPin("4821")
    for (const ctx of [win, phone]) {
      expect(pv.viewerOf(ctx).owner).toBe(false)
      expect(JSON.stringify(await call(ctx).list())).not.toContain(SECRET)
      expect(await call(ctx).get({ id: "p-priv" })).toBeUndefined()
      expect(pv.canSeeChat(pv.viewerOf(ctx), "c-priv")).toBe(false)
      expect(pv.canSeeProject(pv.viewerOf(ctx), "p-priv")).toBe(false)
      // still the owner for owner-only things
      expect(pv.isOwnerCaller(ctx)).toBe(true)
      expect(pv.isLockedOwner(ctx)).toBe(true)
    }
    expect(await call(win).privateLockUnlock({ pin: "0000" })).toMatchObject({ ok: false, reason: "wrong" })
    expect(await call(win).privateLockUnlock({ pin: "4821" })).toMatchObject({ ok: true })
    expect((await call(win).list()).map((p) => p.name)).toContain(SECRET)
    // the unlock is per device
    expect(JSON.stringify(await call(phone).list())).not.toContain(SECRET)
    await call(win).privateLockLock()
    expect(JSON.stringify(await call(win).list())).not.toContain(SECRET)
  })

  it("the unlock runs out after 15 idle minutes and activity starts the time over", () => {
    lock.setPin("4821")
    const identity = win.identity
    const t0 = 5_000_000
    lock.grantUnlock(identity, t0)
    expect(lock.isIdentityLocked(identity, t0 + 14 * 60_000)).toBe(false)
    expect(lock.touchUnlock(identity, t0 + 14 * 60_000)).toBe(t0 + 29 * 60_000)
    expect(lock.isIdentityLocked(identity, t0 + 28 * 60_000)).toBe(false)
    expect(lock.isIdentityLocked(identity, t0 + 30 * 60_000)).toBe(true)
    expect(lock.touchUnlock(identity, t0 + 40 * 60_000)).toBeNull()
  })

  it("agents inside a private project are not affected by the lock", () => {
    lock.setPin("4821")
    const see = pv.projectVisibilityFor(pv.viewerOf(agent))
    expect(see("p-priv")).toBe(true)
    expect(lock.isIdentityLocked(agent.identity)).toBe(false)
  })

  it("a locked device still sees its pinned private projects by name only and the count of hidden questions", async () => {
    lock.setPin("4821")
    await call(win).privateLockUnlock({ pin: "4821" })
    await call(win).setPinned({ id: "p-priv", pinned: true })
    await call(win).privateLockLock()
    expect(await call(win).pinned()).toEqual({ ids: [] })
    expect(await call(win).privateLockedPinned()).toEqual([{ id: "p-priv", name: SECRET }])
    await call(win).privateLockUnlock({ pin: "4821" })
    expect(await call(win).privateLockedPinned()).toEqual([])
    expect((await call(win).pinned()).ids).toEqual(["p-priv"])
  })
})

describe("setup, change and reset", () => {
  it("setup works once, change needs the current code, reset removes it", async () => {
    expect(await call(win).privateLockStatus()).toMatchObject({ configured: false, locked: false, hasPrivate: true })
    expect(await call(win).privateLockSetup({ pin: "123456" })).toMatchObject({ ok: true })
    expect(await call(win).privateLockSetup({ pin: "999999" })).toMatchObject({ ok: false, reason: "exists" })
    expect(await call(win).privateLockStatus()).toMatchObject({ configured: true, locked: false })
    expect(await call(win).privateLockChange({ current: "000000", next: "7777" })).toMatchObject({ ok: false, reason: "wrong" })
    expect(await call(win).privateLockChange({ current: "123456", next: "7777" })).toMatchObject({ ok: true })
    await call(win).privateLockLock()
    expect(await call(win).privateLockUnlock({ pin: "123456" })).toMatchObject({ ok: false })
    expect(await call(win).privateLockUnlock({ pin: "7777" })).toMatchObject({ ok: true })
    await call(win).privateLockReset({ confirm: true })
    expect(await call(win).privateLockStatus()).toMatchObject({ configured: false, locked: false })
    await expect(call(phone).privateLockSetup({ pin: "12" })).rejects.toThrow()
  })

  it("a non-owner cannot set, unlock or reset", async () => {
    const viewer = ctxOf({ kind: "device", deviceId: "d2" }, { preset: "viewer" })
    await expect(call(viewer).privateLockSetup({ pin: "1234" })).rejects.toThrow()
    await expect(call(viewer).privateLockReset({ confirm: true })).rejects.toThrow()
    expect(await call(viewer).privateLockStatus()).toMatchObject({ owner: false, locked: true, hasPrivate: false })
  })
})

describe("reset from a remote device", () => {
  it("an owner phone, locked or not, cannot reset the code", async () => {
    lock.setPin("4821")
    await expect(call(phone).privateLockReset({ confirm: true })).rejects.toThrow()
    expect(await call(phone).privateLockStatus()).toMatchObject({ configured: true, locked: true })
    await call(phone).privateLockUnlock({ pin: "4821" })
    await expect(call(phone).privateLockReset({ confirm: true })).rejects.toThrow()
    expect(lock.isPinConfigured()).toBe(true)
  })
})

describe("the sidebar order", () => {
  it("keeps the sort and the dragged order, drops unknown projects and hides private ones from non-owners", async () => {
    expect(await call(win).sidebarOrder()).toEqual({ sort: "activity", ids: [] })
    expect(await call(win).setSidebarOrder({ sort: "manual", ids: ["p-priv", "nope", "p-normal", "p-priv"] })).toEqual({ sort: "manual", ids: ["p-priv", "p-normal"] })
    expect(await call(win).setSidebarOrder({ sort: "recent" })).toEqual({ sort: "recent", ids: ["p-priv", "p-normal"] })
    const viewer = ctxOf({ kind: "device", deviceId: "d2" }, { preset: "viewer" })
    expect(await call(viewer).sidebarOrder()).toEqual({ sort: "recent", ids: ["p-normal"] })
  })
})
