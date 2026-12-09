import { wrapLanguageModel } from "ai"
import { describe, expect, it } from "vitest"
import { balancedEnd, markerIndex, parseLooseJson, parseTextToolCalls, withTextToolCalls } from "../text-tool-calls"

const NAMES = ["Read", "Write", "Edit", "Bash", "Grep", "Glob"]
const parse = (text: string, options: Parameters<typeof parseTextToolCalls>[2] = {}) => parseTextToolCalls(text, NAMES, options)

describe("balanced scanning and loose JSON", () => {
  it("finds the end of an object past braces inside strings and stray closers", () => {
    const text = '{"a": "}", "b": {"c": [1, 2]}} trailing }'
    expect(text.slice(0, balancedEnd(text, 0))).toBe('{"a": "}", "b": {"c": [1, 2]}}')
    expect(balancedEnd('{"never": "closed"', 0)).toBe(-1)
  })
  it("forgives trailing commas, single quotes, Python literals and bare keys", () => {
    expect(parseLooseJson("{'name': 'Read', 'arguments': {'file_path': 'a.ts',},}")).toEqual({ name: "Read", arguments: { file_path: "a.ts" } })
    expect(parseLooseJson('{"ok": True, "none": None}')).toEqual({ ok: true, none: null })
    expect(parseLooseJson("{name: \"x\"}")).toEqual({ name: "x" })
    expect(parseLooseJson("not json at all")).toBeUndefined()
  })
})

