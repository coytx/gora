import { describe, expect, it } from "vitest"
import { compatibleHistory, windowCompatibleHistory } from "../../openai-compatible/runtime"
import { needsUniqueToolCallId, uniquePartIds } from "../../openai-compatible/stream"
import { assistantToolMessages, INTERRUPTED_CALL_RESULT } from "../history"
import { addStepCost, usageMetadata } from "../usage"

const opts = { recentChars: 1000, oldChars: 100, recent: true, usedIds: new Set<string>() }
const fresh = () => ({ ...opts, usedIds: new Set<string>() })

describe("earlier tool calls come back as real tool messages", () => {
  const message = {
    role: "assistant",
    parts: [
      { type: "step-start" },
      { type: "text", text: "Let me look." },
      { type: "tool-Read", toolCallId: "call_1", state: "output-available", input: { file_path: "a.ts" }, output: "1\tconst a = 1" },
      { type: "step-start" },
      { type: "tool-Edit", toolCallId: "call_2", state: "output-error", input: { file_path: "a.ts" }, errorText: "old_string was not found" },
      { type: "tool-Bash", toolCallId: "call_3", state: "input-available", input: { command: "npm test" } },
      { type: "step-start" },
      { type: "text", text: "Done." },
    ],
  }

  it("a call and its result per step, an error as an error, an unfinished call as interrupted with its effect unknown", () => {
    const out = assistantToolMessages(message, fresh())!
    expect(out.map((m) => m.role)).toEqual(["assistant", "tool", "assistant", "tool", "assistant"])
    expect((out[0]!.content as any[]).map((p) => p.type)).toEqual(["text", "tool-call"])
    expect((out[1]!.content as any[])[0]).toMatchObject({ type: "tool-result", toolCallId: "call_1", toolName: "Read", output: { type: "text", value: "1\tconst a = 1" } })
    const second = out[3]!.content as any[]
    expect(second[0]).toMatchObject({ toolCallId: "call_2", output: { type: "error-text", value: "old_string was not found" } })
    expect(second[1]).toMatchObject({ toolCallId: "call_3", output: { type: "error-text", value: INTERRUPTED_CALL_RESULT } })
    expect(out[4]).toEqual({ role: "assistant", content: "Done." })
  })

  it("a stored message (canonical states result and call) replays the same way", () => {
    const out = assistantToolMessages({ parts: [
      { type: "tool-Read", toolCallId: "r1r1r1r1r1r1", state: "result", input: { file_path: "a" }, output: "text" },
      { type: "tool-Bash", toolCallId: "b1b1b1b1b1b1", state: "call", input: { command: "x" } },
    ] }, fresh())!
    expect(out.map((m) => m.role)).toEqual(["assistant", "tool"])
    expect((out[1]!.content as any[]).map((r) => r.output.value)).toEqual(["text", INTERRUPTED_CALL_RESULT])
  })

  it("repeated ids (a local model numbers its calls call_0, call_1 in every turn) become distinct, so no server sees a duplicate", () => {
    const used = new Set<string>()
    const first = assistantToolMessages({ parts: [{ type: "tool-Read", toolCallId: "call_0", state: "output-available", input: {}, output: "a" }] }, { ...opts, usedIds: used })!
    const second = assistantToolMessages({ parts: [{ type: "tool-Read", toolCallId: "call_0", state: "output-available", input: {}, output: "b" }] }, { ...opts, usedIds: used })!
    expect((first[0]!.content as any[])[0].toolCallId).toBe("call_0")
    expect((second[0]!.content as any[])[0].toolCallId).toBe("call_0~2")
    expect((second[1]!.content as any[])[0].toolCallId).toBe("call_0~2")
  })

  it("another engine's calls and names an endpoint would refuse stay text (a chat can change engines)", () => {
    const claude = { role: "assistant", metadata: { provider: "claude-code" }, parts: [{ type: "tool-Read", toolCallId: "toolu_01abc", state: "result", input: {}, output: "x" }] }
    expect(assistantToolMessages(claude, fresh())).toBeNull()
    const codex = { metadata: { provider: "openai:local" }, parts: [{ type: "tool-Web search", toolCallId: "ws_1", state: "result", input: {}, output: "x" }] }
    expect(assistantToolMessages(codex, fresh())).toBeNull()
    const own = { metadata: { provider: "openai:local" }, parts: [{ type: "tool-Read", toolCallId: "r1r1r1r1r1r1", state: "result", input: {}, output: "x" }] }
    expect(assistantToolMessages(own, fresh())).not.toBeNull()
    expect(compatibleHistory([{ role: "user", parts: [{ type: "text", text: "q" }] }, claude], { nativeTools: true }).map((m) => m.role)).toEqual(["user", "assistant"])
  })

  it("a message without tool calls is left to the text path; long outputs are cut", () => {
    expect(assistantToolMessages({ parts: [{ type: "text", text: "hi" }] }, fresh())).toBeNull()
    const out = assistantToolMessages({ parts: [{ type: "tool-Read", toolCallId: "x1x1x1x1x1x1", state: "output-available", input: {}, output: "q".repeat(5000) }] }, { ...opts, recentChars: 300, usedIds: new Set() })!
    expect(((out[1]!.content as any[])[0].output.value as string).length).toBeLessThan(400)
  })

  it("compatibleHistory with nativeTools replays them; without it the text lines of before stay", () => {
    const stored = [{ role: "user", parts: [{ type: "text", text: "fix it" }] }, message, { role: "user", parts: [{ type: "text", text: "go on" }] }]
    const native = compatibleHistory(stored, { nativeTools: true })
    expect(native.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant", "user"])
    const legacy = compatibleHistory(stored)
    expect(legacy.map((m) => m.role)).toEqual(["user", "assistant", "user"])
    expect(JSON.stringify(legacy)).toContain("Previous tool result")
  })

  it("the window counts tool calls and results, never starts on a tool result, and keeps the first message", () => {
    const many: any[] = [{ role: "user", parts: [{ type: "text", text: "BRIEF" }] }]
    for (let i = 0; i < 30; i++) many.push({ role: "assistant", parts: [{ type: "tool-Read", toolCallId: `id-${i}-aaaaaa`, state: "output-available", input: {}, output: "w".repeat(4000) }] }, { role: "user", parts: [{ type: "text", text: `q${i}` }] })
    const windowed = windowCompatibleHistory(compatibleHistory(many, { nativeTools: true, toolChars: 4000, oldToolChars: 4000 }), 6000)
    expect(windowed.omitted).toBeGreaterThan(0)
    expect(JSON.stringify(windowed.messages[0])).toContain("BRIEF")
    expect(windowed.messages[0]!.role).toBe("user")
    const roles = windowed.messages.map((m) => m.role)
    expect(roles.at(-1)).toBe("user")
    // A tool message is always right after the assistant message that made the call.
    roles.forEach((role, i) => { if (role === "tool") expect(roles[i - 1]).toBe("assistant") })
  })
})

describe("tool call ids", () => {
  it("a made-up id is replaced; a random one is kept", () => {
    for (const id of ["call_0", "call_12", "0", "1", "functions.Read:0", "tool_1", "read:3", "abc"]) expect(needsUniqueToolCallId(id), id).toBe(true)
    for (const id of ["call_Zx9QpLm3Rt7UvWc2Ab4Cd6Ef", "toolu_01A09q90qw90lq917835lq9", "xK9mPq2aB", "chatcmpl-tool-8f3a9c1b2d4e"]) expect(needsUniqueToolCallId(id), id).toBe(false)
  })
  it("text parts get ids that differ by step and by stream", () => {
    const a = uniquePartIds("aaaaaa"); const b = uniquePartIds("bbbbbb")
    expect([a({ type: "start-step" }), a({ type: "text-start", id: "txt-0" })].pop()).toEqual({ type: "text-start", id: "txt-0-aaaaaa1" })
    expect(b({ type: "text-start", id: "txt-0" })).toEqual({ type: "text-start", id: "txt-0-bbbbbb0" })
  })
})

describe("usage", () => {
  it("the metadata carries tokens (summaries included) and the cost only when the endpoint reported one", () => {
    const totals = { cost: 0, hasCost: false }
    expect(usageMetadata({ inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }, totals)).toEqual({ inputTokens: 1000, outputTokens: 200, totalTokens: 1200 })
    addStepCost(totals, { usage: { raw: { cost: 0.0123 } } })
    addStepCost(totals, { providerMetadata: { openrouter: { usage: { cost: 0.0077 } } } })
    expect(usageMetadata({ inputTokens: 1000, outputTokens: 200, reasoningTokens: 50 }, totals, { inputTokens: 300, outputTokens: 40 })).toEqual({ inputTokens: 1300, outputTokens: 240, totalTokens: 1540, reasoningTokens: 50, totalCostUsd: 0.02 })
    expect(usageMetadata(undefined, { cost: 0, hasCost: false })).toEqual({})
  })
})
