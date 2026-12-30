/**
 * Members, invitations and the join flow (design §5): hash-only codes of at least 128 bits, exchange for a short
 * pairing code with per-source limits, the device that joins belongs to the invited member, disabling a person
 * switches off everything of theirs, and the licence counter reminds without blocking.
 */
import Database from "better-sqlite3"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { migrateDatabase } from "../../main/lib/db/migrate"
import { decideDeviceHttpPath, decideDeviceProcedure, permissionsOf } from "../../shared/device-roles"
import { DEVICE_PROCEDURE_AREAS } from "../../shared/device-role-map"
import { encodeInviteLink, FREE_STAFF_LIMIT, inviteCodeBits, licenseCount, parseInviteLink } from "../../shared/members"
import { DeviceRegistry } from "../auth"
import { BootstrapCodeIssuer, createBootstrapHandler } from "../bootstrap"
import { createInviteExchangeHandler } from "../invites"
import { INVITE_EXCHANGE_MAX_FAILURES, MemberError, MemberStore } from "../members"
import { PAIR_SECRET_HEADER, PairCodeIssuer } from "../pairing"

let sqlite: Database.Database
let now = 1_800_000_000_000
let registry: DeviceRegistry
let store: MemberStore
let ownerId: string
const spies = { revokeDevice: vi.fn(), removeKeys: vi.fn(), stopTasks: vi.fn(() => 2), handoverScheduled: vi.fn(() => 3), audit: vi.fn() }
const dirs: string[] = []
const servers: Server[] = []

beforeEach(() => {
  sqlite = new Database(":memory:")
  migrateDatabase(sqlite)
  now = 1_800_000_000_000
  for (const spy of Object.values(spies)) spy.mockClear()
  registry = new DeviceRegistry({ sqlite, now: () => now })
  store = new MemberStore({
    sqlite,
    now: () => now,
    effects: { ...spies, revokeDevice: (id) => { spies.revokeDevice(id); registry.revoke(id) }, invalidateRoles: () => registry.invalidateRoles() },
  })
  sqlite.prepare("UPDATE members SET name = 'Иван', name_source = 'user' WHERE role = 'owner'").run()
  ownerId = store.owner()!.id
})

