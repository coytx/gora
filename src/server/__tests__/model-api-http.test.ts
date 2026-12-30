import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import { memoryKv } from "../../main/lib/structure/__tests__/memory-kv"
import { isProcedureAllowedForScopes } from "../../shared/agent-scopes"
import type { ModelCatalog } from "../../shared/model-config"
import type { AgentTokenRecord } from "../agent-tokens"
import { resolveCallerIdentity } from "../auth"
import { listApiModels, splitModelId, type ModelApiRun } from "../model-api-engines"
import { createModelApiHandler, jsonOf, promptOf, Slots } from "../model-api-http"
import { readModelApiSlots, readModelKey, takeModelRequest, writeModelKey } from "../model-api-keys"

const model = (id: string) => ({ id, name: id, blurb: "", variants: {} })
const provider = (id: string, available = true, models = [model("m1")]) => ({ id, label: id, available, reason: null, models, purposes: [] })
const catalog: ModelCatalog = { providers: [provider("codex"), provider("kimi", true, []), provider("claude-code"), provider("openai:local", true, [model("org/big")]), provider("cursor"), provider("openai:off", false), provider("openai:two", true, [])] }
const record = (scopes: string[], id = "k1") => ({ id, name: "news", scopes, createdBy: "d", createdAt: 0, expiresAt: null, lastSeenAt: null, revokedAt: null, projectId: null }) as unknown as AgentTokenRecord

let server: Server | null = null
afterEach(() => { server?.closeAllConnections(); server?.close(); server = null })

async function start(run: (input: ModelApiRun) => Promise<string>, limits = { models: ["codex/m1", "openai:two/default", "openai:off/m1", "codex/gone"], dailyLimit: 3 }, slots?: Slots) {
  const kv = memoryKv()
  writeModelKey("k1", limits, kv)
  const tokens: Record<string, AgentTokenRecord> = { good: record(["models:use"]), agent: record(["runs:start"]), bare: record(["models:use"], "k2") }
  const logs: string[] = []
  const handler = createModelApiHandler({
    tokens: { authenticate: (token) => tokens[token] ?? null }, sqlite: kv, slots, log: (line) => logs.push(line),
    engines: { catalog: async () => catalog, run: async (input) => ({ text: await run(input), usage: { promptTokens: 5, completionTokens: 2 } }) },
  })
  server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://x").pathname) })
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const chat = (body: unknown, token = "good", init: RequestInit = {}) =>
    fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: typeof body === "string" ? body : JSON.stringify(body), ...init })
  return { base, chat, kv, logs }
}
const ask = (over: Record<string, unknown> = {}) => ({ model: "codex/m1", messages: [{ role: "system", content: "S" }, { role: "user", content: "secret question" }], ...over })
const code = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code]

