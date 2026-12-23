import { expect, it } from "vitest"
import { createTransformer } from "../transform"
import type { UIMessageChunk } from "../types"

type ToolChunk = Extract<UIMessageChunk, { toolCallId: string }>

it("task_started then task_notification make one BackgroundTask part, call then result with the summary", () => {
  const transform = createTransformer()
  const summary = 'Background command "Run dev server" completed (exit code 0)'
  const chunks = [
    { type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "toolu_1", description: "Run dev server", task_type: "local_bash" },
    { type: "system", subtype: "task_notification", task_id: "b1", status: "completed", output_file: "/tmp/b1.output", summary },
    // A notification for a task this turn did not start gets its part first.
    { type: "system", subtype: "task_notification", task_id: "b2", status: "stopped", output_file: "", summary: "Stopped" },
  ].flatMap((msg) => Array.from(transform(msg))).filter((chunk): chunk is ToolChunk => "toolCallId" in chunk)

  expect(chunks.map((chunk) => `${chunk.type} ${chunk.toolCallId}`)).toEqual([
    "tool-input-available bgtask-b1",
    "tool-output-available bgtask-b1",
    "tool-input-available bgtask-b2",
    "tool-output-available bgtask-b2",
  ])
  expect(chunks[0]).toMatchObject({
    toolName: "BackgroundTask",
    input: { taskId: "b1", description: "Run dev server", taskType: "local_bash", toolUseId: "toolu_1" },
  })
  expect(chunks[1]).toMatchObject({ output: { status: "completed", summary, outputFile: "/tmp/b1.output" } })
  expect(chunks[3]).toMatchObject({ output: { status: "stopped", summary: "Stopped" } })
})

it("native ultracode: a turn whose workflow runs in the background keeps streaming after the first result", () => {
  // The order CLI 2.1.301 emits with --effort ultracode (seen live): the Workflow tool call, a first
  // result while the workflow runs, then its notification, a second init and the final answer.
  const transform = createTransformer()
  const assistant = (id: string, content: unknown[]) => ({ type: "assistant", uuid: id, session_id: "s1", message: { id, model: "claude-sonnet-5-5", content, usage: { input_tokens: 10, output_tokens: 5 } } })
  const messages = [
    { type: "system", subtype: "init", session_id: "s1", model: "claude-sonnet-5-5", tools: ["Workflow"], mcp_servers: [] },
    assistant("m1", [{ type: "tool_use", id: "toolu_w", name: "Workflow", input: { script: "…" } }]),
    { type: "system", subtype: "task_started", task_id: "w1", tool_use_id: "toolu_w", description: "workflow", task_type: "local_workflow" },
    assistant("m2", [{ type: "text", text: "The workflow is running in the background." }]),
    { type: "result", subtype: "success", session_id: "s1", usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.01 },
    { type: "system", subtype: "task_notification", task_id: "w1", status: "completed", output_file: "", summary: "workflow finished" },
    { type: "system", subtype: "init", session_id: "s1", model: "claude-sonnet-5-5", tools: ["Workflow"], mcp_servers: [] },
    assistant("m3", [{ type: "text", text: "Final answer: pong." }]),
    { type: "result", subtype: "success", session_id: "s1", usage: { input_tokens: 20, output_tokens: 9 }, total_cost_usd: 0.02 },
  ]
  const chunks = messages.flatMap((msg) => Array.from(transform(msg)))
  const types = chunks.map((chunk) => chunk.type)
  // One message: a single start, and nothing is cut at the first result.
  expect(types.filter((type) => type === "start")).toHaveLength(1)
  const texts = chunks.filter((chunk): chunk is Extract<UIMessageChunk, { type: "text-delta" }> => chunk.type === "text-delta").map((chunk) => chunk.delta)
  expect(texts.join("|")).toContain("The workflow is running in the background.")
  expect(texts.join("|")).toContain("Final answer: pong.")
  const firstFinish = types.indexOf("finish")
  expect(types.lastIndexOf("text-delta")).toBeGreaterThan(firstFinish)
  // The workflow is one background-task part, opened and closed.
  const tools = chunks.filter((chunk): chunk is ToolChunk => "toolCallId" in chunk && String(chunk.toolCallId).startsWith("bgtask-"))
  expect(tools.map((chunk) => chunk.type)).toEqual(["tool-input-available", "tool-output-available"])
  // The turn's last finish is the second result's: the final text is the answer, the totals are the session's.
  const finishes = chunks.filter((chunk): chunk is Extract<UIMessageChunk, { type: "finish" }> => chunk.type === "finish")
  expect(finishes).toHaveLength(2)
  const finalTextStart = chunks.filter((chunk): chunk is Extract<UIMessageChunk, { type: "text-start" }> => chunk.type === "text-start").at(-1)!
  expect(finishes[1]!.messageMetadata).toMatchObject({ totalCostUsd: 0.02, resultSubtype: "success", finalTextId: finalTextStart.id })
})

