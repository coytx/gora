/**
 * The Claude system prompt promises the Blender MCP only when that server is really part of the turn
 * (Gora's MCP policy and the hub rule decide that, not the install alone).
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("../../../log", () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }))
vi.mock("../../../agent-skills/superpowers", () => ({ buildSuperpowersGuide: () => "SUPERPOWERS" }))
vi.mock("../../../life/turn-context", () => ({ prepareTurnPrompt: (prompt: unknown) => prompt }))
vi.mock("../../../life/locked-turn", () => ({ isLockedTurn: () => false }))
vi.mock("../../../subagents/managed-tools", () => ({ MANAGED_SUBAGENT_GUIDE: "MANAGED", HUB_SUBAGENT_GUIDE: "HUB MANAGED" }))
vi.mock("../../../trpc/routers/agent-utils", () => ({ buildAgentsOption: async () => ({}) }))
vi.mock("../../../workspace-intelligence/engine-runtime", () => ({ buildClaudeWorkspaceSystemPrompt: (base: unknown) => base }))
vi.mock("../../../agent-mcp/builtin-servers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../agent-mcp/builtin-servers")>()),
  // The install is present: the guide must still depend on the turn, not on this.
  getBuiltinMcpServersRecord: () => ({ blender: { command: "node" } }),
  hasBuiltinBrowserTooling: () => false,
}))

import { buildClaudePrompt } from "../prompt"

const base = { prompt: "hi", cwd: "/nonexistent-gora-prompt-test", subChatId: "s", history: "", hubChat: false, hubSystemPrompt: null, documentPrompt: null, workspaceContext: "" }
const appended = async (extra: Record<string, unknown>) => ((await buildClaudePrompt({ ...base, ...extra })).systemPrompt as { append: string }).append

describe("the Blender note in the Claude system prompt", () => {
  it("is there when the turn has the blender server", async () => {
    expect(await appended({ blenderEnabled: true })).toContain("headless Blender")
  })
  it("is absent when the policy scoped Blender out of the turn, even though it is installed", async () => {
    expect(await appended({ blenderEnabled: false })).not.toContain("Blender")
    expect(await appended({})).not.toContain("Blender")
  })
})

describe("the Preview section in the Claude system prompt", () => {
  const guide = "PREVIEW SECTION"
  it("is in the appended prompt, before the delegation guide, when the preview tools can work for this chat", async () => {
    const text = await appended({ previewGuide: guide })
    expect(text).toContain(guide)
    expect(text.indexOf(guide)).toBeLessThan(text.indexOf("MANAGED"))
  })
  it("is absent without it (no Mac that supports it, or no project) and never reaches a hub chat", async () => {
    expect(await appended({})).not.toContain(guide)
    expect(await appended({ previewGuide: "" })).not.toContain("PREVIEW")
    const hub = (await buildClaudePrompt({ ...base, hubChat: true, hubSystemPrompt: "HUB", previewGuide: guide })).systemPrompt as unknown as string
    expect(hub).not.toContain(guide)
  })
})

describe("the server runtime section in the Claude system prompt", () => {
  const withDocker = async <T>(fn: () => Promise<T>) => {
    const before = process.env.DOCKER_HOST
    process.env.DOCKER_HOST = "tcp://127.0.0.1:2375"
    try { return await fn() } finally { if (before === undefined) delete process.env.DOCKER_HOST; else process.env.DOCKER_HOST = before }
  }
  it("is in the appended prompt, before the delegation guide, when Docker is configured", async () => {
    const text = await withDocker(() => appended({}))
    expect(text).toContain("# Server runtime")
    expect(text.indexOf("# Server runtime")).toBeLessThan(text.indexOf("MANAGED"))
  })
  it("is absent without the configuration, and never reaches a hub chat", async () => {
    const before = process.env.DOCKER_HOST
    delete process.env.DOCKER_HOST
    try { expect(await appended({})).not.toContain("Server runtime") } finally { if (before !== undefined) process.env.DOCKER_HOST = before }
    const hub = await withDocker(async () => (await buildClaudePrompt({ ...base, hubChat: true, hubSystemPrompt: "HUB" })).systemPrompt as unknown as string)
    expect(hub).not.toContain("Server runtime")
  })
})
