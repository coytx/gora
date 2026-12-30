import { describe, expect, it, vi } from "vitest"
import { GLOBAL_MCP_PATH } from "../claude-config"
import { refreshMcpToken } from "../mcp-auth"

const state = vi.hoisted(() => ({ config: {} as any, refresh: vi.fn() }))
vi.mock("../claude-config", async (original) => ({
  ...(await original<typeof import("../claude-config")>()),
  readClaudeConfig: async () => structuredClone(state.config),
  updateClaudeConfigAtomic: async (update: (config: any) => any) => (state.config = await update(structuredClone(state.config))),
}))
vi.mock("../oauth", async (original) => ({
  ...(await original<typeof import("../oauth")>()),
  CraftOAuth: class {
    refreshAccessToken = state.refresh
  },
}))

describe("MCP OAuth refresh", () => {
  it("sends a refresh token once, however many runs start together", async () => {
    state.config = { mcpServers: { docs: { url: "https://mcp.example/mcp", _oauth: { accessToken: "a1", refreshToken: "r1", clientId: "c", expiresAt: 1 } } } }
    state.refresh.mockImplementation(async () => ({ accessToken: "a2", refreshToken: "r2", expiresAt: Date.now() + 3600_000, tokenType: "Bearer" }))
    const together = await Promise.all([refreshMcpToken("docs", GLOBAL_MCP_PATH), refreshMcpToken("docs", "/p/without-its-own")])
    expect(together).toEqual(["a2", "a2"])
    await expect(refreshMcpToken("docs", GLOBAL_MCP_PATH)).resolves.toBe("a2") // a late caller takes the stored one
    expect(state.refresh).toHaveBeenCalledTimes(1)
  })
})