it("a tool a subagent calls names the Task call that spawned it (parentToolCallId on the call chunk)", () => {
  const transform = createTransformer()
  const assistant = (id: string, parent: string | null, content: unknown[]) => ({
    type: "assistant", uuid: id, session_id: "s1", parent_tool_use_id: parent,
    message: { id, model: "claude-sonnet-5-5", content, usage: { input_tokens: 1, output_tokens: 1 } },
  })
  const calls = [
    assistant("m1", null, [{ type: "tool_use", id: "toolu_task", name: "Task", input: { prompt: "go" } }]),
    assistant("m2", "toolu_task", [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/a" } }]),
  ].flatMap((msg) => Array.from(transform(msg))).filter((chunk): chunk is ToolChunk => chunk.type === "tool-input-available")
  const custom = (chunk: ToolChunk) => (chunk as { providerMetadata?: { custom?: Record<string, unknown> } }).providerMetadata?.custom
  expect(custom(calls[0]!)?.parentToolCallId).toBeUndefined()
  expect(custom(calls[1]!)).toMatchObject({ parentToolCallId: "toolu_task" })
  expect(calls[1]!.toolCallId).toBe("toolu_task:toolu_read")
})

it("result metadata carries the last main call's context and the main model's window; a compaction empties it", () => {
  const transform = createTransformer()
  const call = (id: string, usage: Record<string, number>, parent: string | null = null) => ({ type: "assistant", uuid: id, session_id: "s1", parent_tool_use_id: parent, message: { id, model: "claude-opus-5-5", content: [{ type: "text", text: id }], usage } })
  const finish = (messages: unknown[]) => {
    const chunks = messages.flatMap((msg) => Array.from(transform(msg)))
    return chunks.filter((chunk): chunk is Extract<UIMessageChunk, { type: "finish" }> => chunk.type === "finish").at(-1)!.messageMetadata
  }
  // Three calls of one tool loop each report the whole context; the result's usage is their sum.
  const metadata = finish([
    call("a", { input_tokens: 3, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 500, output_tokens: 40 }),
    call("sub", { input_tokens: 9, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 0, output_tokens: 5 }, "toolu_task"),
    call("b", { input_tokens: 2, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 1_000, output_tokens: 60 }),
    { type: "result", subtype: "success", session_id: "s1", usage: { input_tokens: 5, cache_read_input_tokens: 250_000, cache_creation_input_tokens: 1_500, output_tokens: 100 }, modelUsage: { "claude-opus-5-5": { contextWindow: 1_000_000 }, "claude-haiku-5": { contextWindow: 200_000 } }, total_cost_usd: 1 },
  ])
  expect(metadata).toMatchObject({ contextTokens: 151_002, modelContextWindow: 1_000_000 })

  const compacted = finish([
    call("c", { input_tokens: 2, cache_read_input_tokens: 190_000, cache_creation_input_tokens: 0, output_tokens: 10 }),
    { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 190_000 } },
    { type: "result", subtype: "success", session_id: "s1", usage: { input_tokens: 2, cache_read_input_tokens: 190_000, output_tokens: 10 }, total_cost_usd: 1 },
  ])
  expect(compacted).toMatchObject({ contextTokens: 0 })

  // Zeroed usage (OpenRouter) is not a reading.
  const zeroed = finish([call("d", { input_tokens: 0, output_tokens: 0 }), { type: "result", subtype: "success", session_id: "s1", usage: {}, total_cost_usd: 0 }])
  expect(zeroed?.contextTokens).toBeUndefined()
})

it("one compaction is one card, however often the CLI repeats that it is compacting", () => {
  const transform = createTransformer()
  const busy = { type: "system", subtype: "status", status: "compacting" }
  const chunks = [busy, busy, busy, { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 190_000 } }]
    .flatMap((msg) => Array.from(transform(msg))).filter((chunk): chunk is ToolChunk => "toolCallId" in chunk)
  expect(chunks.map((c) => c.type)).toEqual(["tool-input-available", "tool-output-available"])
  expect(chunks[0]!.toolCallId).toBe(chunks[1]!.toolCallId)
})
