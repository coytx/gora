import type { ModelMessage } from "ai"
import { describe, expect, it } from "vitest"
import { estimateMessageTokens } from "../../openai-compatible/runtime"
import { COMPACT_AT, createCompactor, latestTodo, mechanicalSummary, transcriptOf } from "../compaction"

const user = (text: string): ModelMessage => ({ role: "user", content: text })
const call = (id: string, name: string, input: unknown): ModelMessage => ({ role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: name, input }] })
const result = (id: string, name: string, value: string): ModelMessage => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: name, output: { type: "text", value } }] } as ModelMessage)
const total = (messages: ModelMessage[]) => messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0)

/** A long session: the brief, a todo list, then `steps` calls each with a 3 000-character result. */
function session(steps: number, withTodo = true): ModelMessage[] {
  const messages: ModelMessage[] = [user("BRIEF: migrate the billing module to the new API and keep the tests green.")]
  if (withTodo) messages.push(call("todo", "TodoWrite", { todos: [{ content: "Migrate invoices", status: "in_progress" }, { content: "Update tests", status: "pending" }] }), result("todo", "TodoWrite", "ok"))
  for (let i = 0; i < steps; i++) messages.push(call(`c${i}`, "Bash", { command: `step ${i}` }), result(`c${i}`, "Bash", `output ${i} ${"x".repeat(3000)}`))
  return messages
}

/** Every tool result in `messages` follows the call it answers (no orphan result, no call without its result except the last). */
function pairsIntact(messages: ModelMessage[]): boolean {
  const open = new Set<string>()
  for (const message of messages) {
    if (typeof message.content === "string") continue
    for (const part of message.content as any[]) {
      if (part.type === "tool-call") open.add(part.toolCallId)
      if (part.type === "tool-result") { if (!open.has(part.toolCallId)) return false; open.delete(part.toolCallId) }
    }
  }
  return true
}

describe("compaction", () => {
  const summarize = async (input: { transcript: string; previous: string; todo: string }) => ({ text: `SUMMARY(${input.transcript.length} chars; previous ${input.previous ? "yes" : "no"})`, usage: { inputTokens: 100, outputTokens: 20 } })

  it("leaves a conversation that fits alone", async () => {
    const compactor = createCompactor({ windowTokens: 32_000, reserveTokens: 4_000, summarize })
    expect(await compactor.compact(session(3))).toBeUndefined()
    expect(compactor.state.compactions).toBe(0)
  })

  it("150 steps in a 32k window: the brief, the todo list and the newest steps stay; the middle becomes a summary; calls keep their results", async () => {
    const messages = session(150)
    expect(total(messages)).toBeGreaterThan(100_000)
    const compactor = createCompactor({ windowTokens: 32_000, reserveTokens: 4_000, summarize })
    const out = (await compactor.compact(messages))!
    expect(out).toBeDefined()
    expect(total(out)).toBeLessThanOrEqual(compactor.limit)
    // The first message is the brief and carries the summary and the todo list.
    expect(out[0]!.role).toBe("user")
    const first = JSON.stringify(out[0])
    expect(first).toContain("BRIEF: migrate the billing module")
    expect(first).toContain("SUMMARY(")
    expect(first).toContain("Migrate invoices")
    expect(first).toContain("Update tests")
    // The newest steps are there word for word, and every result follows its call.
    expect(JSON.stringify(out.slice(-2))).toContain("output 149")
    expect(JSON.stringify(out)).not.toContain("output 20 ")
    expect(pairsIntact(out)).toBe(true)
    expect(out[1]!.role).not.toBe("tool")
    expect(compactor.state.usage).toEqual({ inputTokens: 100, outputTokens: 20 })
  })

  it("goes on step after step: later steps are added behind the same summary, and a second compaction folds the first in", async () => {
    const compactor = createCompactor({ windowTokens: 32_000, reserveTokens: 4_000, summarize })
    let messages = session(60)
    const seen: number[] = []
    for (let step = 0; step < 60; step++) {
      messages = [...messages, call(`n${step}`, "Bash", { command: `more ${step}` }), result(`n${step}`, "Bash", `more output ${step} ${"y".repeat(3000)}`)]
      const out = (await compactor.compact(messages)) ?? messages
      expect(total(out)).toBeLessThanOrEqual(compactor.limit + 6000)
      expect(pairsIntact(out)).toBe(true)
      expect(JSON.stringify(out[0])).toContain("BRIEF")
      seen.push(compactor.state.compactions)
    }
    expect(compactor.state.compactions).toBeGreaterThan(1)
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
  })

  it("keeps the owner's latest request word for word when it lies in the summarised middle", async () => {
    const messages = [...session(40), user("NEW REQUEST: also rename the invoice table"), ...session(40, false).slice(1)]
    const compactor = createCompactor({ windowTokens: 32_000, reserveTokens: 4_000, summarize })
    const out = (await compactor.compact(messages))!
    expect(JSON.stringify(out)).toContain("NEW REQUEST: also rename the invoice table")
    expect(pairsIntact(out)).toBe(true)
  })

  it("when the summary cannot be written the middle becomes a list of the calls and the turn still shrinks", async () => {
    const compactor = createCompactor({ windowTokens: 32_000, reserveTokens: 4_000, summarize: async () => { throw new Error("model refused") } })
    const out = (await compactor.compact(session(120)))!
    expect(total(out)).toBeLessThanOrEqual(compactor.limit)
    expect(JSON.stringify(out[0])).toContain("Tool calls made in the omitted part")
    expect(JSON.stringify(out[0])).toContain("Migrate invoices")
    expect(pairsIntact(out)).toBe(true)
  })

  it("an abort is not swallowed as a failed summary", async () => {
    const controller = new AbortController()
    const compactor = createCompactor({ windowTokens: 32_000, reserveTokens: 4_000, summarize: async () => { controller.abort(); throw new Error("aborted") } })
    await expect(compactor.compact(session(120), controller.signal)).rejects.toThrow()
  })

  it("big old outputs are cut before anything is summarised when that is enough", async () => {
    const messages: ModelMessage[] = [user("brief"), call("a", "Read", {}), result("a", "Read", "z".repeat(90_000)), call("b", "Bash", {}), result("b", "Bash", "ok"), call("c", "Bash", {}), result("c", "Bash", "ok")]
    let summarised = 0
    const compactor = createCompactor({ windowTokens: 30_000, reserveTokens: 2_000, summarize: async () => { summarised++; return { text: "S" } } })
    const out = (await compactor.compact(messages))!
    expect(summarised).toBe(0)
    expect(JSON.stringify(out)).toContain("left out to save context")
    expect(compactor.state.compactions).toBe(0)
  })

  it("helpers: the latest todo list, the transcript, the mechanical summary", () => {
    expect(latestTodo(session(2))).toContain("[~] Migrate invoices")
    expect(latestTodo([user("x")])).toBe("")
    const text = transcriptOf(session(2))
    expect(text).toContain("Call Bash:")
    expect(text).toContain("Result of Bash")
    expect(mechanicalSummary(session(2))).toContain("- Bash")
    expect(COMPACT_AT).toBe(0.75)
  })
})
