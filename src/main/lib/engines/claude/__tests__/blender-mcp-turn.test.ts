/**
 * The Blender MCP in a Claude turn: on by default for project chats (with the
 * chat's folder as its project), switched off by Gora's MCP policy, never in hub chats.
 */
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

const home = await vi.hoisted(async () => {
  const fs = await import("node:fs")
  const os = await import("node:os")
  const path = await import("node:path")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gora-claude-blender-"))
  process.env.HOME = dir
  return dir
})
const state = vi.hoisted(() => ({ policies: { version: 1, servers: {} } as { version: 1; servers: Record<string, unknown> }, calls: [] as unknown[] }))

vi.mock("../../../../runtime", () => ({ getRuntime: () => ({ host: { paths: { claudeSessions: join(home, "sessions") } } }) }))
vi.mock("../../../db", () => ({ getDatabase: () => { throw new Error("no database in this test") } }))
vi.mock("../../../claude/launch", () => ({ clearClaudeQueryCache: () => {} }))
vi.mock("../../../mcp-auth", () => ({ ensureMcpTokensFresh: async (servers: unknown) => servers }))
vi.mock("../../../plugins", () => ({ discoverPluginMcpServers: async () => [] }))
vi.mock("../../../trpc/routers/claude-settings", () => ({ getApprovedPluginMcpServers: async () => [], getEnabledPlugins: async () => [] }))
vi.mock("../../../log", () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }))
vi.mock("../../../agent-mcp/builtin-servers", () => ({
  getBuiltinMcpServersRecord: (_session: string, options: unknown) => {
    state.calls.push(options)
    return { interix: { command: "node" }, blender: { command: "node", env: { GORA_BLENDER_PROJECT_DIR: (options as { cwd?: string })?.cwd ?? "" } } }
  },
}))
vi.mock("../../../mcp-policy/store", () => ({
  loadMcpPolicyState: async () => ({ policies: state.policies, credentials: { version: 1, servers: {} } }),
}))
vi.mock("../../../life/locked-turn", () => ({ isLockedTurn: () => false, LOCKED_UNSUPPORTED_MESSAGE: "locked" }))
vi.mock("../../../life/mcp-server", () => ({ createGoraLifeMcpServer: async () => ({ type: "sdk", name: "gora-life" }) }))
vi.mock("../../../project-orchestrator/tools", () => ({
  PROJECT_MCP_SERVER_NAME: "gora-project",
  createProjectMcpServer: async () => ({ type: "sdk", name: "gora-project" }),
}))
vi.mock("../../../subagents/managed-tools", () => ({
  MANAGED_SUBAGENT_MCP_SERVER_NAME: "gora-subagents",
  createManagedClaudeMcpServer: async () => ({ type: "sdk", name: "gora-subagents" }),
}))

import { workingMcpServers } from "../config"
import { resolveClaudeTurnMcpServers } from "../mcp"

const project = join(home, "work", "demo")
afterAll(() => rmSync(home, { recursive: true, force: true }))
beforeEach(() => {
  workingMcpServers.clear()
  mkdirSync(project, { recursive: true })
  state.policies = { version: 1, servers: {} }
  state.calls = []
})

const turn = (hub = false) => ({
  input: { projectPath: project, subChatId: "sc-1", chatId: "chat-1", mode: "agent", prompt: "hello" },
  run: { runId: "run-1", abortController: new AbortController() },
  scope: { cwd: project, hub, document: false },
}) as never

describe("Blender MCP in a Claude turn", () => {
  it("is on by default in a project chat and keeps its files in that chat's folder", async () => {
    const { mcpServers } = await resolveClaudeTurnMcpServers(turn(), undefined)
    expect(Object.keys(mcpServers)).toEqual(expect.arrayContaining(["interix", "blender"]))
    expect(mcpServers.blender.env.GORA_BLENDER_PROJECT_DIR).toBe(project)
    expect(state.calls[0]).toEqual({ cwd: project })
  })

  it("follows Gora's MCP policy: selected projects only, none selected means off", async () => {
    state.policies.servers["claude::__global__::blender"] = { scope: "projects", projects: [project], auth: "shared" }
    expect(Object.keys((await resolveClaudeTurnMcpServers(turn(), undefined)).mcpServers)).toContain("blender")
    state.policies.servers["claude::__global__::blender"] = { scope: "projects", projects: [join(home, "other")], auth: "shared" }
    const off = (await resolveClaudeTurnMcpServers(turn(), undefined)).mcpServers
    expect(Object.keys(off)).not.toContain("blender")
    expect(Object.keys(off)).toContain("interix")
  })

  it("is never offered in a hub chat, whose external servers are its helpers'", async () => {
    const { mcpServers, helperServers } = await resolveClaudeTurnMcpServers(turn(true), undefined)
    expect(helperServers).toContain("interix")
    expect(helperServers).not.toContain("blender")
    expect(Object.keys(mcpServers)).not.toContain("blender")
    expect(Object.keys(mcpServers)).not.toContain("interix")
  })
})
