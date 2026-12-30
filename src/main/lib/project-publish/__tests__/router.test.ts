/** Publishing is the owner's: agents, members and restricted devices never reach the service. */
import { describe, expect, it, vi } from "vitest"
import { DEVICE_PROCEDURE_AREAS } from "../../../../shared/device-role-map"
import { createProjectPublishRouter } from "../../trpc/routers/project-publish"
import type { ProjectPublishService } from "../service"

const PROCEDURES = ["state", "outgoing", "refresh", "publish", "send", "forget"] as const

function setup() {
  const service = Object.fromEntries(PROCEDURES.map((name) => [name, vi.fn(async () => ({ kind: "none" }))])) as unknown as ProjectPublishService
  const find = vi.fn((id: string) => ({ id, name: "p", path: "/p" }))
  const router = createProjectPublishRouter(() => service, find)
  return { service, find, caller: (identity: unknown) => router.createCaller({ identity, getWindow: () => null } as never) }
}

describe("projectPublish router", () => {
  it("serves the owner", async () => {
    const { caller, service } = setup()
    expect(await caller({ kind: "local-renderer", windowId: 1 }).state({ projectId: "a" })).toEqual({ kind: "none" })
    expect(service.state).toHaveBeenCalledWith({ id: "a", name: "p", path: "/p" })
  })

  it("refuses agent tokens before the project is looked up", async () => {
    const { caller, find } = setup()
    const agent = caller({ kind: "agent", tokenId: "t", scopes: ["*"] })
    const p = { projectId: "a" }
    for (const call of [
      () => agent.state(p), () => agent.outgoing(p), () => agent.refresh(p), () => agent.forget(p),
      () => agent.publish({ ...p, name: "x", visibility: "private", includeUnsaved: true }), () => agent.send({ ...p, includeUnsaved: true }),
    ]) await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(find).not.toHaveBeenCalled()
  })

  it("answers a failed check with its code and the state that is known", async () => {
    const { caller, service } = setup()
    vi.mocked(service.refresh).mockRejectedValueOnce(new Error("Could not resolve host: github.com"))
    expect(await caller({ kind: "local-renderer", windowId: 1 }).refresh({ projectId: "a" })).toEqual({ state: { kind: "none" }, error: "network" })
  })

  it("is owner-only in the device role map", () => {
    for (const name of PROCEDURES) expect(DEVICE_PROCEDURE_AREAS[`projectPublish.${name}`], name).toMatchObject({ ownerOnly: true })
  })
})
