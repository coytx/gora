import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { agentBadge, MIN_TASKS, recordSuiteResult } from "../live-suite"
import { cachedProfile, forgetProfile, isLeanProfile, probeCapabilities, probedToolCalls, resetProfileCacheForTests, resolveCapabilities, smallModelName } from "../profile"

const LOCAL = "http://172.21.0.1:20999/v1"
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const toolCall = (name: string, args: unknown) => json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] })
const say = (content: string) => json({ choices: [{ message: { role: "assistant", content } }] })

/** A llama.cpp that answers the probe the way the test says. */
function server(answer: (body: any, n: number) => Response | Promise<Response>, options: { llama?: boolean; models?: unknown[] } = {}) {
  const calls: Array<{ url: string; body?: any }> = []
  const fetcher: any = async (url: string, init?: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined
    calls.push({ url, body })
    if (url.endsWith("/props")) return options.llama === false ? new Response("no", { status: 404 }) : json({ default_generation_settings: { n_ctx: 128000 }, total_slots: 1, build_info: "b4000", modalities: { vision: false } })
    if (url.endsWith("/models")) return json({ data: options.models ?? [{ id: "m" }] })
    return answer(body, calls.filter((c) => c.url.endsWith("/chat/completions")).length)
  }
  return { fetcher, calls, asks: () => calls.filter((c) => c.url.endsWith("/chat/completions")).map((c) => c.body) }
}