describe("model API", () => {
  it("answers in OpenAI's format, ignores fields it does not know, and never logs the text", async () => {
    let seen: ModelApiRun | null = null
    const { chat, logs, kv } = await start(async (input) => { seen = input; return "hello" })
    const res = await chat(ask({ provider: { order: ["x"] }, usage: { include: true }, temperature: 0.3, max_tokens: 900, reasoning: { enabled: false } }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      object: "chat.completion", model: "codex/m1", usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      choices: [{ index: 0, message: { role: "assistant", content: "hello", refusal: null }, finish_reason: "stop" }],
    })
    expect(seen).toMatchObject({ provider: "codex", model: "m1", system: "S", prompt: "secret question", level: "low", temperature: 0.3, maxOutputTokens: 900 })
    expect(logs.join("\n")).not.toMatch(/secret question|hello/)
    expect(readModelKey("k1", kv)!.usedToday).toBe(1)
  })

  it("lets in only a model key, and a model key opens no procedure", async () => {
    const { chat, base } = await start(async () => "x")
    for (const token of ["nope", "agent", "bare"]) expect(await code(await chat(ask(), token))).toEqual([401, "invalid_api_key"])
    expect((await fetch(`${base}/v1/models`)).status).toBe(401)
    expect(() => resolveCallerIdentity({} as never, { authenticate: () => record(["models:use"]) }, "gat_x")).toThrow()
    for (const path of ["runs.start", "chats.getSubChat", "codex.models", "files.read"]) expect(isProcedureAllowedForScopes(path, ["models:use"])).toBe(false)
  })

  it("offers and runs only the key's connected models, never an agent that keeps its tools", async () => {
    const { chat, base } = await start(async () => "x")
    const list = (await (await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer good" } })).json()) as { data: Array<{ id: string }> }
    expect(list.data.map((m) => m.id)).toEqual(["codex/m1", "openai:two/default"])
    expect(listApiModels(catalog).map((m) => m.id)).toEqual(["codex/m1", "claude-code/m1", "openai:local/org/big", "openai:off/m1", "openai:two/default"])
    expect(await code(await chat(ask({ model: "openai:local/org/big" })))).toEqual([403, "model_not_allowed"])
    expect(await code(await chat(ask({ models: ["claude-code/m1"] })))).toEqual([403, "model_not_allowed"])
    expect(await code(await chat(ask({ model: "openai:off/m1" })))).toEqual([503, "model_unavailable"])
    expect(await code(await chat(ask({ model: "codex/gone" })))).toEqual([404, "model_not_found"])
    expect(splitModelId("openai:local/org/big")).toEqual({ provider: "openai:local", model: "org/big" })
  })

  it("refuses what would change the answer, without spending the limit", async () => {
    const { chat, kv } = await start(async () => "x")
    expect(await code(await chat("{"))).toEqual([400, "invalid_json"])
    expect(await code(await chat(ask({ tools: [{}] })))).toEqual([400, "tools_not_supported"])
    expect(await code(await chat(ask({ n: 2 })))).toEqual([400, "n_not_supported"])
    expect(await code(await chat(ask({ messages: [{ role: "user", content: [{ type: "image_url", image_url: {} }] }] })))).toEqual([400, "invalid_request"])
    expect(await code(await chat(ask({ messages: [{ role: "system", content: "S" }] })))).toEqual([400, "invalid_messages"])
    expect(await code(await chat("x".repeat(2 * 1024 * 1024 + 1)))).toEqual([413, "request_too_large"])
    expect(readModelKey("k1", kv)!.usedToday).toBe(0)
  })

  it("stops at the daily limit, which starts again the next day and survives a change of limits", async () => {
    const { chat, kv } = await start(async () => "x")
    for (let i = 0; i < 3; i++) expect((await chat(ask())).status).toBe(200)
    expect(await code(await chat(ask()))).toEqual([429, "daily_limit_reached"])
    writeModelKey("k1", { models: ["codex/m1"], dailyLimit: 3 }, kv)
    expect(takeModelRequest("k1", kv)).toBe(false)
    expect(takeModelRequest("k1", kv, Date.now() + 86_400_000)).toBe(true)
    expect(takeModelRequest("unknown", kv)).toBe(false)
  })

  it("reports failures with an honest status and falls back to the next model", async () => {
    const fail = async (reason: string) => { const { chat } = await start(async () => { throw new Error(reason) }); const res = await chat(ask()); server!.close(); return res }
    expect(await code(await fail("You've hit your usage limit"))).toEqual([429, "model_limit_reached"])
    const broken = await fail("no access for org-123 at /srv/gora/profile/home")
    expect(broken.status).toBe(502)
    expect(await broken.text()).not.toMatch(/srv|org-123/)
    const { chat } = await start(async (input) => { if (input.provider === "codex") throw new Error("down"); return "from two" })
    expect(await (await chat(ask({ models: ["openai:two/default"] }))).json()).toMatchObject({ model: "openai:two/default", choices: [{ message: { content: "from two" } }] })
  })

  it("asks for JSON and answers 502 when the model sends something else", async () => {
    const response_format = { type: "json_schema", json_schema: { name: "a", strict: true, schema: { type: "object", required: ["title"] } } }
    let system = ""
    const good = await start(async (input) => { system = input.system; return "```json\n{\"title\":\"T\"}\n```" })
    expect(await (await good.chat(ask({ response_format }))).json()).toMatchObject({ choices: [{ message: { content: "{\"title\":\"T\"}" } }] })
    expect(system).toContain("\"required\":[\"title\"]")
    server!.close()
    const bad = await start(async () => "Sure! Here it is")
    expect(await code(await bad.chat(ask({ response_format })))).toEqual([502, "invalid_json_output"])
    expect(jsonOf("[1]")).toBe("[1]")
    expect(jsonOf('Here is the JSON:\n```json\n{"a":"}"}\n```\nDone.')).toBe('{"a":"}"}')
    expect(jsonOf('Sure: [{"a":1},{"a":2}] - two items')).toBe('[{"a":1},{"a":2}]')
    expect(jsonOf('{"a":"a "quoted" word"}')).toBeNull()
    expect(jsonOf('{"a":1')).toBeNull()
    expect(bad.logs.some((line) => /gave no JSON: .+\(16 characters\)/.test(line))).toBe(true)
  })

  it("streams the answer as events, and an error as an event too", async () => {
    const { chat } = await start(async () => "hi")
    const text = await (await chat(ask({ stream: true, stream_options: { include_usage: true } }))).text()
    expect(text).toContain("\"choices\":[],\"usage\":{\"prompt_tokens\":5")
    expect(text).toContain("\"content\":\"hi\"")
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true)
    server!.close()
    const broken = await start(async () => { throw new Error("down") })
    expect(await (await broken.chat(ask({ stream: true }))).text()).toContain("\"code\":\"model_failed\"")
  })

  it("queues above the parallel limit, refuses above the queue, and frees the place of a caller who left", async () => {
    let open!: () => void
    const gate = new Promise<void>((resolve) => { open = resolve })
    let aborted = false
    const { chat, kv } = await start(async (input) => { input.signal.addEventListener("abort", () => { aborted = true }); await Promise.race([gate, new Promise((_, reject) => input.signal.addEventListener("abort", () => reject(new Error("left"))))]); return "done" }, { models: ["codex/m1"], dailyLimit: 9 }, new Slots(() => ({ running: 1, waiting: 1 })))
    const leaver = new AbortController()
    const first = chat(ask(), "good", { signal: leaver.signal }).catch(() => "left")
    await new Promise((resolve) => setTimeout(resolve, 60))
    const second = chat(ask())
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(await code(await chat(ask({ stream: true })))).toEqual([429, "server_busy"])
    expect(readModelKey("k1", kv)!.usedToday).toBe(2)
    leaver.abort()
    expect(await first).toBe("left")
    // The server hears of the closed connection a moment later; the gate opens only then.
    for (let i = 0; i < 50 && !aborted; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    open()
    expect((await second).status).toBe(200)
    expect(aborted).toBe(true)
  })

  it("gives up at the deadline with a 504, also while waiting for a place", async () => {
    const kv = memoryKv()
    writeModelKey("k1", { models: ["codex/m1"], dailyLimit: 9 }, kv)
    const slots = new Slots(() => ({ running: 1, waiting: 5 }))
    await slots.take(new AbortController().signal)
    const handler = createModelApiHandler({ tokens: { authenticate: () => record(["models:use"]) }, sqlite: kv, slots, timeoutMs: 80, log: () => {}, engines: { catalog: async () => catalog, run: async () => ({ text: "x", usage: null }) } })
    server = createServer((req, res) => { void handler(req, res, "/v1/chat/completions") })
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: "POST", headers: { Authorization: "Bearer good" }, body: JSON.stringify(ask()) })
    expect(await code(res)).toEqual([504, "timeout"])
  })

  it("follows a changed number of places without a restart", async () => {
    const kv = memoryKv()
    expect(readModelApiSlots(kv)).toEqual({ running: 8, waiting: 80 })
    kv.data.set("model_api.slots", JSON.stringify({ running: 24, waiting: 0 }))
    expect(readModelApiSlots(kv)).toEqual({ running: 24, waiting: 80 })
    const limits = { running: 1, waiting: 9 }
    const slots = new Slots(() => limits)
    const order: number[] = []
    const never = new AbortController().signal
    const take = (n: number) => slots.take(never).then((release) => { order.push(n); return release })
    const tick = () => new Promise((done) => setTimeout(done, 0))
    const first = await take(1)
    const [second, third, fourth] = [take(2), take(3), take(4)]
    await tick()
    expect(order).toEqual([1])
    limits.running = 3
    first()
    await tick()
    expect(order).toEqual([1, 2, 3, 4])
    limits.running = 1
    const fifth = take(5)
    ;(await second)(); (await third)()
    await tick()
    expect(order).toHaveLength(4)
    ;(await fourth)(); (await fifth)()
    expect(order).toEqual([1, 2, 3, 4, 5])
    expect(slots.full).toBe(false)
  })

  it("keeps a longer talk in order", () => {
    const { system, prompt } = promptOf({ messages: [{ role: "developer", content: "D" }, { role: "user", content: "1" }, { role: "assistant", content: "2" }, { role: "user", content: [{ type: "text", text: "3" }] }] })
    expect(system).toBe("D")
    expect(prompt).toMatch(/^User:\n1\n\nAssistant:\n2\n\nUser:\n3/)
  })
})
