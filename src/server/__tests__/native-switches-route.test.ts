/** `runtime.native.*`: the owner reads and sets which features `gora-core` does; nobody else. */
import Database from "better-sqlite3"
import { describe, expect, it, vi } from "vitest"

const db = new Database(":memory:")
db.exec("CREATE TABLE hub_runtime (key text PRIMARY KEY, value text)")
vi.mock("../../main/lib/db", () => ({ getSqlite: () => db, isDatabaseOpen: () => true }))

import { createHeadlessContext, router, type Context } from "../../main/lib/trpc"
import { createRuntimeRouter } from "../runtime-router"

const runtime = router({ runtime: createRuntimeRouter({ registry: {} as never, health: () => ({}) as never, events: {} as never }) })
const as = (patch: Partial<Context>) => runtime.createCaller({ ...createHeadlessContext("test"), ...patch })
const owner = () => as({ identity: { kind: "device", deviceId: "d" }, deviceRoleValue: { preset: "owner" } })

describe("runtime.native", () => {
  it("lets the owner switch a feature and see the process", async () => {
    const before = await owner().runtime.native.status()
    expect(before.switches.scan).toBe("off")
    const after = await owner().runtime.native.set({ scan: "shadow" })
    expect(after.switches).toMatchObject({ scan: "shadow", canvas: "off" })
    expect(after.process).toMatchObject({ running: false, restarts: 0 })
    await expect(owner().runtime.native.set({ canvas: "on" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(owner().runtime.native.set({ scan: "maybe" } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(owner().runtime.native.set({ events: "shadow" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("no shadow mode") })
    await expect(owner().runtime.native.restoreEvents()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
  })

  it("refuses a restricted device and whatever is not a device", async () => {
    const restricted = as({ identity: { kind: "device", deviceId: "p" }, deviceRoleValue: { preset: "viewer" } as never })
    await expect(restricted.runtime.native.status()).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(restricted.runtime.native.set({ scan: "on" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(restricted.runtime.native.restoreEvents()).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(as({ identity: { kind: "agent" } as never }).runtime.native.set({ scan: "on" })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    expect((await owner().runtime.native.status()).switches.scan).toBe("shadow")
  })
})
