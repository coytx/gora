import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { agentKitEnvOverride } from "../flag"

// The first test imports Gora's whole tool surface (managed tools, hub, MCP): cold, that takes seconds on a busy host.
vi.setConfig({ testTimeout: 60_000 })
const fakes = vi.hoisted(() => ({ registry: [] as any[], builtin: {} as Record<string, any>, calls: [] as Array<{ servers: string[]; pooled: boolean }>, hub: 0 }))
vi.mock("../../gora-plugins/active", () => ({ activeGoraMcpServers: async () => fakes.registry }))
vi.mock("../../gora-plugins/hub/expose", () => ({ hubAiSdkTools: async () => { fakes.hub += 1; return {} } }))
vi.mock("../../agent-mcp/builtin-servers", async (original) => ({ ...(await original<typeof import("../../agent-mcp/builtin-servers")>()), getBuiltinMcpServersRecord: () => fakes.builtin }))
vi.mock("../../agent-mcp/builtin-policy", async (original) => ({ ...(await original<typeof import("../../agent-mcp/builtin-policy")>()), applyBuiltinMcpPolicyRecord: async (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== "blender")) }))
vi.mock("../../gora-plugins/mcp-client", async (original) => ({
  ...(await original<typeof import("../../gora-plugins/mcp-client")>()),
  createMcpToolset: async (servers: any[], options: any) => {
    fakes.calls.push({ servers: servers.map((s) => s.name), pooled: Boolean(options?.connect) })
    return { tools: Object.fromEntries(servers.map((s) => [`mcp__${s.name}__t`, { description: "x", execute: async () => "ok" }])), failed: servers.filter((s) => s.name === "broken").map((s) => s.name), close: async () => undefined }
  },
}))

describe("the tools an API agent gets besides its workspace tools (chat and Task child alike)", () => {
  let cwd: string
  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), "gora-toolbox-"))
    mkdirSync(join(cwd, ".claude", "skills", "deploy"), { recursive: true })
    writeFileSync(join(cwd, ".claude", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Ship the app\n---\nSteps")
  })
  afterAll(() => rmSync(cwd, { recursive: true, force: true }))
  beforeEach(() => { fakes.registry = [{ name: "plugin-docs", owner: "catalog:d", transport: "stdio", command: "x" }]; fakes.builtin = { interix: { command: "node", args: ["a"] }, blender: { command: "node" } }; fakes.calls = []; fakes.hub = 0 })

  const load = async (patch: Record<string, unknown> = {}) => (await import("../toolbox")).loadPluginTools({ access: "full", cwd, signal: new AbortController().signal, kit: true, sessionName: "s", hubTools: true, ...patch } as any)

  it("full access with the kit: the owner's skills, the plugin servers and Gora's built-ins (the ones the owner's policy lets through), pooled for the chat", async () => {
    const plugins = await load({ poolScope: "sub-1" })
    expect(Object.keys(plugins.tools).sort()).toEqual(["Skill", "mcp__interix__t", "mcp__plugin-docs__t"])
    expect(fakes.calls).toEqual([{ servers: ["plugin-docs", "interix"], pooled: true }])
    expect(plugins.guide).toContain("deploy: Ship the app")
    expect(plugins.guide).toContain("mcp__<server>__<tool>")
    expect(fakes.hub).toBe(1)
  })

  it("a child (no pool scope) starts its own servers; the kit off keeps the plain parts of before (no built-ins)", async () => {
    await load()
    expect(fakes.calls[0]).toEqual({ servers: ["plugin-docs", "interix"], pooled: false })
    fakes.calls = []
    await load({ kit: false, poolScope: "sub-1" })
    expect(fakes.calls[0]).toEqual({ servers: ["plugin-docs"], pooled: false })
  })

  it("a built-in the registry already names is not started twice", async () => {
    fakes.registry = [{ name: "interix", owner: "catalog:i", transport: "stdio", command: "x" }]
    await load()
    expect(fakes.calls[0]!.servers).toEqual(["interix"])
  })

  it("plan mode and a private project get skills and no MCP server (a server reaches the host); no folder, nothing", async () => {
    for (const access of ["plan", "files", "read"]) {
      const plugins = await load({ access })
      expect(Object.keys(plugins.tools)).toEqual(["Skill"])
    }
    expect(fakes.calls).toEqual([])
    expect(Object.keys((await load({ access: "none" })).tools)).toEqual([])
  })

  it("servers that did not start are named, and the model is told", async () => {
    fakes.registry = [{ name: "broken", owner: "catalog:b", transport: "stdio", command: "x" }]
    const plugins = await load()
    expect(plugins.failedServers).toEqual(["broken"])
    const { mcpFailureNote } = await import("../toolbox")
    expect(mcpFailureNote(plugins.failedServers)).toContain("broken")
    expect(mcpFailureNote([])).toBe("")
  })

  it("the kit switch: the environment can force it either way", () => {
    const saved = process.env.GORA_API_AGENT_KIT
    try {
      process.env.GORA_API_AGENT_KIT = "off"; expect(agentKitEnvOverride()).toBe("off")
      process.env.GORA_API_AGENT_KIT = "1"; expect(agentKitEnvOverride()).toBe("on")
      delete process.env.GORA_API_AGENT_KIT; expect(agentKitEnvOverride()).toBeNull()
    } finally { if (saved === undefined) delete process.env.GORA_API_AGENT_KIT; else process.env.GORA_API_AGENT_KIT = saved }
  })
})
