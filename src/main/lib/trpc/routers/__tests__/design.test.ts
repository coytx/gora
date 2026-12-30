/** The owner's side of the design layer: approval is owner-only on every path in (router, role map, agent scopes). */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { memoryKv } from "../../../structure/__tests__/memory-kv"
import { writeDesignFile } from "../../../design/store"
import { brandFixture, canon, componentFixture, screenFixture } from "../../../design/__tests__/helpers"

const kv = memoryKv()
const project = { id: "p1", path: "" }
vi.mock("../../../db", () => ({
  getSqlite: () => kv,
  getDatabase: () => ({ select: () => ({ from: () => ({ where: () => ({ get: () => project }) }) }) }),
  projects: { id: "id", path: "path" },
}))
vi.mock("drizzle-orm", async (orig) => ({ ...(await orig<typeof import("drizzle-orm")>()), eq: () => ({}) }))
vi.mock("../../../device-file-scope", () => ({ assertDevicePath: () => undefined }))
import { AGENT_SCOPES, isProcedureAllowedForScopes } from "../../../../../shared/agent-scopes"
import { DEVICE_PROCEDURE_AREAS } from "../../../../../shared/device-role-map"
import { designRouter } from "../design"
import { exclusive } from "../../../design/canvas-turn"
import { designKeys, loadApprovals, saveScan } from "../../../design/profile-store"
import { emptyDesignScan } from "../../../../../shared/design-scan"

const paths = Object.keys(designRouter._def.procedures).map((name) => `design.${name}`)

