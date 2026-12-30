/**
 * Input checks that apply to every caller (git option injection, a worktree
 * config target leaving its project), the reminder rule for restricted
 * devices (a scheduled agent prompt, new or stored, needs chats in full) and
 * the asset metadata a restricted device sees (only the areas its role reads).
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TRPCError } from "@trpc/server"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DEVICE_AREAS, DEVICE_ROLE_FORBIDDEN, type AreaAccess, type DeviceArea, type DeviceRole } from "../../../shared/device-roles"
import { createLocalRendererContext, router } from "../trpc"
import { createStatusRouter } from "../git/status"
import { worktreeConfigRouter } from "../trpc/routers/worktree-config"
import { remindersRouter } from "../trpc/routers/reminders"
import { assetsRouter } from "../trpc/routers/assets"
import { getAssetStore } from "../assets/service"
import { installRuntime } from "../../runtime"
import { createTestRuntime } from "../../runtime/testing"
import { chats, closeDatabase, getDatabase, initDatabase, projects } from "../db"

let profileRoot: string
beforeAll(() => {
  profileRoot = mkdtempSync(join(tmpdir(), "gora-device-guards-"))
  installRuntime(createTestRuntime({ profileRoot }))
  if (process.versions.electron) initDatabase()
})
afterAll(() => {
  closeDatabase()
  if (profileRoot) rmSync(profileRoot, { recursive: true, force: true })
})

const app = router({ changes: createStatusRouter(), worktreeConfig: worktreeConfigRouter, reminders: remindersRouter, assets: assetsRouter })
const local = app.createCaller(createLocalRendererContext({ getWindow: () => null, windowId: 1 }))
const device = (role: DeviceRole) => app.createCaller({ identity: { kind: "device", deviceId: "device-1" }, getWindow: () => null, deviceRole: () => role })

const areas = (overrides: Partial<Record<DeviceArea, AreaAccess>>): Record<DeviceArea, AreaAccess> =>
  ({ ...Object.fromEntries(DEVICE_AREAS.map((area) => [area, "none"])), ...overrides }) as Record<DeviceArea, AreaAccess>
const custom = (overrides: Partial<Record<DeviceArea, AreaAccess>>): DeviceRole => ({ preset: "custom", permissions: { areas: areas(overrides), fileScope: "projects" } })

async function refusal(promise: Promise<unknown>): Promise<TRPCError> {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(TRPCError)
  return error as TRPCError
}

describe("commit ids", () => {
  it.each(["--output=/tmp/x", "-p", "HEAD", "abc", "deadbeef^", "a".repeat(65), "1234 5678", ""])("refuses %j before git runs", async (commitHash) => {
    expect((await refusal(local.changes.getCommitFiles({ worktreePath: "/nowhere", commitHash }))).code).toBe("BAD_REQUEST")
    expect((await refusal(local.changes.getCommitFileDiff({ worktreePath: "/nowhere", commitHash, filePath: "a.txt" }))).code).toBe("BAD_REQUEST")
  })

  it("accepts a hex id (then the worktree check decides)", async () => {
    const error = await refusal(local.changes.getCommitFiles({ worktreePath: "/nowhere", commitHash: "a6f8b4c" }))
    expect(error.code).not.toBe("BAD_REQUEST")
  })
})

describe("worktreeConfig.save", () => {
  it.each(["../outside.json", "a/../../b.json", "..\\x.json", ".."])("refuses the relative target %j for every caller", async (target) => {
    expect((await refusal(local.worktreeConfig.save({ projectId: "p", config: {}, target }))).code).toBe("BAD_REQUEST")
  })
})

describe("reminders with an agent prompt", () => {
  const prompt = { title: "Check", dueAt: Date.now() + 60_000, agentPrompt: "Run the report" }

  it("refuses a restricted device whose role does not open chats in full", async () => {
    const readOnly = await refusal(device(custom({ hub: "full", personal: "full", chats: "read" })).reminders.create(prompt))
    expect(readOnly.code).toBe("FORBIDDEN")
    expect((readOnly.cause as { procedureErrorData?: unknown }).procedureErrorData).toMatchObject({ cause: DEVICE_ROLE_FORBIDDEN, reason: "read-only", area: "chats" })
    const none = await refusal(device(custom({ hub: "full", personal: "full" })).reminders.update({ id: "r1", agentPrompt: "Run" }))
    expect((none.cause as { procedureErrorData?: unknown }).procedureErrorData).toMatchObject({ cause: DEVICE_ROLE_FORBIDDEN, reason: "area", area: "chats" })
  })

  it("lets plain reminders, roles with chats in full and the owner through", async () => {
    const callers = [
      device(custom({ hub: "full", personal: "full", chats: "read" })).reminders.create({ ...prompt, agentPrompt: null }),
      device(custom({ hub: "full", personal: "full", chats: "full" })).reminders.create(prompt),
      device({ preset: "owner" }).reminders.create(prompt),
      local.reminders.create(prompt),
    ]
    for (const call of callers) {
      // Without a profile database the service itself may fail; the role check must not.
      const error = await call.then(() => null, (caught: unknown) => caught)
      const data = (error as { cause?: { procedureErrorData?: { cause?: string } } } | null)?.cause?.procedureErrorData
      expect(data?.cause).not.toBe(DEVICE_ROLE_FORBIDDEN)
    }
  })
})

const forbiddenData = (error: TRPCError) => (error.cause as { procedureErrorData?: unknown } | undefined)?.procedureErrorData

describe.skipIf(!process.versions.electron)("reminders that already are scheduled tasks", () => {
  const due = () => Date.now() + 60_000
  const readOnlyChats = custom({ hub: "full", personal: "full", chats: "read" })
  const noChats = custom({ hub: "full", personal: "full" })

  it("refuses a restricted device without chats in full every change to a stored agent prompt", async () => {
    for (const role of [readOnlyChats, noChats]) {
      const task = await local.reminders.create({ title: "Report", dueAt: due(), agentPrompt: "Run the report" })
      const attempts = [
        () => device(role).reminders.update({ id: task.id, title: "Renamed" }),
        () => device(role).reminders.update({ id: task.id, agentPrompt: null }),
        () => device(role).reminders.snooze({ id: task.id, minutes: 10 }),
        () => device(role).reminders.complete({ id: task.id }),
        () => device(role).reminders.reopen({ id: task.id }),
        () => device(role).reminders.delete({ id: task.id }),
      ]
      for (const attempt of attempts) {
        const error = await refusal(attempt())
        expect(error.code).toBe("FORBIDDEN")
        expect(forbiddenData(error)).toMatchObject({ cause: DEVICE_ROLE_FORBIDDEN, area: "chats", reason: role === readOnlyChats ? "read-only" : "area" })
      }
      // Nothing changed.
      expect(await local.reminders.get({ id: task.id })).toMatchObject({ title: "Report", agentPrompt: "Run the report", status: "open" })
    }
  })

  it("lets plain reminders, roles with chats in full and the owner through", async () => {
    const plain = await local.reminders.create({ title: "Call", dueAt: due() })
    await expect(device(readOnlyChats).reminders.update({ id: plain.id, title: "Call back" })).resolves.toMatchObject({ title: "Call back" })
    await device(readOnlyChats).reminders.snooze({ id: plain.id, minutes: 5 })
    await device(readOnlyChats).reminders.complete({ id: plain.id })
    await device(readOnlyChats).reminders.reopen({ id: plain.id })
    await expect(device(readOnlyChats).reminders.delete({ id: plain.id })).resolves.toMatchObject({ deleted: true })
    // A missing reminder is the service's NOT_FOUND, not a role refusal.
    expect((await refusal(device(readOnlyChats).reminders.complete({ id: "no-such-reminder" }))).code).toBe("NOT_FOUND")

    for (const caller of [device(custom({ hub: "full", personal: "full", chats: "full" })), device({ preset: "owner" }), local]) {
      const task = await local.reminders.create({ title: "Report", dueAt: due(), agentPrompt: "Run the report" })
      await expect(caller.reminders.update({ id: task.id, title: "Weekly report" })).resolves.toMatchObject({ title: "Weekly report" })
      await expect(caller.reminders.delete({ id: task.id })).resolves.toMatchObject({ deleted: true })
    }
  })
})

describe.skipIf(!process.versions.electron)("assets for a restricted device", () => {
  const ids: Record<string, string> = {}
  beforeAll(() => {
    const store = getAssetStore()
    const owners: Array<[string, string, string | null]> = [
      ["diary", "diary-attachment", "diary-entry"],
      ["space", "space-source", "space"],
      ["person", "person-photo", "person"],
      ["chat", "chat-image", "chat"],
      ["project", "project-icon", "project"],
      ["upload", "file-upload", "file-manager"],
      ["none", "misc", null],
      ["mystery", "misc", "mystery-owner"],
    ]
    for (const [name, kind, ownerType] of owners) {
      ids[name] = store.createFromBufferSync({ kind, ownerType, ownerId: `${name}-1`, name: `${name}.bin`, mime: "application/octet-stream", data: Buffer.from(name) }).id
    }
  })

  const listed = async (caller: { assets: { list: (input?: Record<string, unknown>) => Promise<Array<{ id: string }>> } }, input?: Record<string, unknown>) => {
    const rows = await caller.assets.list(input)
    return Object.entries(ids).filter(([, id]) => rows.some((row) => row.id === id)).map(([name]) => name).sort()
  }

  it("lists only assets of the areas its role reads", async () => {
    expect(await listed(device(custom({ chats: "read" })))).toEqual(["chat"])
    expect(await listed(device(custom({ hub: "read", files: "full" })))).toEqual(["diary", "person", "space", "upload"])
    expect(await listed(device({ preset: "projects" }))).toEqual(["chat", "project", "upload"])
    expect(await listed(device({ preset: "viewer" }))).toEqual(["chat", "diary", "person", "project", "space", "upload"])
    // A filter for an owner type its role does not read comes back empty.
    expect(await listed(device(custom({ chats: "read" })), { ownerType: "diary-entry" })).toEqual([])
  })

  it("leaves unknown owner types to the owner", async () => {
    const all = ["chat", "diary", "mystery", "none", "person", "project", "space", "upload"]
    expect(await listed(device({ preset: "owner" }))).toEqual(all)
    expect(await listed(local)).toEqual(all)
    expect(await listed(device(custom({ chats: "full", projects: "full", hub: "full", personal: "full", files: "full" })))).not.toContain("mystery")
  })

  it("applies project visibility: a member reaches only the files of projects shared with everyone", async () => {
    const db = getDatabase()
    db.insert(projects).values([{ id: "p-open", name: "open", path: "/tmp/p-open", access: "all" }, { id: "p-own", name: "own", path: "/tmp/p-own" }]).run()
    db.insert(chats).values([{ id: "c-open", projectId: "p-open" }, { id: "c-own", projectId: "p-own" }]).run()
    const make = (ownerType: string, ownerId: string) =>
      getAssetStore().createFromBufferSync({ kind: "chat-file", ownerType, ownerId, name: `${ownerId}.txt`, mime: "text/plain", data: Buffer.from(ownerId) }).id
    const [open, own, pool] = [make("chat", "c-open"), make("chat", "c-own"), make("chat-upload", "composer")]
    const role: DeviceRole = { ...custom({ chats: "full", files: "full" }), bound: "member", memberId: "m1" }
    const member = app.createCaller({ identity: { kind: "device", deviceId: "device-2" }, getWindow: () => null, deviceRole: () => role, deviceMember: () => ({ id: "m1", role: "member" }) })
    expect((await member.assets.list({ kind: "chat-file" })).map((row) => row.id)).toEqual([open])
    await expect(member.assets.get({ id: own })).resolves.toBeNull()
    await expect(member.assets.get({ id: pool })).resolves.toMatchObject({ id: pool }) // a picture in a chat it reads
    await expect(member.assets.remove({ id: own })).resolves.toEqual({ removed: false })
    await expect(device({ preset: "owner" }).assets.get({ id: own })).resolves.toMatchObject({ id: own })
  })

  it("answers get by id with the same rule", async () => {
    const chatsOnly = device(custom({ chats: "read" }))
    await expect(chatsOnly.assets.get({ id: ids.chat! })).resolves.toMatchObject({ id: ids.chat })
    await expect(chatsOnly.assets.get({ id: ids.diary! })).resolves.toBeNull()
    await expect(chatsOnly.assets.get({ id: ids.none! })).resolves.toBeNull()
    await expect(device({ preset: "owner" }).assets.get({ id: ids.diary! })).resolves.toMatchObject({ id: ids.diary })
    await expect(local.assets.get({ id: ids.mystery! })).resolves.toMatchObject({ id: ids.mystery })
  })
})
