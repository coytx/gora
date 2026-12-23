/**
 * Who can do what in the design layer, checked over the WHOLE surface (not procedure by procedure as the other design tests do):
 *  - the `design` tool has no action that approves, accepts, picks a brand or builds tasks as the owner; the task role is the narrow one;
 *  - every tRPC procedure of the design router is classified in the device role map, and the owner's decisions (approve, take back, accept,
 *    take the acceptance back, note, «собрать недостающее») are owner-only there, refused to every non-owner role and to every agent token,
 *    scope or identity, before anything is read;
 *  - no procedure of the removed brand picker is left.
 * A new procedure or tool action that is not in the lists below fails this test until somebody classifies it.
 */
import { describe, expect, it, vi } from "vitest"
import { memoryKv } from "../../../structure/__tests__/memory-kv"

const kv = memoryKv()
vi.mock("../../../db", () => ({
  getSqlite: () => kv,
  getDatabase: () => ({ select: () => ({ from: () => ({ where: () => ({ get: () => undefined }) }) }) }),
  projects: { id: "id", path: "path" },
}))
vi.mock("drizzle-orm", async (orig) => ({ ...(await orig<typeof import("drizzle-orm")>()), eq: () => ({}) }))
vi.mock("../../../device-file-scope", () => ({ assertDevicePath: () => undefined }))
import { AGENT_SCOPES, isProcedureAllowedForScopes } from "../../../../../shared/agent-scopes"
import { DESIGN_ACTIONS, DESIGN_ROLE_ACTIONS, DESIGN_SHORT_ACTIONS } from "../../../../../shared/design"
import { DEVICE_PROCEDURE_AREAS } from "../../../../../shared/device-role-map"
import { decideDeviceProcedure } from "../../../../../shared/device-roles"
import { effectiveDeviceRole } from "../../../../../shared/members"
import { designToolShape } from "../../../design/tool-definitions"
import { designRouter } from "../design"

const procedures = designRouter._def.procedures as Record<string, { _def: { type: "query" | "mutation" | "subscription" } }>
const names = Object.keys(procedures).sort()

/** The owner's decisions: nothing but the owner's own devices may make them. */
const OWNER_DECISIONS = ["acceptScreen", "approve", "brandColor", "brandColorRemove", "buildMissing", "canvasBoardSave", "canvasImportJson", "canvasLinksSync", "canvasPlace", "noteScreen", "unacceptScreen", "unapprove"]
/** The one write that is not a decision: it only rescans the code of a project the caller may see and stores the result in the profile. */
const PLAIN_WRITES = ["rescan"]
/**
 * The design plugin's procedures (design-provider.ts: attach a plugin, generate screens, pick one onto the canvas). All of them are the
 * owner's: they spend the owner's credits and carry what the plugin made, so queries are classed as writes too (the role map's way of
 * keeping a read with the owner), and «pick» here means putting a generated screen on the canvas, not choosing a brand direction.
 */
const PROVIDER = ["genDiscard", "genHtml", "genList", "genPick", "genStart", "genStatus", "providerAttach", "providerList", "providerSettings", "providerSetSettings"]

const owner = effectiveDeviceRole({ role: "owner", terminalEnabled: true }, { preset: "owner" })
const member = effectiveDeviceRole({ role: "member", terminalEnabled: false }, { preset: "owner" })
const memberWithTerminal = effectiveDeviceRole({ role: "member", terminalEnabled: true }, { preset: "owner" })
const observer = effectiveDeviceRole({ role: "observer", terminalEnabled: false }, { preset: "owner" })
const agentCaller = (scopes: string[] = []) => designRouter.createCaller({ identity: { kind: "agent", tokenId: "t", scopes }, getWindow: () => null } as never)

describe("the design tool: no action decides for the owner", () => {
  it("has none of the owner's verbs, and the action list is the one the schema enumerates", () => {
    expect(DESIGN_ACTIONS.filter((a) => /approve|accept|pick|choose|select|direction|propose_brand|vote|sign/i.test(a))).toEqual([])
    const shape = designToolShape.action as unknown as { options: readonly string[] }
    expect([...shape.options].sort()).toEqual([...DESIGN_ACTIONS].sort())
    // no argument either: nothing in the tool's input names an approval, an acceptance or a chosen direction
    expect(Object.keys(designToolShape).filter((k) => /approve|accept|pick|choose|direction|stage|owner/i.test(k))).toEqual([])
  })

  it("the task role cannot write the schema, plan or create tasks, extract or remove; the weak-model set is read, check and attach_shot", () => {
    const task = DESIGN_ROLE_ACTIONS.task
    for (const a of ["set_brand", "set_component", "set_journey", "plan_build", "extract", "remove"]) expect(task, a).not.toContain(a)
    expect([...task].sort()).toEqual(["attach_shot", "bind", "check", "claim", "get", "impact", "refresh", "release", "set_screen"].sort())
    expect(DESIGN_ROLE_ACTIONS.orchestrator).not.toContain("claim")
    expect([...DESIGN_SHORT_ACTIONS].every((a) => (DESIGN_ACTIONS as readonly string[]).includes(a))).toBe(true)
  })
})