describe.skipIf(!process.versions.electron)("capability probe", () => {
  let sqlite: any
  beforeEach(() => { resetProfileCacheForTests(); sqlite = new Database(":memory:"); sqlite.exec("CREATE TABLE hub_runtime (key text PRIMARY KEY, value text)") })
  afterEach(() => sqlite.close())
  const probe = (fetcher: any, baseUrl = LOCAL, model = "m") => probeCapabilities("openai:q", { baseUrl }, model, { fetcher, sqlite, now: () => 1_000 })

  it("native tool calls: found, with the window and the slot count, and kept", async () => {
    const s = server((body) => toolCall("probe_echo", { word: "ping" }))
    const profile = await probe(s.fetcher)
    expect(profile).toMatchObject({ toolMode: "native", contextSize: 128000, slots: 1, grammar: true, local: true, vision: false })
    expect(s.asks()).toHaveLength(1)
    // A thinking template is told not to think during the probe (it would spend the budget on thoughts).
    expect(s.asks()[0].chat_template_kwargs).toEqual({ enable_thinking: false })
    expect(cachedProfile("openai:q", "m", LOCAL, 2_000, sqlite)).toMatchObject({ toolMode: "native" })
    expect(cachedProfile("openai:q", "m", "http://other:1/v1", 2_000, sqlite)).toBeNull()
    expect(cachedProfile("openai:q", "m", LOCAL, 1_000 + 8 * 24 * 3_600_000, sqlite)).toBeNull()
  })

  it("a model that prints the call as text (even with tools on the wire) is `text`", async () => {
    const s = server((body) => say('<tool_call>\n{"name": "probe_echo", "arguments": {"word": "ping"}}\n</tool_call>'))
    expect((await probe(s.fetcher))?.toolMode).toBe("text")
  })

  it("a server that refuses tools, then follows the prompt format: `text`; the second ask carries no tools", async () => {
    const s = server((body) => body.tools ? json({ error: { message: "tools param is not supported by this model" } }, 400) : say('<tool_call>{"name":"probe_echo","arguments":{"word":"ping"}}</tool_call>'))
    const profile = await probe(s.fetcher)
    expect(profile?.toolMode).toBe("text")
    expect(s.asks()[1].tools).toBeUndefined()
    expect(JSON.stringify(s.asks()[1].messages)).toContain("probe_echo(word: string")
  })

  it("llama.cpp that neither calls nor writes calls, but obeys a JSON schema: `constrained`", async () => {
    const s = server((body) => body.response_format ? say('{"tool":"probe_echo","arguments":{"word":"ping"}}') : say("Sure, I can help with that."))
    const profile = await probe(s.fetcher)
    expect(profile).toMatchObject({ toolMode: "constrained", jsonMode: true, grammar: true })
    const schema = s.asks()[2].response_format.json_schema.schema
    expect(schema.anyOf[0].properties.tool).toEqual({ const: "probe_echo" })
    expect(schema.anyOf.at(-1).properties.final).toEqual({ type: "string" })
  })

  it("nothing works on a server that is not llama.cpp: `none` (chat only), kept", async () => {
    const s = server(() => say("I am just a chat model."), { llama: false })
    const profile = await probe(s.fetcher, "https://api.example.com/v1")
    expect(profile).toMatchObject({ toolMode: "none", grammar: false, local: false })
    expect(s.asks()).toHaveLength(2)
    // Hosted: no chat_template_kwargs in the request.
    expect(s.asks()[0].chat_template_kwargs).toBeUndefined()
  })

  it("a model that refuses the probe's own parameters says nothing about tools: no verdict, nothing stored", async () => {
    const s = server(() => json({ error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model." } }, 400))
    expect(await probe(s.fetcher, "https://api.example.com/v1")).toBeNull()
    expect(cachedProfile("openai:q", "m", "https://api.example.com/v1", 2_000, sqlite)).toBeNull()
  })

  it("a failure that says nothing about the model stores nothing: unreachable, key refused, rate limited, server error", async () => {
    expect(await probe((async () => { throw new TypeError("fetch failed") }) as any)).toBeNull()
    for (const status of [401, 403, 404, 429, 500, 503]) {
      const s = server(() => json({ error: { message: "x" } }, status))
      expect(await probe(s.fetcher)).toBeNull()
    }
    expect(cachedProfile("openai:q", "m", LOCAL, 2_000, sqlite)).toBeNull()
  })

  it("resolveCapabilities probes once for concurrent turns and then recalls; forgetProfile probes again", async () => {
    const s = server(() => toolCall("probe_echo", { word: "ping" }))
    const deps = { fetcher: s.fetcher, sqlite }
    const [a, b] = await Promise.all([resolveCapabilities("openai:q", { baseUrl: LOCAL }, "m", deps), resolveCapabilities("openai:q", { baseUrl: LOCAL }, "m", deps)])
    expect(a).toBe(b)
    await resolveCapabilities("openai:q", { baseUrl: LOCAL }, "m", deps)
    expect(s.asks()).toHaveLength(1)
    // It survives a restart (a new in-memory cache reads the store).
    resetProfileCacheForTests()
    await resolveCapabilities("openai:q", { baseUrl: LOCAL }, "m", deps)
    expect(s.asks()).toHaveLength(1)
    forgetProfile("openai:q", "m", sqlite)
    await resolveCapabilities("openai:q", { baseUrl: LOCAL }, "m", deps)
    expect(s.asks()).toHaveLength(2)
  })

  it("the sub-agent catalog's facts: a chat-only model fails the tool test, the others work", async () => {
    await probeCapabilities("openai:q", { baseUrl: LOCAL }, "good", { fetcher: server(() => toolCall("probe_echo", { word: "ping" })).fetcher, sqlite })
    await probeCapabilities("openai:q", { baseUrl: LOCAL }, "chatty", { fetcher: server(() => say("hello"), { llama: false }).fetcher, sqlite })
    expect(probedToolCalls("openai:q", sqlite)).toEqual(new Map([["chatty", "fails"], ["good", "works"]]))
    expect(probedToolCalls("openai:none", sqlite)).toBeNull()
  })

  it("the badge says only what was measured", async () => {
    await probeCapabilities("openai:q", { baseUrl: LOCAL }, "chatty", { fetcher: server(() => say("hello"), { llama: false }).fetcher, sqlite, now: () => 5_000 })
    await probeCapabilities("openai:q", { baseUrl: LOCAL }, "good", { fetcher: server(() => toolCall("probe_echo", { word: "ping" })).fetcher, sqlite, now: () => 5_000 })
    const badge = (model: string, now = 6_000) => agentBadge({ providerId: "openai:q", model, baseUrl: LOCAL, now, sqlite })
    expect(badge("chatty")).toEqual({ kind: "chat-only" })
    // A probe that found tool calls is not a pass rate: no badge until the live suite has scored the model.
    expect(badge("good")).toBeNull()
    expect(badge("never-seen")).toBeNull()
    recordSuiteResult("openai:q", "good", { passed: 17, total: 20, suite: "live-v1", at: 5_500 }, sqlite)
    expect(badge("good")).toMatchObject({ kind: "agent", passRate: 0.85, passed: 17, total: 20 })
    recordSuiteResult("openai:q", "good", { passed: 14, total: 20, suite: "live-v1", at: 5_500 }, sqlite)
    expect(badge("good")).toMatchObject({ kind: "limited", passRate: 0.7 })
    // A handful of tasks is not a rate; an old result is not shown.
    recordSuiteResult("openai:q", "good", { passed: MIN_TASKS - 1, total: MIN_TASKS - 1, suite: "live-v1", at: 5_500 }, sqlite)
    expect(badge("good")).toBeNull()
    recordSuiteResult("openai:q", "good", { passed: 20, total: 20, suite: "live-v1", at: 5_500 }, sqlite)
    expect(badge("good", 5_500 + 31 * 24 * 3_600_000)).toBeNull()
  })
})

describe("lean decision", () => {
  const base = { v: 1 as const, baseUrl: LOCAL, toolMode: "native" as const, jsonMode: null, grammar: true, contextSize: 128000, slots: 1, vision: null, local: true, probedAt: 1 }
  it("knows small and squeezed model names", () => {
    expect(smallModelName("qwen3.5-35b-a3b-ud-iq2-m")).toBe(true)
    expect(smallModelName("llama-3.1-8b-instruct")).toBe(true)
    expect(smallModelName("lfm2-1.2b")).toBe(true)
    expect(smallModelName("qwen3-30b-a3b")).toBe(true)
    expect(smallModelName("qwen2.5-coder-32b-instruct")).toBe(false)
    expect(smallModelName("gpt-4.1")).toBe(false)
    expect(smallModelName("deepseek-v3.2")).toBe(false)
  })
  it("a model that does not call tools natively, a small window, a small local model: lean; a strong hosted one: not", () => {
    expect(isLeanProfile({ ...base, toolMode: "text", local: false }, "big", false)).toBe(true)
    expect(isLeanProfile({ ...base, contextSize: 8192, local: false }, "big", false)).toBe(true)
    expect(isLeanProfile(base, "qwen3.5-35b-a3b-ud-iq2-m", true)).toBe(true)
    expect(isLeanProfile({ ...base, local: false }, "gpt-4.1", false)).toBe(false)
    expect(isLeanProfile(null, "gpt-4.1", false)).toBe(false)
    expect(isLeanProfile(base, "qwen2.5-coder-32b", true)).toBe(false)
  })
  it("GORA_API_AGENT_LEAN decides when set", () => {
    process.env.GORA_API_AGENT_LEAN = "0"
    expect(isLeanProfile(base, "qwen3.5-35b-a3b-ud-iq2-m", true)).toBe(false)
    process.env.GORA_API_AGENT_LEAN = "1"
    expect(isLeanProfile({ ...base, local: false }, "gpt-4.1", false)).toBe(true)
    delete process.env.GORA_API_AGENT_LEAN
  })
})
