import { describe, expect, it } from "vitest"
import { barSegments, buildContextBreakdown, ESTIMATE, normalizeContextReport, rowOfCategory, splitMcpTool } from "../context-breakdown"

const sdkAnswer = {
  categories: [
    { name: "System prompt", tokens: 2900, color: "x" },
    { name: "System tools", tokens: 14000 },
    { name: "MCP tools", tokens: 3200 },
    { name: "Custom agents", tokens: 100 },
    { name: "Memory files", tokens: 900 },
    { name: "Skills", tokens: 500 },
    { name: "Messages", tokens: 40000 },
    { name: "Free space", tokens: 100000 },
    { name: "Autocompact buffer", tokens: 33000 },
  ],
  totalTokens: 61500,
  maxTokens: 200000,
  memoryFiles: [{ path: "/p/CLAUDE.md", type: "Project", tokens: 900 }, { path: 4 }],
  mcpTools: [{ name: "search", serverName: "web", tokens: 200 }],
}

describe("normalizeContextReport", () => {
  it("reads the SDK's categories into rows and keeps the lists", () => {
    const report = normalizeContextReport(sdkAnswer)!
    expect(report.rows).toMatchObject({ systemPrompt: 2900, systemTools: 14000, mcpTools: 3200, memoryFiles: 900, skills: 500, messages: 40000, autocompactBuffer: 33000 })
    expect(report.rows).not.toHaveProperty("free")
    expect(report.window).toBe(200000)
    expect(report.memoryFiles).toEqual([{ path: "/p/CLAUDE.md", tokens: 900 }])
    expect(report.mcpTools).toEqual([{ name: "search", serverName: "web", tokens: 200 }])
  })
  it("refuses an answer without a known category", () => {
    expect(normalizeContextReport(null)).toBeNull()
    expect(normalizeContextReport({ categories: [{ name: "Custom agents", tokens: 5 }] })).toBeNull()
    expect(normalizeContextReport({ categories: [{ name: "Messages", tokens: -1 }] })).toBeNull()
  })
  it("maps names", () => {
    expect(rowOfCategory("MCP instructions")).toBe("mcpInstructions")
    expect(rowOfCategory("Free space")).toBe("free")
    expect(rowOfCategory("Whatever")).toBeNull()
  })
})

describe("buildContextBreakdown", () => {
  it("uses the engine's report as readings", () => {
    const b = buildContextBreakdown({ provider: "claude-code", used: 61500, window: 200000, report: normalizeContextReport(sdkAnswer) })
    expect(b.source).toBe("reported")
    expect(b.percent).toBe(30.8)
    expect(b.rows.map((r) => r.id)).toEqual(["systemPrompt", "systemTools", "mcpTools", "mcpInstructions", "skills", "memoryFiles", "messages", "autocompactBuffer", "free"])
    expect(b.rows.find((r) => r.id === "free")!.tokens).toBe(200000 - 61500 - 33000)
    expect(b.mcpToolCount).toBe(1)
  })
  it("estimates a Claude Code session from its init and puts the rest into messages", () => {
    const b = buildContextBreakdown({
      provider: "claude-code", used: 20000, window: 200000,
      tools: ["Read", "Bash", "mcp__web__search", "mcp__web__fetch"], skills: ["a", "b"], memoryFiles: [{ name: "CLAUDE.md", bytes: 4000 }],
    })
    expect(b.source).toBe("estimated")
    const tokens = Object.fromEntries(b.rows.map((r) => [r.id, r.tokens]))
    expect(tokens.systemTools).toBe(2 * ESTIMATE.perBuiltinTool)
    expect(tokens.mcpTools).toBe(2 * ESTIMATE.perMcpTool)
    expect(tokens.memoryFiles).toBe(1000)
    expect(tokens.messages).toBe(20000 - (3000 + 700 + 400 + 120 + 1000))
    expect(tokens.free).toBe(200000 - 20000 - 33000)
    expect(b.mcpToolCount).toBe(2)
    expect(b.mcpTools[0]).toEqual({ serverName: "web", name: "search" })
  })
  it("never lets the fixed part exceed what is used", () => {
    const b = buildContextBreakdown({ provider: "claude-code", used: 1000, window: 200000, tools: ["Read"] })
    expect(b.rows.find((r) => r.id === "messages")!.tokens).toBe(0)
  })
  it("gives other engines the total alone, and no percent without a window", () => {
    const b = buildContextBreakdown({ provider: "codex", used: 5000, window: null })
    expect(b).toMatchObject({ source: "total", rows: [], percent: null })
  })
  it("draws no segment for free space", () => {
    const b = buildContextBreakdown({ provider: "claude-code", used: 20000, window: 200000, tools: ["Read"] })
    expect(barSegments(b).some((r) => r.id === "free")).toBe(false)
  })
  it("splits MCP tool ids", () => {
    expect(splitMcpTool("mcp__a_b__do__it")).toEqual({ serverName: "a_b", name: "do__it" })
    expect(splitMcpTool("Read")).toEqual({ name: "Read" })
  })
})

describe("latestContextReport", () => {
  it("takes the newest report and skips answers without one", async () => {
    const { latestContextReport } = await import("../context-breakdown")
    const a = { rows: { messages: 1 } }
    const b = { rows: { messages: 2 } }
    const msgs = [
      { role: "assistant", metadata: { contextReport: a } },
      { role: "user" },
      { role: "assistant", metadata: { contextReport: b } },
      { role: "assistant", metadata: { inputTokens: 5 } },
    ]
    expect(latestContextReport(msgs)).toBe(b)
    expect(latestContextReport([{ role: "assistant", metadata: { contextReport: "x" } }])).toBeNull()
    expect(latestContextReport([])).toBeNull()
  })
})
