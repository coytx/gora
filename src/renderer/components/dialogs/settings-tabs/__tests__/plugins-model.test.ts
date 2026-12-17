import { describe, expect, it } from "vitest"
import { extHealth, matchesPlugin, nextInstallPhase, shownCatalogState, statesSignature, statusOfPlugin, toolsCount } from "../plugins-model"
import type { InstalledPlugin } from "../../../../../shared/plugin-installed"

const plugin = (extra: Partial<InstalledPlugin> = {}): InstalledPlugin => ({
  id: "catalog:github", kind: "catalog", name: "GitHub", catalogId: "github", enabled: true, canToggle: true, canRemove: true, outdated: false,
  skills: [], servers: [{ name: "github", transport: "http", target: "api.example.com", hub: false }], counts: { commands: 0, agents: 0, hooks: 0 }, missingVariables: [], ...extra,
})

describe("an install as the owner sees it", () => {
  const started = { phase: "starting" as const, at: 0 }
  it("is «installing» from the click, before the server says anything", () => {
    expect(shownCatalogState("absent", started)).toBe("installing")
    expect(nextInstallPhase(started, "absent", false)).toBe("starting")
    expect(nextInstallPhase(started, "installing", true)).toBe("installing")
  })
  it("ends done, also when it was over before any status said «installing»", () => {
    expect(nextInstallPhase(started, "installed", true)).toBe("done")
    expect(nextInstallPhase({ phase: "installing", at: 0 }, "installed", true)).toBe("done")
    // The state from before the click (an update of an installed plugin) is not the result.
    expect(nextInstallPhase(started, "outdated", false)).toBe("starting")
    expect(shownCatalogState("installed", { phase: "done", at: 0 })).toBe("installed")
  })
  it("ends failed with the server's error or the refused request", () => {
    expect(nextInstallPhase({ phase: "installing", at: 0 }, "error", true)).toBe("failed")
    expect(nextInstallPhase({ ...started, refused: "Только владелец" }, "absent", true)).toBe("failed")
    expect(shownCatalogState("absent", { phase: "failed", refused: "x", at: 0 })).toBe("error")
    expect(shownCatalogState("error", { phase: "failed", at: 0 })).toBe("error")
  })
  it("stays what it became", () => {
    expect(nextInstallPhase({ phase: "done", at: 0 }, "absent", true)).toBe("done")
    expect(nextInstallPhase({ phase: "failed", at: 0 }, "installed", true)).toBe("failed")
  })
})

describe("what makes the lists stale", () => {
  it("is any change of a state, not only the end of a visible «installing»", () => {
    const before = statesSignature({ github: { state: "absent" }, memory: { state: "installed" } })
    expect(statesSignature({ github: { state: "installed" }, memory: { state: "installed" } })).not.toBe(before)
    expect(statesSignature({ memory: { state: "installed" }, github: { state: "absent" }, other: { state: "absent" } })).toBe(before)
  })
})

describe("a row", () => {
  it("has the status of its servers, an ext plugin from its own report", () => {
    expect(statusOfPlugin(plugin(), { github: { status: "connected", tools: [{ name: "a", description: "" }] } })).toBe("connected")
    expect(statusOfPlugin(plugin(), {})).toBe("checking")
    const ext = plugin({ id: "ext:juice", kind: "ext", extId: "juice", servers: [{ name: "juice", transport: "http", target: "x", hub: true }] })
    const report = { juice: extHealth([{ name: "juice", auth: { status: "needs-auth", error: null }, tools: null }]) }
    expect(statusOfPlugin(ext, { juice: { status: "connected" } }, report)).toBe("needs-auth")
    expect(toolsCount(plugin(), { github: { status: "connected", tools: [{ name: "a", description: "" }, { name: "b", description: "" }] } })).toBe(2)
  })
  it("is found by its name, a skill or a server", () => {
    expect(matchesPlugin(plugin({ skills: ["frontend-design"] }), "frontend design")).toBe(true)
    expect(matchesPlugin(plugin(), "GITHUB")).toBe(true)
    expect(matchesPlugin(plugin(), "notion")).toBe(false)
  })
})
