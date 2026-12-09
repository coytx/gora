import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { tool } from "ai"
import { agentMaxSteps, agentKitEnabled, DEFAULT_MAX_STEPS } from "../flag"
import { createPrepareStep, hitStepLimit, REPEAT_NUDGE_AT, REPEAT_STOP_AT, trailingRepeats } from "../loop"
import { createToolCallRepair, parseArguments, resolveToolName } from "../repair"
import { retryAfterMs, withRetries } from "../retry-fetch"

describe("tool-call repair", () => {
  const tools = {
    Read: tool({ description: "r", inputSchema: z.object({ file_path: z.string(), limit: z.number().int().optional(), full: z.boolean().optional() }), execute: async () => "x" }),
    Bash: tool({ description: "b", inputSchema: z.object({ command: z.string(), timeout: z.number().optional() }), execute: async () => "x" }),
    Edit: tool({ description: "e", inputSchema: z.object({ file_path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() }), execute: async () => "x" }),
    Grep: tool({ description: "g", inputSchema: z.object({ pattern: z.string() }), execute: async () => "x" }),
    mcp__s__t: tool({ description: "m", inputSchema: z.object({ n: z.number() }), execute: async () => "x" }),
  } as Record<string, any>
  const repair = createToolCallRepair()
  const call = (toolName: string, input: string) => ({ type: "tool-call" as const, toolCallId: "1", toolName, input })

  it("fixes a tool name written in another case, with an old alias or with a namespace", () => {
    const names = Object.keys(tools)
    expect(resolveToolName("bash", names)).toBe("Bash")
    expect(resolveToolName("read_file", names)).toBe("Read")
    expect(resolveToolName("functions.Grep", names)).toBe("Grep")
    expect(resolveToolName("search_files", names)).toBe("Grep")
    expect(resolveToolName("str_replace_editor", names)).toBe("Edit")
    expect(resolveToolName("launch_missiles", names)).toBeNull()
  })

  it("reads the arguments out of a fence, a think block, doubled JSON or prose", () => {
    expect(parseArguments('```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(parseArguments('<think>hmm</think>{"a":1}')).toEqual({ a: 1 })
    expect(parseArguments(JSON.stringify(JSON.stringify({ a: 1 })))).toEqual({ a: 1 })
    expect(parseArguments('Here you go: {"a":1,}')).toEqual({ a: 1 })
    expect(parseArguments("not json at all")).toBeUndefined()
    expect(parseArguments("")).toEqual({})
  })

  it("repairs a name and string-typed numbers and booleans, and leaves the rest to the SDK", async () => {
    const fixed = await repair({ toolCall: call("read_file", '{"file_path":"a.ts","limit":"20","full":"true"}'), tools })
    expect(fixed).toMatchObject({ toolName: "Read" })
    expect(JSON.parse(fixed!.input)).toEqual({ file_path: "a.ts", limit: 20, full: true })
    expect(JSON.parse((await repair({ toolCall: call("mcp__s__t", '{"n":"5"}'), tools }))!.input)).toEqual({ n: 5 })
    expect(await repair({ toolCall: call("Bash", "{}"), tools })).toBeNull() // command is missing: nothing to repair
    expect(await repair({ toolCall: call("Nope", "{}"), tools })).toBeNull()
    expect(await repair({ toolCall: call("Bash", "garbage"), tools })).toBeNull()
  })

  it("keeps a string a string when the tool wants one", async () => {
    const fixed = await repair({ toolCall: call("edit", '{"file_path":"a","old_string":"1","new_string":"2","replace_all":"false"}'), tools })
    expect(JSON.parse(fixed!.input)).toEqual({ file_path: "a", old_string: "1", new_string: "2", replace_all: false })
  })

  it("reports a repair", async () => {
    const seen: any[] = []
    await createToolCallRepair((info) => seen.push(info))({ toolCall: call("bash", '{"command":"ls"}'), tools })
    expect(seen).toEqual([{ tool: "Bash", reason: "name" }])
  })
})

describe("repeat detector", () => {
  const step = (name: string, input: unknown) => ({ toolCalls: [{ toolName: name, input }] })
  it("counts identical calls in a row", () => {
    expect(trailingRepeats([])).toBe(0)
    expect(trailingRepeats([step("Read", { f: 1 }), step("Bash", { c: "ls" }), step("Bash", { c: "ls" })])).toBe(2)
    expect(trailingRepeats([step("Bash", { c: "ls" }), step("Bash", { c: "ls" }), step("Bash", { c: "pwd" })])).toBe(1)
  })

  it("nudges at three and forbids tools at five", () => {
    const seen: number[] = []
    const prepare = createPrepareStep("SYS", (n) => seen.push(n))
    const same = (n: number) => Array.from({ length: n }, () => step("Bash", { c: "ls" }))
    expect(prepare({ steps: same(REPEAT_NUDGE_AT - 1) })).toBeUndefined()
    expect(prepare({ steps: same(REPEAT_NUDGE_AT) })).toMatchObject({ system: expect.stringContaining("SYS") })
    expect((prepare({ steps: same(REPEAT_NUDGE_AT) }) as any).toolChoice).toBeUndefined()
    expect(prepare({ steps: same(REPEAT_STOP_AT) })).toMatchObject({ toolChoice: "none" })
    expect(seen.length).toBeGreaterThan(0)
  })

  it("tells a step limit from a finished answer", () => {
    expect(hitStepLimit("tool-calls", 100, 100)).toBe(true)
    expect(hitStepLimit("stop", 100, 100)).toBe(false)
    expect(hitStepLimit("tool-calls", 3, 100)).toBe(false)
  })
})

describe("retries of the model request", () => {
  const ok = () => new Response("ok", { status: 200 })
  const status = (code: number, headers: Record<string, string> = {}, body = "") => new Response(body, { status: code, headers })
  const instant = () => ({ sleep: async () => {}, baseMs: 1 })

  it("retries a 429 and a 503, then returns the answer", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(status(429)).mockResolvedValueOnce(status(503)).mockResolvedValueOnce(ok())
    const retried: number[] = []
    const response = await withRetries(fetcher, { ...instant(), onRetry: (info) => retried.push(info.attempt) })("https://x/v1", { method: "POST", body: "{}" })
    expect(response.status).toBe(200)
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(retried).toEqual([1, 2])
  })

  it("retries a dropped connection but not a programming error", async () => {
    const dropped = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(dropped).mockResolvedValueOnce(ok())
    expect((await withRetries(fetcher, instant())("https://x")).status).toBe(200)
    const broken = vi.fn<typeof fetch>().mockRejectedValue(new Error("bad url"))
    await expect(withRetries(broken, instant())("https://x")).rejects.toThrow("bad url")
    expect(broken).toHaveBeenCalledTimes(1)
  })

  it("gives up after the retries and returns the last answer", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => status(500))
    const response = await withRetries(fetcher, { ...instant(), retries: 2 })("https://x")
    expect(response.status).toBe(500)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it("does not retry a client error, a usage limit, a long Retry-After or an aborted turn", async () => {
    for (const make of [() => status(400), () => status(401), () => status(429, {}, '{"error":{"message":"You exceeded your current quota"}}'), () => status(429, { "retry-after": "7200" }), () => status(402, {}, "credit")]) {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => make())
      await withRetries(fetcher, instant())("https://x")
      expect(fetcher).toHaveBeenCalledTimes(1)
    }
    const controller = new AbortController()
    controller.abort()
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => status(503))
    await withRetries(fetcher, instant())("https://x", { signal: controller.signal })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("obeys a short Retry-After and parses dates", async () => {
    const sleeps: number[] = []
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(status(429, { "retry-after": "2" })).mockResolvedValueOnce(ok())
    await withRetries(fetcher, { sleep: async (ms) => { sleeps.push(ms) }, baseMs: 1 })("https://x")
    expect(sleeps).toEqual([2000])
    expect(retryAfterMs("5")).toBe(5000)
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6_000)
    expect(retryAfterMs("soon")).toBeNull()
    expect(retryAfterMs(null)).toBeNull()
  })
})