afterEach(async () => {
  sqlite.close()
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const serve = async (handler: (req: never, res: never) => Promise<void>): Promise<string> => {
  const server = createServer((req, res) => { void handler(req as never, res as never) })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function joinHarness() {
  const dir = mkdtempSync(join(tmpdir(), "gora-invite-"))
  dirs.push(dir)
  const issuer = new BootstrapCodeIssuer({ file: join(dir, "bootstrap-code"), log: () => {}, now: () => now })
  const pairCodes = new PairCodeIssuer({ now: () => now })
  const bootstrapHandler = createBootstrapHandler({ issuer, registry, members: store, serverInfo: () => ({ serverId: "s1", profileId: "p1", protocolVersion: 1 }), log: () => {} })
  const exchangeHandler = createInviteExchangeHandler({ members: store, issuer, pairCodes, serverInfo: () => ({ serverId: "s1" }), secret: "shh", isLoopback: () => true })
  return { issuer, pairCodes, bootstrapHandler, exchangeHandler }
}

const exchange = (url: string, inviteCode: string, source = "203.0.113.9", secret = "shh") =>
  fetch(`${url}/internal/invite/exchange`, { method: "POST", headers: { "content-type": "application/json", [PAIR_SECRET_HEADER]: secret }, body: JSON.stringify({ inviteCode, source }) })

describe("invite link", () => {
  const payload = { host: "203.0.113.10", sshPort: 22, hostFingerprint: "SHA256:abc", code: "A".repeat(43), inviter: "Иван", title: "Студия Гора" }
  it("round-trips, carries no role, and rejects anything else", () => {
    const link = encodeInviteLink(payload)
    expect(link.startsWith("gora-invite:")).toBe(true)
    expect(parseInviteLink(link)).toEqual(payload)
    expect(parseInviteLink(`  ${link}\n`)).toEqual(payload)
    expect(JSON.stringify(parseInviteLink(link))).not.toMatch(/role/i)
    for (const bad of ["", "gora-pair:xyz", "gora-invite:", "gora-invite:%%%", encodeInviteLink({ ...payload, code: "short" }), encodeInviteLink({ ...payload, sshPort: 0 }), encodeInviteLink({ ...payload, host: "" })]) {
      expect(parseInviteLink(bad), bad).toBeNull()
    }
  })
})

describe("invitations", () => {
  it("creates a 256-bit code, stores only its hash, expires on time and revokes", () => {
    const created = store.createInvite({ name: "Анна", role: "member", ttlDays: 3, createdBy: ownerId })
    expect(inviteCodeBits(created.code)).toBeGreaterThanOrEqual(128)
    expect(Buffer.from(created.code, "base64url").length).toBe(32)
    expect(JSON.stringify(sqlite.prepare("SELECT * FROM invites").all())).not.toContain(created.code)
    expect(created.member).toMatchObject({ name: "Анна", role: "member", status: "invited" })
    expect(created.invite.expiresAt).toBe(now + 3 * 86_400_000)
    expect(store.pendingInvites()).toHaveLength(1)
    expect(JSON.stringify(store.pendingInvites())).not.toContain(created.code)
    // A new invite for the same person replaces the old one.
    const second = store.createInvite({ name: "ignored", role: "member", memberId: created.member.id, createdBy: ownerId })
    expect(store.pendingInvites()).toHaveLength(1)
    expect(() => store.exchange(created.code, "src")).toThrowError(MemberError)
    expect(store.revokeInvite(second.invite.id)).toBe(true)
    expect(() => store.exchange(second.code, "src")).toThrowError(MemberError)
    expect(store.pendingInvites()).toHaveLength(0)
  })

  it("answers every wrong, used, revoked or expired code the same", () => {
    const created = store.createInvite({ name: "Анна", role: "member", ttlDays: 1, createdBy: ownerId })
    const reasons = new Set<string>()
    for (const attempt of [() => store.exchange("x".repeat(43), "a"), () => store.exchange("short", "a"), () => store.exchange(undefined, "a"), () => store.exchange(created.code.slice(0, -1) + (created.code.endsWith("A") ? "E" : "A"), "a")]) {
      try { attempt() } catch (error) { reasons.add((error as MemberError).code) }
    }
    expect([...reasons]).toEqual(["invite-invalid"])
    expect(store.exchange(created.code, "a").member.name).toBe("Анна")
    expect(() => store.exchange(created.code, "a")).toThrowError(expect.objectContaining({ code: "invite-invalid" }))
    const expiring = store.createInvite({ name: "Борис", role: "observer", ttlDays: 1, createdBy: ownerId })
    now += 86_400_001
    expect(() => store.exchange(expiring.code, "a")).toThrowError(expect.objectContaining({ code: "invite-invalid" }))
  })

  it("limits failures per source: ten wrong codes lock that source only, and no global lock exists", () => {
    const created = store.createInvite({ name: "Анна", role: "member", createdBy: ownerId })
    for (let i = 0; i < INVITE_EXCHANGE_MAX_FAILURES; i += 1) expect(() => store.exchange("y".repeat(43), "attacker")).toThrowError(expect.objectContaining({ code: "invite-invalid" }))
    expect(() => store.exchange(created.code, "attacker")).toThrowError(expect.objectContaining({ code: "locked" }))
    expect(store.lockedFor("attacker")).toBeGreaterThan(0)
    // Somebody else, with the real code, is not affected by the attacker's failures.
    expect(store.exchange(created.code, "anna-home").member.name).toBe("Анна")
    // The lock ends with the window.
    now += 5 * 60_000 + 1
    expect(store.lockedFor("attacker")).toBe(0)
  })

  it("joins over HTTP: invite -> short pairing code + bootstrap code -> a device of that member, restricted by the member's role", async () => {
    const { bootstrapHandler, exchangeHandler, pairCodes } = joinHarness()
    const exchangeUrl = await serve(exchangeHandler)
    const bootstrapUrl = await serve(bootstrapHandler)
    const created = store.createInvite({ name: "Анна", role: "member", createdBy: ownerId })

    expect((await exchange(exchangeUrl, created.code, "src", "wrong")).status).toBe(401)
    expect((await exchange(exchangeUrl, "z".repeat(43))).status).toBe(401)
    const response = await exchange(exchangeUrl, created.code)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { ok: boolean; bootstrapCode: string; pairCode: string; memberName: string; serverId: string }
    expect(body).toMatchObject({ ok: true, memberName: "Анна", serverId: "s1" })
    // The short pairing code is the ordinary one the enrolment helper consumes; the invite code itself is spent.
    expect(pairCodes.redeem(body.pairCode)).toBe("ok")
    expect((await exchange(exchangeUrl, created.code)).status).toBe(401)
    expect(store.getInvite(created.invite.id)!.status).toBe("exchanged")

    const joined = await fetch(`${bootstrapUrl}/bootstrap`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: body.bootstrapCode, deviceLabel: "Anna's Windows", platform: "windows" }) })
    expect(joined.status).toBe(201)
    const device = (await joined.json()) as { deviceId: string; token: string }
    expect(store.getInvite(created.invite.id)).toMatchObject({ status: "used" })
    expect(store.get(created.member.id)).toMatchObject({ status: "active" })
    expect(registry.memberOf(device.deviceId)).toEqual({ id: created.member.id, role: "member" })
    // The device holds no restriction of its own, and the member's role closes the owner's areas.
    const role = registry.roleOf(device.deviceId)!
    expect(permissionsOf(role).areas).toMatchObject({ chats: "full", projects: "full", files: "full", terminal: "none", personal: "none", team: "none", hub: "none", settings: "none", devices: "none", mac: "none", vault: "none" })
    expect(decideDeviceProcedure(role, DEVICE_PROCEDURE_AREAS["runtime.team.overview"]).allowed).toBe(false)
    expect(decideDeviceProcedure(role, DEVICE_PROCEDURE_AREAS["projects.list"]).allowed).toBe(true)
    expect(registry.authenticate(device.token)?.id).toBe(device.deviceId)
    // The non-tRPC paths of the transport judge the authenticated record's role: it is the member's, not the device's bare restriction.
    const authenticated = registry.authenticate(device.token)!
    expect(authenticated.role).toEqual(role)
    for (const prefix of ["/vault-objects", "/executor"]) expect(decideDeviceHttpPath(authenticated.role, prefix, "GET").allowed, prefix).toBe(false)
    expect(decideDeviceHttpPath(authenticated.role, "/voice/clones", "POST").allowed).toBe(false)
    expect(decideDeviceHttpPath(authenticated.role, "/files", "GET").allowed).toBe(true)
    // The owner ticks «terminal» and the open connection's next call sees it: the role cache is dropped.
    store.update(created.member.id, { terminalEnabled: true }, ownerId)
    expect(permissionsOf(registry.roleOf(device.deviceId)!).areas.terminal).toBe("full")
  })

  it("an ordinary bootstrap code still pairs an owner device, linked to the owner and unrestricted", async () => {
    const { bootstrapHandler, issuer } = joinHarness()
    const bootstrapUrl = await serve(bootstrapHandler)
    const { code } = issuer.issueInBand()
    const response = await fetch(`${bootstrapUrl}/bootstrap`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, deviceLabel: "Owner phone", platform: "android" }) })
    const device = (await response.json()) as { deviceId: string }
    expect(registry.memberOf(device.deviceId)).toEqual({ id: ownerId, role: "owner" })
    expect(registry.roleOf(device.deviceId)).toEqual({ preset: "owner" })
  })

  it("stops at the device limit", async () => {
    const created = store.createInvite({ name: "Анна", role: "member", deviceLimit: 1, createdBy: ownerId })
    registry.create({ label: "first", platform: "darwin", memberId: created.member.id })
    expect(() => store.exchange(created.code, "src")).toThrowError(expect.objectContaining({ code: "invite-limit" }))
  })

  it("refuses the exchange endpoint without the shared secret configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gora-invite-"))
    dirs.push(dir)
    const handler = createInviteExchangeHandler({ members: store, issuer: new BootstrapCodeIssuer({ file: join(dir, "b"), log: () => {} }), pairCodes: new PairCodeIssuer(), serverInfo: () => ({ serverId: "s" }), secret: "", isLoopback: () => true })
    expect((await exchange(await serve(handler), "x".repeat(43))).status).toBe(503)
  })
})