describe("parseTextToolCalls", () => {
  it("reads Hermes <tool_call> blocks, several in one answer, and leaves the prose", () => {
    const parsed = parse('I will look.\n<tool_call>\n{"name": "Read", "arguments": {"file_path": "a.ts"}}\n</tool_call>\n<tool_call>{"name":"Grep","arguments":{"pattern":"x"}}</tool_call>')
    expect(parsed.calls).toEqual([{ name: "Read", input: { file_path: "a.ts" } }, { name: "Grep", input: { pattern: "x" } }])
    expect(parsed.text).toBe("I will look.")
  })
  it("reads a call whose closing tag was cut off, and one wrapped in stray brackets", () => {
    expect(parse('<tool_call>{"name": "Bash", "arguments": {"command": "ls"}}').calls).toEqual([{ name: "Bash", input: { command: "ls" } }])
    expect(parse('<tool_call>\n]]} {"name": "Bash", "arguments": {"command": "echo {x}"}} ]\n</tool_call>').calls).toEqual([{ name: "Bash", input: { command: "echo {x}" } }])
    expect(parse('Use {braces} and [lists] freely. <tool_call>{"name":"Read","arguments":{"file_path":"b"}}</tool_call>').calls[0]).toEqual({ name: "Read", input: { file_path: "b" } })
  })
  it("reads the Qwen-coder function tags with typed parameters", () => {
    const parsed = parse("<tool_call>\n<function=Edit>\n<parameter=file_path>\nsrc/a.ts\n</parameter>\n<parameter=old_string>\nfoo(1)\n</parameter>\n<parameter=replace_all>\ntrue\n</parameter>\n</function>\n</tool_call>")
    expect(parsed.calls).toEqual([{ name: "Edit", input: { file_path: "src/a.ts", old_string: "foo(1)", replace_all: true } }])
    expect(parse("<function=Bash><parameter=command>ls -la</parameter></function>").calls[0]).toEqual({ name: "Bash", input: { command: "ls -la" } })
  })
  it("reads Mistral and Llama markers", () => {
    expect(parse('[TOOL_CALLS][{"name": "Glob", "arguments": {"pattern": "**/*.ts"}}]').calls).toEqual([{ name: "Glob", input: { pattern: "**/*.ts" } }])
    expect(parse('<|python_tag|>{"name": "Read", "parameters": {"file_path": "x"}}').calls).toEqual([{ name: "Read", input: { file_path: "x" } }])
    expect(parse('<|python_tag|>read_file(file_path="y.md")').calls).toEqual([{ name: "Read", input: { file_path: "y.md" } }])
  })
  it("reads LFM's pythonic list and resolves aliases", () => {
    const parsed = parse('<|tool_call_start|>[read_file(file_path="a.ts", offset=10), bash(command="npm test")]<|tool_call_end|>')
    expect(parsed.calls).toEqual([{ name: "Read", input: { file_path: "a.ts", offset: 10 } }, { name: "Bash", input: { command: "npm test" } }])
  })
  it("reads loose forms only when asked: a fence, a bare object, a function-style line", () => {
    const fenced = 'Let me check.\n```json\n{"name": "Read", "arguments": {"file_path": "a"}}\n```'
    expect(parse(fenced).calls).toEqual([])
    expect(parse(fenced, { loose: true }).calls).toEqual([{ name: "Read", input: { file_path: "a" } }])
    expect(parse(fenced, { loose: true }).text).toBe("Let me check.")
    expect(parse('{"name": "Bash", "arguments": {"command": "pwd"}}', { loose: true }).calls[0]!.name).toBe("Bash")
    expect(parse('Reading it now:\nRead({"file_path": "src/x.ts"})', { loose: true }).calls).toEqual([{ name: "Read", input: { file_path: "src/x.ts" } }])
    expect(parse("Grep(pattern=\"TODO\", path=\"src\")", { loose: true }).calls).toEqual([{ name: "Grep", input: { pattern: "TODO", path: "src" } }])
    expect(parse('Bash("npm run build")', { loose: true, params: { Bash: ["command"] } }).calls).toEqual([{ name: "Bash", input: { command: "npm run build" } }])
  })
  it("ignores calls to tools that are not offered, plain JSON that is not a call, and anything inside <think>", () => {
    expect(parse('<tool_call>{"name": "format_disk", "arguments": {}}</tool_call>').calls).toEqual([])
    expect(parse('{"name": "Alice", "age": 3}', { loose: true }).calls).toEqual([])
    expect(parse('<think>maybe <tool_call>{"name":"Bash","arguments":{"command":"rm -rf /"}}</tool_call></think>I will just answer.', { loose: true }).calls).toEqual([])
    expect(parse("See the Read(docs) section.", { loose: true }).calls).toEqual([])
  })
  it("reads the constrained envelope: a tool call, or the final answer as the text", () => {
    expect(parse('{"tool": "Read", "arguments": {"file_path": "a"}}', { envelope: true }).calls).toEqual([{ name: "Read", input: { file_path: "a" } }])
    const final = parse('{"final": "All done: 3 files changed."}', { envelope: true })
    expect(final.calls).toEqual([])
    expect(final.text).toBe("All done: 3 files changed.")
  })
  it("tells where a marker may start in a stream", () => {
    expect(markerIndex("hello <tool_call>{")).toBe(6)
    expect(markerIndex("a <function=Bash>")).toBe(2)
    expect(markerIndex("no markers { here }")).toBe(-1)
  })
})

/** A language model that streams the given text deltas, then finishes. */
function textModel(deltas: string[], extra: any[] = []) {
  return {
    specificationVersion: "v3", provider: "t", modelId: "t", supportedUrls: {},
    doGenerate: async () => { throw new Error("not used") },
    doStream: async () => ({
      stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        for (const part of extra) controller.enqueue(part)
        controller.enqueue({ type: "text-start", id: "t0" })
        for (const delta of deltas) controller.enqueue({ type: "text-delta", id: "t0", delta })
        controller.enqueue({ type: "text-end", id: "t0" })
        controller.enqueue({ type: "finish", usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, finishReason: { unified: "stop", raw: "stop" } })
        controller.close()
      } }),
    }),
  } as any
}
async function run(model: any, tools: any[] = [{ type: "function", name: "Read", inputSchema: { type: "object", properties: { file_path: { type: "string" } } } }]) {
  const { stream } = await model.doStream({ prompt: [], tools })
  const chunks: any[] = []
  const reader = stream.getReader()
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value) }
  return chunks
}
const textOf = (chunks: any[]) => chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("")