describe("design in the role map", () => {
  it("has an entry for every procedure", () => {
    expect(paths.filter((p) => !DEVICE_PROCEDURE_AREAS[p])).toEqual([])
    expect(paths.filter((p) => !/^design\.(gen|provider)[A-Z]/.test(p)).sort()).toEqual([
      "design.acceptScreen", "design.approve", "design.brand", "design.brandColor", "design.brandColorRemove", "design.buildMissing", "design.canvasBoardSave", "design.canvasBoards", "design.canvasDoc", "design.canvasFontCss", "design.canvasImportJson", "design.canvasLinkChecks", "design.canvasLinksSync", "design.canvasMedia", "design.canvasPlace", "design.canvasRev", "design.canvasShot", "design.canvasView", "design.get", "design.impact", "design.links", "design.noteScreen", "design.rescan", "design.scan", "design.screen", "design.screenNotes", "design.screenShots", "design.screens", "design.unacceptScreen", "design.unapprove",
    ])
  })

  it("keeps approving and unapproving with the owner's devices; reading is a plain read", () => {
    expect(DEVICE_PROCEDURE_AREAS["design.approve"]).toEqual({ area: "projects", access: "write", ownerOnly: true })
    expect(DEVICE_PROCEDURE_AREAS["design.unapprove"]).toEqual({ area: "projects", access: "write", ownerOnly: true })
    expect(DEVICE_PROCEDURE_AREAS["design.get"]).toEqual({ area: "projects", access: "read" })
    expect(DEVICE_PROCEDURE_AREAS["design.scan"]).toEqual({ area: "projects", access: "read" })
    expect(DEVICE_PROCEDURE_AREAS["design.rescan"]).toEqual({ area: "projects", access: "write" })
    expect(DEVICE_PROCEDURE_AREAS["design.links"]).toEqual({ area: "projects", access: "read" })
  })

  it("is outside every agent token scope", () => {
    expect(paths.filter((p) => isProcedureAllowedForScopes(p, Object.keys(AGENT_SCOPES)))).toEqual([])
  })

  it("refuses an agent identity in the router itself, before anything is read", async () => {
    const agent = designRouter.createCaller({ identity: { kind: "agent", tokenId: "t", scopes: [] }, getWindow: () => null } as never)
    await expect(agent.approve({ projectId: "p", stage: "brand" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(agent.approve({ projectId: "p", stage: "ux" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(agent.unapprove({ projectId: "p", stage: "brand" })).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("saves a board only in turn with the agents' writes to the canvas", async () => {
    let release!: () => void
    const agent = exclusive(project.path, () => new Promise<void>((resolve) => { release = resolve }))
    let settled = false
    const save = owner().canvasBoardSave({ projectId: "p", page: "p", id: "b", text: "not a board" }).finally(() => { settled = true })
    const refused = expect(save).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    release()
    await Promise.all([agent, refused])
  })

  it("accepts only the two real stages", async () => {
    await expect(owner().approve({ projectId: "p", stage: "layout" as never })).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })
})

const owner = () => designRouter.createCaller({ identity: { kind: "local-renderer", windowId: 1 }, getWindow: () => null } as never)
const root = mkdtempSync(join(tmpdir(), "design-router-"))
project.path = root
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("the owner's flow", () => {
  it("approves a stage by hash, sees it go back to proposed after an edit, and takes it back", async () => {
    kv.data.set("structure.mode.v1:p1", JSON.stringify({ enabled: true }))
    await writeDesignFile(root, "brand.json", canon("brand", brandFixture()))
    await writeDesignFile(root, "components/button.json", canon("component", componentFixture()))
    await writeDesignFile(root, "screens/web/orders.list.json", canon("screen", screenFixture()))
    expect((await owner().get({ projectId: "p1" })).stages.brand.status).toBe("proposed")
    const done = await owner().approve({ projectId: "p1", stage: "brand" })
    expect(done.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(loadApprovals("p1", kv).brand?.hash).toBe(done.hash)
    let snap = await owner().get({ projectId: "p1" })
    expect(snap.stages.brand).toMatchObject({ status: "approved", changedSinceApproval: false })
    expect(snap.stages.ux.status).toBe("proposed")
    // an agent-style edit of a brand-stage file
    writeFileSync(join(root, ".gora/design/components/button.json"), canon("component", { ...componentFixture(), purpose: "edited" }))
    snap = await owner().get({ projectId: "p1" })
    expect(snap.stages.brand).toMatchObject({ status: "proposed", changedSinceApproval: true })
    await owner().approve({ projectId: "p1", stage: "brand" })
    expect((await owner().get({ projectId: "p1" })).stages.brand.status).toBe("approved")
    await owner().unapprove({ projectId: "p1", stage: "brand" })
    expect((await owner().get({ projectId: "p1" })).stages.brand.status).toBe("proposed")
  })

  it("an agent identity cannot approve even when the project and stage are valid", async () => {
    const agent = designRouter.createCaller({ identity: { kind: "agent", tokenId: "t", scopes: ["runs:start"] }, getWindow: () => null } as never)
    const before = JSON.stringify(loadApprovals("p1", kv))
    await expect(agent.approve({ projectId: "p1", stage: "ux" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(JSON.stringify(loadApprovals("p1", kv))).toBe(before)
  })

  it("approves the second stage too, and refuses while the structure toggle is off", async () => {
    await expect(owner().approve({ projectId: "p1", stage: "ux" })).resolves.toBeTruthy()
    kv.data.set("structure.mode.v1:p1", JSON.stringify({ enabled: false }))
    await expect(owner().approve({ projectId: "p1", stage: "brand" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
  })
})

describe("design.scan", () => {
  it("is empty when nothing is stored, returns the stored scan, and falls back on an invalid value", async () => {
    kv.data.set("structure.mode.v1:p1", JSON.stringify({ enabled: false }))
    expect(await owner().scan({ projectId: "p1" })).toEqual(emptyDesignScan())
    const scan = { ...emptyDesignScan(5), branch: "main", stacks: ["next-app" as const] }
    saveScan("p1", scan, kv)
    expect(await owner().scan({ projectId: "p1" })).toEqual(scan)
    kv.data.set(designKeys.scan("p1"), JSON.stringify({ version: 1, nope: true }))
    expect(await owner().scan({ projectId: "p1" })).toEqual(emptyDesignScan())
  })

  it("reads the scan a branch stored when asked for it, and the main copy's without", async () => {
    kv.data.set("structure.mode.v1:p1", JSON.stringify({ enabled: false }))
    const other = { ...emptyDesignScan(8), branch: "feat/x" }
    saveScan("p1", other, kv, "feat/x")
    expect(await owner().scan({ projectId: "p1", branch: "feat/x" })).toEqual(other)
    expect(await owner().scan({ projectId: "p1", branch: "nope" })).toEqual(emptyDesignScan())
    expect(designKeys.scan("p2", "feat/x")).toBe("design.scan.v1:p2:feat/x")
  })

  it("stays outside agent token scopes like get, and rejects an unknown input key", async () => {
    // a plain read in the role map; agent tokens are kept out by the scope layer, not by an owner check in the router
    const agent = designRouter.createCaller({ identity: { kind: "agent", tokenId: "t", scopes: ["runs:start"] }, getWindow: () => null } as never)
    await expect(agent.scan({ projectId: "p1" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(owner().scan({ projectId: "p1", extra: 1 } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })
})

describe("design.rescan", () => {
  it("is refused while the structure switch is off and rejects an unknown input key", async () => {
    kv.data.set("structure.mode.v1:p1", JSON.stringify({ enabled: false }))
    await expect(owner().rescan({ projectId: "p1" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
    await expect(owner().rescan({ projectId: "p1", extra: 1 } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("scans the project's main copy and stores the result for design.scan", async () => {
    kv.data.set("structure.mode.v1:p1", JSON.stringify({ enabled: true }))
    const { mkdirSync } = await import("node:fs")
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", dependencies: { next: "15.0.0", react: "19.0.0" } }))
    mkdirSync(join(root, "app", "orders"), { recursive: true })
    writeFileSync(join(root, "app", "page.tsx"), "export default function Home() { return <main>Home</main> }\n")
    writeFileSync(join(root, "app", "orders", "page.tsx"), "export default function Orders() { return <main>Orders</main> }\n")
    const scan = await owner().rescan({ projectId: "p1" })
    expect(scan.stacks).toEqual(["next-app"])
    expect(scan.routes.map((r) => r.route)).toEqual(["/", "/orders"])
    expect(await owner().scan({ projectId: "p1" })).toEqual(scan)
  })
})