describe("members", () => {
  const addActive = (name: string, role: "member" | "observer" = "member") => {
    const created = store.createInvite({ name, role, createdBy: ownerId })
    sqlite.prepare("UPDATE members SET status = 'active' WHERE id = ?").run(created.member.id)
    return created.member
  }

  it("disables a person: devices revoked, keys removed, Telegram unlinked, invites revoked, tasks stopped, schedule handed over", () => {
    const anna = addActive("Анна")
    const d1 = registry.create({ label: "Laptop", platform: "darwin", memberId: anna.id })
    const d2 = registry.create({ label: "Phone", platform: "android", memberId: anna.id })
    sqlite.prepare("INSERT INTO telegram_users (user_id, display_name, role, paired_at, member_id) VALUES ('9', 'Анна', 'member', 1, ?)").run(anna.id)
    store.createInvite({ name: "x", role: "member", memberId: anna.id, createdBy: ownerId })
    const summary = store.disable(anna.id, { handover: "pause", actorMemberId: ownerId })
    expect(summary).toMatchObject({ devicesRevoked: 2, telegramUnlinked: 1, invitesRevoked: 1, tasksStopped: 2, scheduledMoved: 3, handover: "pause" })
    expect(spies.revokeDevice.mock.calls.map((call) => call[0]).sort()).toEqual([d1.device.id, d2.device.id].sort())
    expect(spies.removeKeys).toHaveBeenCalledWith(anna.id, expect.arrayContaining([d1.device.id, d2.device.id]))
    expect(spies.handoverScheduled).toHaveBeenCalledWith(anna.id, "pause", ownerId)
    expect(registry.roleOf(d1.device.id)).toBeNull()
    expect(registry.authenticate(d1.token)).toBeNull()
    expect(sqlite.prepare("SELECT revoked_at FROM telegram_users WHERE user_id = '9'").get()).toEqual({ revoked_at: now })
    expect(store.get(anna.id)).toMatchObject({ status: "disabled", disabledAt: now })
    expect(spies.audit).toHaveBeenCalledWith("member-disabled", anna.id, expect.objectContaining({ devicesRevoked: 2 }), ownerId)
    // Back only through a new invite.
    expect(store.enable(anna.id, ownerId).status).toBe("invited")
    expect(registry.roleOf(d1.device.id)).toBeNull()
  })

  it("closes a disabled member's devices even when the revoke call never reached the registry", () => {
    const anna = addActive("Анна")
    const device = registry.create({ label: "Laptop", platform: "darwin", memberId: anna.id })
    expect(registry.roleOf(device.device.id)).not.toBeNull()
    sqlite.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(anna.id)
    registry.invalidateRoles()
    expect(registry.roleOf(device.device.id)).toBeNull()
    expect(registry.authenticate(device.token)).toBeNull()
  })

  it("never disables or demotes the last owner, and never makes an owner from a page", () => {
    expect(() => store.disable(ownerId, { handover: "owner", actorMemberId: ownerId })).toThrowError(expect.objectContaining({ code: "last-owner" }))
    expect(() => store.update(ownerId, { role: "member" }, ownerId)).toThrowError(expect.objectContaining({ code: "last-owner" }))
    const anna = addActive("Анна")
    expect(() => store.update(anna.id, { role: "owner" }, ownerId)).toThrowError(expect.objectContaining({ code: "owner-protected" }))
    expect(() => store.update(anna.id, { name: "  " }, ownerId)).toThrowError(expect.objectContaining({ code: "invalid-name" }))
    expect(store.update(anna.id, { role: "observer", name: "Анна К." }, ownerId)).toMatchObject({ role: "observer", name: "Анна К." })
    expect(() => store.createInvite({ name: "Z", role: "owner" as never, createdBy: ownerId })).toThrowError(expect.objectContaining({ code: "invalid-role" }))
  })

  it("shares a project with every member or only the owner", () => {
    sqlite.prepare("INSERT INTO projects (id, name, path) VALUES ('p1', 'Shop', '/p/shop')").run()
    expect(store.projectAccessList()).toEqual([{ id: "p1", name: "Shop", access: "owner", visibility: "normal" }])
    store.setProjectAccess("p1", "all")
    expect(store.projectAccessList()[0]!.access).toBe("all")
    expect(() => store.setProjectAccess("nope", "all")).toThrowError(expect.objectContaining({ code: "unknown-project" }))
  })

  it("counts the licence: from the sixth person a notice, nothing blocked, invited and disabled do not count", () => {
    expect(store.license()).toEqual({ staff: 1, free: FREE_STAFF_LIMIT, overLimit: false })
    const people = ["a", "b", "c", "d"].map((name) => addActive(name))
    expect(store.license()).toEqual({ staff: 5, free: 5, overLimit: false })
    store.createInvite({ name: "waiting", role: "member", createdBy: ownerId }) // invited: not counted
    expect(store.license().staff).toBe(5)
    const sixth = addActive("sixth", "observer") // observers count
    expect(store.license()).toEqual({ staff: 6, free: 5, overLimit: true })
    store.disable(sixth.id, { handover: "owner", actorMemberId: ownerId })
    expect(store.license().overLimit).toBe(false)
    expect(people).toHaveLength(4)
    expect(licenseCount([{ status: "active", kind: "guest" }, { status: "active", kind: "staff" }])).toEqual({ staff: 1, free: 5, overLimit: false })
  })
})
