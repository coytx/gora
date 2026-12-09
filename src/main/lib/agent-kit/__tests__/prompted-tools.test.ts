import { tool } from "ai"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { compatibleLanguageModel } from "../../openai-compatible/runtime"
import { streamCompatibleTurn } from "../../openai-compatible/stream"
import { envelopeSchema, promptWithoutToolParts, toolSignature, toolsPromptBlock, withPromptedTools } from "../prompted-tools"
import { withTextToolCalls } from "../text-tool-calls"
import { wrapLanguageModel } from "ai"

const enc = new TextEncoder()
const sse = (events: Array<[Record<string, unknown>, string?]>) => new Response(new ReadableStream<Uint8Array>({ start(controller) {
  for (const [delta, finish] of events) controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`))
  controller.enqueue(enc.encode("data: [DONE]\n\n"))
  controller.close()
} }), { headers: { "content-type": "text/event-stream" } })
const say = (...parts: string[]) => () => sse([...parts.map((p) => [{ role: "assistant", content: p }] as [Record<string, unknown>]), [{}, "stop"]])

const readTool = () => tool({ description: "Read a file.", inputSchema: z.object({ file_path: z.string(), offset: z.number().optional() }), execute: async ({ file_path }) => `contents of ${file_path}` })

/** A scripted endpoint: replies in order, the requests kept. */
function endpoint(...replies: Array<() => Response>) {
  const requests: any[] = []
  const fetcher: any = async (_url: string, init: any) => { requests.push(JSON.parse(String(init.body))); return (replies[requests.length - 1] ?? replies.at(-1)!)() }
  return { fetcher, requests }
}

async function runTurn(model: any, tools: Record<string, any>) {
  let failed = false
  const reader = streamCompatibleTurn({
    model, system: "You are an agent.", messages: [{ role: "user", content: "read a.ts" }], tools,
    abortSignal: new AbortController().signal, originalMessages: [], modelId: "m", providerId: "openai:fixture", startedAt: Date.now(),
    isFailed: () => failed, onStreamError: () => { failed = true }, errorText: String, onFinish: async () => {},
  })
  const chunks: any[] = []
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value) }
  return chunks
}
const guarded = (tools: Record<string, any>) => tools

describe("tools described in the prompt", () => {
  const tools = [{ type: "function" as const, name: "Read", description: "Read a file.\nSecond line.", inputSchema: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "number" }, mode: { enum: ["a", "b"] }, paths: { type: "array", items: { type: "string" } } }, required: ["file_path"] } }]
  it("a signature is a few words per tool", () => {
    expect(toolSignature(tools[0]!)).toBe('Read(file_path: string, offset?: number, mode?: "a" | "b", paths?: string[]) - Read a file. Second line.')
    expect(toolsPromptBlock(tools, "text")).toContain("<tool_call>")
    expect(toolsPromptBlock(tools, "constrained")).toContain('{"final"')
  })
  it("earlier calls and results are replayed as text, results merged into one user message", () => {
    const prompt: any = [
      { role: "system", content: "s" },
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "text", text: "Reading." }, { type: "tool-call", toolCallId: "1", toolName: "Read", input: '{"file_path":"a"}' }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "1", toolName: "Read", output: { type: "text", value: "AAA" } }] },
    ]
    const out: any[] = promptWithoutToolParts(prompt, "text") as any
    expect(out[2].content.at(-1).text).toContain('<tool_call>\n{"name":"Read","arguments":{"file_path":"a"}}\n</tool_call>')
    expect(out[3]).toMatchObject({ role: "user" })
    expect(out[3].content[0].text).toContain('<tool_response name="Read">\nAAA\n</tool_response>')
    const envelope: any[] = promptWithoutToolParts(prompt, "constrained") as any
    expect(envelope[2].content.at(-1).text).toBe('{"tool":"Read","arguments":{"file_path":"a"}}')
  })
  it("the envelope schema allows each tool or a final answer", () => {
    const schema: any = envelopeSchema(tools)
    expect(schema.anyOf).toHaveLength(2)
    expect(schema.anyOf[0].properties.tool).toEqual({ const: "Read" })
    expect(schema.anyOf[0].properties.arguments.properties.file_path).toEqual({ type: "string" })
  })
})

describe("a turn on a model that cannot call tools", () => {
  it("text mode: the request carries no tools, the model's printed call runs the tool, the result goes back as text, the answer streams", async () => {
    const e = endpoint(say('Let me read it.\n<tool_call>{"name": "Read", "arguments": {"file_path": "a.ts"}}</tool_call>'), say("The file says: contents of a.ts."))
    const model = withPromptedTools(compatibleLanguageModel({ id: "openai:fixture", baseUrl: "https://fixture.invalid/v1" }, "m", e.fetcher), { mode: "text", providerKey: "openai:fixture" })
    const chunks = await runTurn(model, guarded({ Read: readTool() }))
    expect(e.requests[0].tools).toBeUndefined()
    expect(e.requests[0].tool_choice).toBeUndefined()
    expect(e.requests[0].messages[0].content).toContain("Read(file_path: string, offset?: number)")
    expect(chunks.some((c) => c.type === "tool-output-available" && c.output === "contents of a.ts")).toBe(true)
    expect(JSON.stringify(e.requests[1].messages)).toContain("<tool_response name=")
    expect(JSON.stringify(e.requests[1].messages)).toContain("contents of a.ts")
    expect(e.requests[1].tools).toBeUndefined()
    expect(chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("")).toContain("The file says")
  })

  it("constrained mode: the request carries the JSON schema, the envelope runs the tool, `final` is the answer text", async () => {
    const e = endpoint(say('{"tool": "Read", "arguments": {"file_path": "b.ts"}}'), say('{"final": "Done: b.ts read."}'))
    const model = withPromptedTools(compatibleLanguageModel({ id: "openai:fixture", baseUrl: "https://fixture.invalid/v1" }, "m", e.fetcher), { mode: "constrained", providerKey: "openai:fixture" })
    const chunks = await runTurn(model, guarded({ Read: readTool() }))
    const format = e.requests[0].response_format
    expect(format.type).toBe("json_schema")
    expect(format.json_schema.schema.anyOf.map((entry: any) => entry.properties.tool?.const ?? "final")).toEqual(["Read", "final"])
    expect(chunks.some((c) => c.type === "tool-output-available" && c.output === "contents of b.ts")).toBe(true)
    const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("")
    expect(text).toBe("Done: b.ts read.")
  })

  it("a request without tools (a summary) is left alone, even in constrained mode", async () => {
    const e = endpoint(say("a summary"))
    const model = withPromptedTools(compatibleLanguageModel({ id: "openai:fixture", baseUrl: "https://fixture.invalid/v1" }, "m", e.fetcher), { mode: "constrained", providerKey: "openai:fixture" })
    const { streamText } = await import("ai")
    const out = streamText({ model, prompt: "summarize" })
    expect(await out.text).toBe("a summary")
    expect(e.requests[0].response_format).toBeUndefined()
  })

  it("native mode with the marker reader: a call the model slipped into its text still runs", async () => {
    const e = endpoint(say('<tool_call>{"name":"Read","arguments":{"file_path":"c.ts"}}</tool_call>'), say("ok"))
    const model = wrapLanguageModel({ model: compatibleLanguageModel({ id: "openai:fixture", baseUrl: "https://fixture.invalid/v1" }, "m", e.fetcher) as any, middleware: withTextToolCalls({ mode: "marker" }) })
    const chunks = await runTurn(model as any, guarded({ Read: readTool() }))
    expect(e.requests[0].tools[0].function.name).toBe("Read")
    expect(chunks.some((c) => c.type === "tool-output-available" && c.output === "contents of c.ts")).toBe(true)
  })
})
