import { describe, expect, it } from "vitest"
import {
  annotateAcpMcpResult,
  extractGoraMcpMeta,
  formatGoraLifeToolLabel,
  GORA_LIFE_FALLBACK_TOOL,
  normalizeAcpMcpAssistantMessage,
  normalizeAcpMcpStreamChunk,
  normalizeAcpMcpToolPart,
  type AcpMcpToolTrace,
  type AcpMcpTraceResolver,
} from "../acp-mcp-tool-normalizer"

function makeResolver(traces: AcpMcpToolTrace[]): AcpMcpTraceResolver {
  const byId = new Map<string, AcpMcpToolTrace>()
  const queue = [...traces]
  return {
    lookup(toolCallId) {
      return byId.get(toolCallId) ?? null
    },
    consume(hint) {
      if (hint?.toolCallId && byId.has(hint.toolCallId)) {
        return byId.get(hint.toolCallId) ?? null
      }
      if (hint?.tool) {
        const idx = queue.findIndex((t) => t.tool === hint.tool)
        if (idx >= 0) return queue.splice(idx, 1)[0] ?? null
      }
      return queue.shift() ?? null
    },
    bind(toolCallId, trace) {
      byId.set(toolCallId, trace)
    },
  }
}

describe("acp-mcp-tool-normalizer", () => {
  it("never leaves opaque tool-MCP: tool — falls back to the Gora tool label", () => {
    const part = {
      type: "tool-MCP: tool",
      toolCallId: "call-1",
      state: "output-available",
      input: {},
      output: { success: true },
    }

    const normalized = normalizeAcpMcpToolPart(part) as Record<string, unknown>
    expect(normalized.type).toBe(`tool-mcp__gora-life__${GORA_LIFE_FALLBACK_TOOL}`)
    expect(String(normalized.type)).not.toContain("MCP: tool")
  })

  it("rewrites opaque parts from side-channel traces (user message shape)", () => {
    const traces = makeResolver([
      {
        server: "gora-life",
        tool: "memory_graph",
        args: { action: "search", query: "серго" },
        result: {
          content: [{ type: "text", text: JSON.stringify({ nodes: [1, 2] }) }],
        },
        recordedAt: Date.now(),
      },
    ])

    const part = {
      type: "tool-MCP: tool",
      toolCallId: "cursor-call-xyz",
      state: "output-available",
      input: {},
      output: { success: true },
    }

    const normalized = normalizeAcpMcpToolPart(part, {
      normalizeState: true,
      traces,
    }) as Record<string, unknown>

    expect(normalized.type).toBe("tool-mcp__gora-life__memory_graph")
    expect(normalized.input).toEqual({ action: "search", query: "серго" })
    expect(normalized.state).toBe("result")
  })

  it("recovers real tool from __goraMcp meta embedded in output (live stream)", () => {
    const annotated = annotateAcpMcpResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, personId: "p1" }),
          },
        ],
      },
      "people",
    )

    const part = {
      type: "tool-MCP: tool",
      toolCallId: "call-people-1",
      state: "output-available",
      input: { action: "ensure", name: "Анна" },
      output: annotated,
    }

    expect(extractGoraMcpMeta(part)).toEqual({
      server: "gora-life",
      tool: "people",
    })

    const normalized = normalizeAcpMcpToolPart(part) as Record<string, unknown>
    expect(normalized.type).toBe("tool-mcp__gora-life__people")
  })

  it("normalises stream chunks: MCP: tool → mcp__gora-life__life_tool", () => {
    const chunk = normalizeAcpMcpStreamChunk({
      type: "tool-input-start",
      toolCallId: "c1",
      toolName: "MCP: tool",
    }) as Record<string, unknown>

    expect(chunk.toolName).toBe(`mcp__gora-life__${GORA_LIFE_FALLBACK_TOOL}`)
  })

  it("stream tool-output-available binds FIFO trace and annotates output", () => {
    const traces = makeResolver([
      {
        server: "gora-life",
        tool: "notes",
        args: { action: "search", query: "bmw" },
        result: { content: [{ type: "text", text: '{"hits":[]}' }] },
        recordedAt: Date.now(),
      },
    ])

    const chunk = normalizeAcpMcpStreamChunk(
      {
        type: "tool-output-available",
        toolCallId: "cursor-opaque-id",
        output: { success: true },
      },
      { traces },
    ) as Record<string, unknown>

    expect(extractGoraMcpMeta({ output: chunk.output })).toEqual({
      server: "gora-life",
      tool: "notes",
    })
    expect(traces.lookup("cursor-opaque-id")?.tool).toBe("notes")
  })

  it("does not let Grep parts steal Hub traces", () => {
    const traces = makeResolver([
      {
        server: "gora-life",
        tool: "diary",
        args: { action: "overview" },
        result: { ok: true },
        recordedAt: Date.now(),
      },
    ])

    const grepPart = {
      type: "tool-Grep pattern",
      toolCallId: "grep-1",
      state: "output-available",
      input: { pattern: "foo" },
    }

    const afterGrep = normalizeAcpMcpToolPart(grepPart, {
      normalizeState: true,
      traces,
    }) as Record<string, unknown>
    expect(afterGrep.type).toBe("tool-Grep pattern")

    const mcpPart = normalizeAcpMcpToolPart(
      {
        type: "tool-MCP: tool",
        toolCallId: "mcp-1",
        state: "output-available",
        input: {},
        output: { success: true },
      },
      { normalizeState: true, traces },
    ) as Record<string, unknown>

    expect(mcpPart.type).toBe("tool-mcp__gora-life__diary")
  })

  it("formats human labels", () => {
    expect(formatGoraLifeToolLabel("gora-life", "memory_graph")).toBe(
      "Gora · memory_graph",
    )
    expect(formatGoraLifeToolLabel("gora-life", "people", "ensure")).toBe(
      "Gora · people · ensure",
    )
    expect(formatGoraLifeToolLabel("gora-life", "life_tool")).toBe("Инструмент Gora")
  })

  it("normalises a full assistant message with mixed parts", () => {
    const traces = makeResolver([
      {
        server: "gora-life",
        tool: "memory_graph",
        args: { action: "search", query: "x" },
        result: { content: [{ type: "text", text: "{}" }] },
        recordedAt: 1,
      },
    ])

    const message = normalizeAcpMcpAssistantMessage(
      {
        role: "assistant",
        parts: [
          { type: "text", text: "Looking up…" },
          {
            type: "tool-MCP: tool",
            toolCallId: "t1",
            state: "output-available",
            input: {},
            output: { success: true },
          },
          {
            type: "tool-Thought",
            state: "output-available",
            input: { text: "hmm" },
          },
        ],
      },
      { normalizeState: true, traces },
    ) as { parts: Array<Record<string, unknown>> }

    expect(message.parts[1]?.type).toBe("tool-mcp__gora-life__memory_graph")
    expect(message.parts[2]?.type).toBe("tool-Thought")
  })
})

describe("OpenCode names for the in-process AI SDK tools server", () => {
  it("normalises a stuck-in-call speech part with the raw wrapper input to the mcp__ name", () => {
    const part = normalizeAcpMcpToolPart({
      type: "tool-acp-ai-sdk-tools_generate_speech",
      toolCallId: "c1",
      state: "call",
      input: { toolCallId: "c1", toolName: "acp-ai-sdk-tools_generate_speech", args: { text: "hi" } },
    }) as Record<string, unknown>
    expect(part.type).toBe("tool-mcp__acp-ai-sdk-tools__generate_speech")
    expect(part.input).toEqual({ text: "hi" })
  })

  it("does the same for any tool of that server, and leaves other hyphenated servers alone", () => {
    expect((normalizeAcpMcpToolPart({ type: "tool-acp-ai-sdk-tools_Task", toolCallId: "c2", input: { x: 1 } }) as { type: string }).type).toBe("tool-mcp__acp-ai-sdk-tools__Task")
    const other = { type: "tool-some-other_tool", toolCallId: "c3", input: { x: 1 } }
    expect(normalizeAcpMcpToolPart(other)).toBe(other)
  })
})
