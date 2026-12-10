import { describe, expect, it } from "vitest"
import { normalizeManagedTaskPart, shouldGroupOrphan } from "../task-parts"

describe("task parts", () => {
  it("nests a part id only under a Task part or a Claude tool_use id", () => {
    // Codex Guardian reviews are `guardian_assessment:<id>`: not a subagent.
    expect(shouldGroupOrphan("guardian_assessment", new Set())).toBe(false)
    expect(shouldGroupOrphan("toolu_01AbC", new Set())).toBe(true)
    expect(shouldGroupOrphan("call_7", new Set(["call_7"]))).toBe(true)
  })

  it("reads a managed Task of Codex and Kimi like the Task of Claude", () => {
    const args = { subagent_type: "explore", description: "Find the login bug", prompt: "Look in src/auth", idempotencyKey: "k1" }
    const acp = {
      type: "tool-mcp.acp-ai-sdk-tools.Task", toolCallId: "call-1", state: "result",
      input: { server: "acp-ai-sdk-tools", tool: "Task", arguments: args },
      output: { result: { content: [{ type: "text", text: "Found it" }] }, error: null },
    }
    expect(normalizeManagedTaskPart(acp)).toEqual({ ...acp, type: "tool-Task", input: args })

    // The MCP normalizer already unwrapped the input of the canonical type; Claude's input has no wrapper.
    expect(normalizeManagedTaskPart({ type: "tool-mcp__acp-ai-sdk-tools__Task", input: args })).toMatchObject({ type: "tool-Task", input: args })
    expect(normalizeManagedTaskPart({ type: "tool-mcp__gora-subagents__Task", input: args })).toMatchObject({ type: "tool-Task", input: args })

    // Other tools are left alone; a Task still streaming its input has none to unwrap yet.
    const documents = { type: "tool-mcp.acp-ai-sdk-tools.documents", input: { arguments: { action: "list" } } }
    expect(normalizeManagedTaskPart(documents)).toBe(documents)
    expect(normalizeManagedTaskPart({ type: "tool-mcp.acp-ai-sdk-tools.Task", state: "input-streaming" })).toEqual({ type: "tool-Task", state: "input-streaming" })
  })

  it("reads Kimi's tool-Agent and a proxy-wrapped tool-Task as the Task card", () => {
    const args = { description: "Check the mobile layout", subagent_type: "explore" }
    expect(normalizeManagedTaskPart({ type: "tool-Agent", toolCallId: "4:tool_1", input: args })).toMatchObject({ type: "tool-Task", input: args })
    const wrapped = { type: "tool-Task", toolCallId: "t2", input: { toolCallId: "t2", toolName: "Subagent task", args } }
    expect(normalizeManagedTaskPart(wrapped)).toMatchObject({ type: "tool-Task", input: args })
    const plain = { type: "tool-Task", input: args }
    expect(normalizeManagedTaskPart(plain)).toBe(plain)
  })
})