describe("the switch", () => {
  it("is on by default; the environment or the stored setting turns it off", () => {
    const old = process.env.GORA_API_AGENT_KIT
    try {
      delete process.env.GORA_API_AGENT_KIT
      const sqlite = (stored: string | null) => ({ prepare: () => ({ get: () => (stored === null ? undefined : { value: stored }), all: () => [], run: () => ({}) }) })
      expect(agentKitEnabled(sqlite(null))).toBe(true)
      expect(agentKitEnabled(sqlite("off"))).toBe(false)
      process.env.GORA_API_AGENT_KIT = "0"
      expect(agentKitEnabled(sqlite(null))).toBe(false)
      process.env.GORA_API_AGENT_KIT = "on"
      expect(agentKitEnabled(sqlite("off"))).toBe(true)
    } finally { if (old === undefined) delete process.env.GORA_API_AGENT_KIT; else process.env.GORA_API_AGENT_KIT = old }
  })

  it("has a step cap of 100 unless set", () => {
    const old = process.env.GORA_API_AGENT_MAX_STEPS
    try {
      delete process.env.GORA_API_AGENT_MAX_STEPS
      expect(agentMaxSteps()).toBe(DEFAULT_MAX_STEPS)
      expect(DEFAULT_MAX_STEPS).toBe(100)
      process.env.GORA_API_AGENT_MAX_STEPS = "7"
      expect(agentMaxSteps()).toBe(7)
      process.env.GORA_API_AGENT_MAX_STEPS = "1"
      expect(agentMaxSteps()).toBe(DEFAULT_MAX_STEPS)
    } finally { if (old === undefined) delete process.env.GORA_API_AGENT_MAX_STEPS; else process.env.GORA_API_AGENT_MAX_STEPS = old }
  })

  it("the repeat detector counts the result too: polling that changes is progress", () => {
    const poll = (id: string, out: string) => ({ toolCalls: [{ toolCallId: id, toolName: "Bash", input: { c: "tail log" } }], toolResults: [{ toolCallId: id, output: out }] })
    expect(trailingRepeats([poll("1", "a"), poll("2", "b"), poll("3", "c"), poll("4", "d"), poll("5", "e")])).toBe(1)
    expect(trailingRepeats([poll("1", "a"), poll("2", "a"), poll("3", "a")])).toBe(3)
  })
})