describe("withTextToolCalls (the model middleware)", () => {
  it("text mode: a call written as text becomes tool-call chunks and the step finishes with tool-calls", async () => {
    const model = wrapLanguageModel({ model: textModel(["Looking. <tool_", 'call>{"name":"Read","arg', 'uments":{"file_path":"a.ts"}}</tool_call>']), middleware: withTextToolCalls({ mode: "text" }) })
    const chunks = await run(model)
    const call = chunks.find((c) => c.type === "tool-call")
    expect(call).toMatchObject({ toolName: "Read", input: '{"file_path":"a.ts"}' })
    expect(chunks.filter((c) => c.type.startsWith("tool-input")).map((c) => c.type)).toEqual(["tool-input-start", "tool-input-delta", "tool-input-end"])
    expect(textOf(chunks)).toBe("Looking.")
    expect(chunks.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
  })
  it("text mode: an answer with no call streams as text and finishes as it did", async () => {
    const chunks = await run(wrapLanguageModel({ model: textModel(["All ", "done."]), middleware: withTextToolCalls({ mode: "text" }) }))
    expect(textOf(chunks)).toBe("All done.")
    expect(chunks.some((c) => c.type === "tool-call")).toBe(false)
    expect(chunks.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
  })
  it("marker mode streams plain text live, holds only from a call marker on, and splits a marker across deltas", async () => {
    const model = wrapLanguageModel({ model: textModel(["Plain start. ", "<tool", '_call>{"name":"Read","arguments":{"file_path":"z"}}</tool_call>']), middleware: withTextToolCalls({ mode: "marker" }) })
    const chunks = await run(model)
    expect(textOf(chunks)).toBe("Plain start. ")
    expect(chunks.find((c) => c.type === "tool-call")).toMatchObject({ toolName: "Read" })
    // A code fence in an ordinary answer is not a call in marker mode.
    const plain = await run(wrapLanguageModel({ model: textModel(["Here:\n```json\n", '{"name":"Read","arguments":{"file_path":"q"}}', "\n```\n"]), middleware: withTextToolCalls({ mode: "marker" }) }))
    expect(plain.some((c) => c.type === "tool-call")).toBe(false)
    expect(textOf(plain)).toContain('"file_path":"q"')
  })
  it("a step that used native tool calls is passed through untouched", async () => {
    const native = [{ type: "tool-input-start", id: "n1", toolName: "Read" }, { type: "tool-call", toolCallId: "n1", toolName: "Read", input: "{}" }]
    const chunks = await run(wrapLanguageModel({ model: textModel(["<tool_call>{\"name\":\"Bash\",\"arguments\":{}}</tool_call>"], native), middleware: withTextToolCalls({ mode: "text" }) }))
    expect(chunks.filter((c) => c.type === "tool-call")).toHaveLength(1)
    expect(chunks.filter((c) => c.type === "tool-call")[0].toolName).toBe("Read")
  })
  it("a request with no tools is not read for calls", async () => {
    const chunks = await run(wrapLanguageModel({ model: textModel(['<tool_call>{"name":"Read","arguments":{}}</tool_call>']), middleware: withTextToolCalls({ mode: "text" }) }), [])
    expect(chunks.some((c) => c.type === "tool-call")).toBe(false)
    expect(textOf(chunks)).toContain("<tool_call>")
  })
})

describe("what the marker reader holds back", () => {
  it("holds nothing for ordinary text, only a tail that could start a marker", async () => {
    const { markerTailLength } = await import("../text-tool-calls")
    expect(markerTailLength("partial answer so far")).toBe(0)
    expect(markerTailLength("done <")).toBe(1)
    expect(markerTailLength("see <tool_c")).toBe("<tool_c".length)
    expect(markerTailLength("a [TOOL")).toBe("[TOOL".length)
    expect(markerTailLength("x < y")).toBe(0)
  })
  it("a stopped turn keeps the text streamed so far (nothing sits in a held tail)", async () => {
    const chunks: any[] = []
    const model = wrapLanguageModel({ model: textModel(["part", "ial text"]), middleware: withTextToolCalls({ mode: "marker" }) })
    const { stream } = await (model as any).doStream({ prompt: [], tools: [{ type: "function", name: "Read", inputSchema: { type: "object" } }] })
    const reader = stream.getReader()
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); if (chunks.filter((c) => c.type === "text-delta").length === 2) break }
    expect(chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("")).toBe("partial text")
  })
})