describe("the design router: owner-only means owner-only on every path in", () => {
  it("lists exactly the procedures that were reviewed (a new one must be classified here)", () => {
    expect(names.filter((n) => !PROVIDER.includes(n))).toEqual(["acceptScreen", "approve", "brand", "brandColor", "brandColorRemove", "buildMissing", "canvasBoardSave", "canvasBoards", "canvasDoc", "canvasFontCss", "canvasImportJson", "canvasLinkChecks", "canvasLinksSync", "canvasMedia", "canvasPlace", "canvasRev", "canvasShot", "canvasView", "get", "impact", "links", "noteScreen", "rescan", "scan", "screen", "screenNotes", "screenShots", "screens", "unacceptScreen", "unapprove"])
    expect(names.filter((n) => PROVIDER.includes(n)).sort()).toEqual([...PROVIDER].sort())
    expect(names.filter((n) => !PROVIDER.includes(n) && /pick|choose|direction/i.test(n))).toEqual([])
  })

  it("classifies every procedure, writes as writes, and keeps the owner's decisions owner-only", () => {
    for (const name of names) {
      const spec = DEVICE_PROCEDURE_AREAS[`design.${name}`]
      expect(spec, name).toBeTruthy()
      expect(spec!.area, name).toBe("projects")
      if (PROVIDER.includes(name)) { expect(spec, name).toMatchObject({ access: "write", ownerOnly: true }); continue }
      const mutation = procedures[name]!._def.type === "mutation"
      expect(spec!.access, name).toBe(mutation ? "write" : "read")
      if (OWNER_DECISIONS.includes(name)) {
        expect(mutation, name).toBe(true)
        expect(spec!.ownerOnly, name).toBe(true)
      } else if (mutation) {
        expect(PLAIN_WRITES, `${name} is a write that is not an owner decision: review it`).toContain(name)
      } else {
        expect(spec!.ownerOnly, name).toBeUndefined()
      }
    }
    expect(names.filter((n) => !PROVIDER.includes(n) && procedures[n]!._def.type === "mutation").sort()).toEqual([...OWNER_DECISIONS, ...PLAIN_WRITES].sort())
  })

  it("refuses a member (with or without a terminal) and an observer every owner decision, and lets an observer only read", () => {
    for (const name of OWNER_DECISIONS) {
      const spec = DEVICE_PROCEDURE_AREAS[`design.${name}`]!
      expect(decideDeviceProcedure(owner, spec), `owner ${name}`).toEqual({ allowed: true })
      for (const [who, role] of Object.entries({ member, memberWithTerminal, observer })) {
        expect(decideDeviceProcedure(role, spec), `${who} ${name}`).toMatchObject({ allowed: false, reason: "owner-only" })
      }
    }
    for (const name of PROVIDER) {
      const spec = DEVICE_PROCEDURE_AREAS[`design.${name}`]!
      expect(decideDeviceProcedure(owner, spec), `owner ${name}`).toEqual({ allowed: true })
      for (const [who, role] of Object.entries({ member, memberWithTerminal, observer })) expect(decideDeviceProcedure(role, spec), `${who} ${name}`).toMatchObject({ allowed: false, reason: "owner-only" })
    }
    for (const name of names.filter((n) => procedures[n]!._def.type === "mutation")) {
      expect(decideDeviceProcedure(observer, DEVICE_PROCEDURE_AREAS[`design.${name}`]!).allowed, `observer ${name}`).toBe(false)
    }
  })

  it("keeps every procedure out of every agent token scope (the scope layer), the locked assistant included", () => {
    const every = Object.keys(AGENT_SCOPES)
    expect(names.filter((n) => isProcedureAllowedForScopes(`design.${n}`, every))).toEqual([])
  })

  it("refuses an agent identity at the router on every procedure, with every scope, before the input is read", async () => {
    const agent = agentCaller(Object.keys(AGENT_SCOPES))
    const input = { projectId: "nope", stage: "brand", screen: "screen:web/x", key: "brand", text: "x" }
    for (const name of names) {
      const call = (agent as unknown as Record<string, (i: unknown) => Promise<unknown>>)[name]!
      await expect(call(input), name).rejects.toMatchObject({ code: expect.stringMatching(/FORBIDDEN|BAD_REQUEST/) })
    }
    // the owner's decisions say FORBIDDEN, not just "bad input": an agent never gets as far as validation of a real request
    for (const name of OWNER_DECISIONS) {
      const call = (agent as unknown as Record<string, (i: unknown) => Promise<unknown>>)[name]!
      const valid = name === "brandColor" ? { projectId: "p", name: "cover", light: "#112233", dark: "#112233" } : name === "brandColorRemove" ? { projectId: "p", name: "cover" } : name === "buildMissing" ? { projectId: "p" } : name === "approve" || name === "unapprove" ? { projectId: "p", stage: "ux" } : name === "noteScreen" ? { projectId: "p", screen: "screen:web/x", text: "x" } : name === "canvasBoardSave" ? { projectId: "p", page: "p1", id: "1:2", text: "{}" } : name === "canvasImportJson" ? { projectId: "p", json: "{}" } : { projectId: "p", screen: "screen:web/x" }
      await expect(call(valid), name).rejects.toMatchObject({ code: "FORBIDDEN" })
    }
  })
})
