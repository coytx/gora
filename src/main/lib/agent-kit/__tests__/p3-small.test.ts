import Database from "better-sqlite3"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { browserUrlProblem, guardBrowserTools, urlsIn } from "../browser-guard"
import { fallbackModelFor, pickFallback, setFallbackModel } from "../fallback"
import { LEAN_TOOL_CAP, leanSystemPrompt, trimToolsForLean } from "../lean"
import { forgetRefusedFields, resetParamFallbackForTests, withParamFallback } from "../retry-fetch"
import { createShellCgroup, groupResidentBytes, shellCaps, watchGroupMemory, withinCgroup } from "../shell-limits"
import { historyTokenBudget, localPrefillTokenLimit, recordPrefillRate, resetPrefillRateForTests } from "../../openai-compatible/runtime"

describe("lean tool set and prompt", () => {
  const all = Object.fromEntries(["Read", "Write", "Edit", "MultiEdit", "Bash", "BashOutput", "KillShell", "Grep", "Glob", "TodoWrite", "AskUserQuestion", "ExitPlanMode", "Task", "WebFetch", "WebSearch", "Skill", "preview_open", "mcp__interix__navigate", "subagent_status", "agent_processes"].map((name) => [name, { execute: async () => name }]))
  it("keeps the core tools (at most eight) and drops the rest", () => {
    const tools = { ...all }
    delete (tools as any).ExitPlanMode
    const removed = trimToolsForLean(tools)
    expect(Object.keys(tools).sort()).toEqual(["AskUserQuestion", "Bash", "Edit", "Glob", "Grep", "Read", "Task", "Write"])
    expect(removed).toEqual(expect.arrayContaining(["MultiEdit", "TodoWrite", "WebFetch", "Skill", "mcp__interix__navigate", "preview_open"]))
  })
  it("Bash of a lean turn has no run_in_background: nothing could read or stop that shell", async () => {
    const { z } = await import("zod")
    let seen: any = null
    const Bash = { description: "b", inputSchema: z.object({ command: z.string(), run_in_background: z.boolean().optional() }), execute: async (args: any) => { seen = args; return { ok: true } } }
    const tools: Record<string, any> = { Bash, BashOutput: {} }
    trimToolsForLean(tools)
    expect(Object.keys((tools.Bash.inputSchema as any).shape)).toEqual(["command"])
    await tools.Bash.execute({ command: "ls", run_in_background: true }, {})
    expect(seen.run_in_background).toBeUndefined()
  })
  it("the agent-mode set of a chat is eight tools; a plan-mode turn has fewer", () => {
    const agent = { ...all }
    delete (agent as any).ExitPlanMode
    trimToolsForLean(agent)
    expect(Object.keys(agent).length).toBeLessThanOrEqual(LEAN_TOOL_CAP)
    const plan = Object.fromEntries(["Read", "Glob", "Grep", "Write", "AskUserQuestion", "ExitPlanMode", "Task", "WebFetch"].map((name) => [name, {}]))
    trimToolsForLean(plan)
    expect(Object.keys(plan).sort()).toEqual(["AskUserQuestion", "ExitPlanMode", "Glob", "Grep", "Read", "Task", "Write"])
  })
  it("a child's set: the core and ask_main", () => {
    const child = Object.fromEntries(["Read", "Write", "Edit", "Bash", "Grep", "Glob", "AskUserQuestion", "ask_main", "Skill", "mcp__x__y"].map((name) => [name, {}]))
    trimToolsForLean(child)
    expect(Object.keys(child)).toHaveLength(8)
    expect(child).not.toHaveProperty("Skill")
  })
  it("the prompt is short and says what mode the turn is in", () => {
    const text = leanSystemPrompt({ access: "full", cwd: "/work/p", plan: false, delegates: true })
    expect(text.length).toBeLessThan(1500)
    expect(text).toContain("/work/p")
    expect(text).toContain("Task hands a separate job")
    expect(leanSystemPrompt({ access: "plan", cwd: "/w", plan: true, delegates: false })).toContain("ExitPlanMode")
  })
})

describe("history budget on a local server", () => {
  it("the 128k Qwen replays toward its real window, held by the time its prefill takes", () => {
    delete process.env.GORA_HISTORY_TOKEN_CAP
    // Before: 16k whatever the window. With the kit: 60k = 600 s at 100 tokens/s (nothing measured yet), inside 60% of 128k.
    expect(historyTokenBudget(128_000, 3_000, { local: true })).toBe(16_000)
    expect(localPrefillTokenLimit()).toBe(60_000)
    // What the server measured replaces the guess.
    recordPrefillRate(40)
    expect(localPrefillTokenLimit()).toBe(24_000)
    resetPrefillRateForTests()
    expect(historyTokenBudget(128_000, 3_000, { local: true, realContext: true })).toBe(60_000)
    // A smaller window: what is left of 90% of it after the prompt, the tools and the answer.
    expect(historyTokenBudget(32_000, 3_000, { local: true, realContext: true })).toBe(19_200)
    expect(historyTokenBudget(8_000, 3_000, { local: true, realContext: true })).toBe(2_000)
    // Faster hardware, owner's numbers.
    process.env.GORA_LOCAL_PREFILL_TPS = "1000"
    expect(historyTokenBudget(128_000, 3_000, { local: true, realContext: true })).toBe(76_800)
    delete process.env.GORA_LOCAL_PREFILL_TPS
    // Unknown window and the hard override keep their old behaviour.
    expect(historyTokenBudget(null, 0, { local: true, realContext: true })).toBe(16_000)
    process.env.GORA_HISTORY_TOKEN_CAP = "50000"
    expect(historyTokenBudget(128_000, 3_000, { local: true, realContext: true })).toBe(50_000)
    delete process.env.GORA_HISTORY_TOKEN_CAP
  })
})

describe("browser tools refuse private addresses", () => {
  const resolveTo = (address: string) => (async () => [{ address, family: 4 }]) as any
  it("finds URLs in arguments, not the words back/forward", () => {
    expect(urlsIn({ action: "goto", url: "https://example.com/a", nested: { href: "http://x.test" } })).toEqual(["https://example.com/a", "http://x.test"])
    expect(urlsIn({ action: "back" })).toEqual([])
    expect(urlsIn({ url: "back" })).toEqual([])
    expect(urlsIn(["https://a.example", "plain text"])).toEqual(["https://a.example"])
  })
  it("refuses loopback, LAN, metadata, docker bridge, file: and a public name that resolves privately", async () => {
    for (const url of ["http://localhost:3000", "http://127.0.0.1:4850/admin", "http://10.0.0.5/", "http://192.168.1.1", "http://172.21.0.1:20999/v1", "http://169.254.169.254/latest/meta-data", "http://[::1]:80", "http://intranet/", "https://printer.local", "file:///etc/passwd", "about:config"]) {
      expect(await browserUrlProblem(url, resolveTo("93.184.216.34")), url).toBeTruthy()
    }
    expect(await browserUrlProblem("https://rebind.example.com/", resolveTo("10.1.2.3"))).toContain("private network")
    expect(await browserUrlProblem("https://example.com/page", resolveTo("93.184.216.34"))).toBeNull()
    expect(await browserUrlProblem("https://93.184.216.34/x", resolveTo("93.184.216.34"))).toBeNull()
  })
  it("wraps only the browser servers' tools and blocks before the call goes out", async () => {
    let ran = 0
    const tools: Record<string, any> = {
      mcp__interix__navigate: { execute: async () => { ran++; return "ok" } },
      mcp__scrapling__fetch: { execute: async () => { ran++; return "ok" } },
      mcp__decisions__locate: { execute: async () => { ran++; return "ok" } },
      Bash: { execute: async () => "x" },
    }
    expect(guardBrowserTools(tools, resolveTo("93.184.216.34"))).toBe(2)
    await expect(tools.mcp__interix__navigate.execute({ url: "http://10.0.0.1/admin" }, {})).rejects.toThrow(/private network/)
    await expect(tools.mcp__scrapling__fetch.execute({ url: "http://localhost:3000" }, {})).rejects.toThrow()
    expect(ran).toBe(0)
    expect(await tools.mcp__interix__navigate.execute({ url: "https://example.com" }, {})).toBe("ok")
    expect(await tools.mcp__interix__navigate.execute({ action: "reload" }, {})).toBe("ok")
    expect(await tools.mcp__decisions__locate.execute({ url: "http://10.0.0.1" }, {})).toBe("ok")
    process.env.GORA_API_AGENT_BROWSER_PRIVATE = "allow"
    expect(guardBrowserTools({ mcp__interix__navigate: { execute: async () => 1 } })).toBe(0)
    delete process.env.GORA_API_AGENT_BROWSER_PRIVATE
  })
})

describe("caps of background shells", () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "gora-cgroup-")) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  it("reads the caps from the environment (default 4 GB, no CPU cap)", () => {
    expect(shellCaps({})).toEqual({ memoryBytes: 4096 * 1024 * 1024, cpuPercent: 0 })
    expect(shellCaps({ GORA_BG_SHELL_MEM_MB: "512", GORA_BG_SHELL_CPU_PERCENT: "150" })).toEqual({ memoryBytes: 512 * 1024 * 1024, cpuPercent: 150 })
    expect(shellCaps({ GORA_BG_SHELL_MEM_MB: "0" }).memoryBytes).toBe(0)
  })
  it("a writable cgroup v2 tree gets a group with memory.max, no swap and cpu.max; a read-only or missing tree gets none", () => {
    expect(createShellCgroup("bash_1", { memoryBytes: 1 << 30, cpuPercent: 0 }, join(root, "missing"))).toBeNull()
    writeFileSync(join(root, "cgroup.controllers"), "cpuset cpu io memory pids\n")
    const group = createShellCgroup("bash_1", { memoryBytes: 1 << 30, cpuPercent: 150 }, root)!
    expect(readFileSync(join(group.dir, "memory.max"), "utf8")).toBe(String(1 << 30))
    expect(readFileSync(join(group.dir, "memory.swap.max"), "utf8")).toBe("0")
    expect(readFileSync(join(group.dir, "cpu.max"), "utf8")).toBe("150000 100000")
    expect(withinCgroup(group, { file: "/bin/bash", args: ["-lc", "npm run dev"] })).toEqual({ file: "/bin/sh", args: ["-c", `echo $$ > "${group.dir}/cgroup.procs" 2>/dev/null || echo "gora: the memory cap of this shell could not be applied (the cgroup refused it); the shell runs under the memory watch only" >&2; exec "$@"`, "sh", "/bin/bash", "-lc", "npm run dev"] })
    expect(createShellCgroup("bash_2", { memoryBytes: 0, cpuPercent: 0 }, root)).toBeNull()
  })
  it("sums the resident memory of one process group from /proc, whatever the command name holds", () => {
    const proc = join(root, "proc")
    const add = (pid: number, comm: string, pgrp: number, pages: number) => { mkdirSync(join(proc, String(pid)), { recursive: true }); writeFileSync(join(proc, String(pid), "stat"), `${pid} (${comm}) S 1 ${pgrp} ${pgrp} 0 -1 0`); writeFileSync(join(proc, String(pid), "statm"), `100 ${pages} 10 1 0 5 0`) }
    add(100, "node", 100, 1000)
    add(101, "a b) c (d", 100, 500)
    add(200, "other", 200, 9999)
    expect(groupResidentBytes(100, proc, 4096)).toBe(1480 * 4096)
    expect(groupResidentBytes(100, join(root, "nope"))).toBeNull()
  })
  it("the memory watch fires once when the group goes over its cap", async () => {
    const seen: number[] = []
    let bytes = 100
    const stop = watchGroupMemory(4242, 1000, (b) => seen.push(b), { intervalMs: 5, read: () => bytes })
    await new Promise((r) => setTimeout(r, 20))
    expect(seen).toEqual([])
    bytes = 5000
    await new Promise((r) => setTimeout(r, 30))
    expect(seen).toEqual([5000])
    stop()
  })
})

describe("fallback model", () => {
  it("is opt-in: none by default, the environment or the stored setting names it, and the same model is no switch", () => {
    delete process.env.GORA_API_AGENT_FALLBACK_MODEL
    expect(fallbackModelFor("openai:x")).toBeNull()
    process.env.GORA_API_AGENT_FALLBACK_MODEL = "openai:x=cheap/model"
    expect(fallbackModelFor("openai:x")).toBe("cheap/model")
    expect(fallbackModelFor("openai:y")).toBeNull()
    expect(pickFallback("openai:x", "big/model")).toBe("cheap/model")
    expect(pickFallback("openai:x", "cheap/model")).toBeNull()
    delete process.env.GORA_API_AGENT_FALLBACK_MODEL
  })
  it.skipIf(!process.versions.electron)("the stored setting round-trips and clears", () => {
    const sqlite: any = new Database(":memory:")
    sqlite.exec("CREATE TABLE hub_runtime (key text PRIMARY KEY, value text)")
    setFallbackModel("openai:x", " other/model ", sqlite)
    expect(fallbackModelFor("openai:x", sqlite)).toBe("other/model")
    setFallbackModel("openai:x", null, sqlite)
    expect(fallbackModelFor("openai:x", sqlite)).toBeNull()
    sqlite.close()
  })
})

describe.skipIf(!process.versions.electron)("the 400/422 field refusals survive a restart", () => {
  it("a refused field is stored, read back by a fresh process, forgotten on request, and expires", async () => {
    const sqlite: any = new Database(":memory:")
    sqlite.exec("CREATE TABLE hub_runtime (key text PRIMARY KEY, value text)")
    // The store the module uses is the open profile; here the handle is passed through the module's own default, so route it.
    const { kv } = await import("../../db/kv")
    const origGet = kv.getJson, origSet = kv.setJson, origRemove = kv.remove, origList = kv.listPrefix
    ;(kv as any).listPrefix = (prefix: string, options: any) => origList(prefix, options, sqlite)
    ;(kv as any).getJson = (key: string) => origGet(key, sqlite)
    ;(kv as any).setJson = (key: string, value: unknown) => origSet(key, value, sqlite)
    ;(kv as any).remove = (key: string) => origRemove(key, sqlite)
    try {
      resetParamFallbackForTests()
      const bodies: any[] = []
      const host: any = async (_url: string, init: any) => {
        const body = JSON.parse(init.body); bodies.push(body)
        return "stream_options" in body ? new Response('{"error":{"message":"Unknown parameter: stream_options"}}', { status: 400 }) : new Response("{}", { status: 200 })
      }
      const send = (fetcher: any) => fetcher("https://h.example/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", stream_options: { include_usage: true } }) })
      await send(withParamFallback(host, "https://h.example"))
      expect(bodies.map((b) => "stream_options" in b)).toEqual([true, false])
      expect(JSON.parse(sqlite.prepare("SELECT value FROM hub_runtime WHERE key='apiagent:refused:https://h.example|m'").get().value).fields).toEqual(["stream_options"])
      // A restart: memory empty, the store remembers: the first request already goes without the field.
      resetParamFallbackForTests(); bodies.length = 0
      await send(withParamFallback(host, "https://h.example"))
      expect(bodies.map((b) => "stream_options" in b)).toEqual([false])
      // The owner changed the server behind the connection.
      forgetRefusedFields("https://h.example"); bodies.length = 0
      await send(withParamFallback(host, "https://h.example"))
      expect(bodies.map((b) => "stream_options" in b)).toEqual([true, false])
      // An old refusal is not trusted.
      resetParamFallbackForTests()
      sqlite.prepare("UPDATE hub_runtime SET value=? WHERE key=?").run(JSON.stringify({ fields: ["stream_options"], at: Date.now() - 31 * 24 * 3_600_000 }), "apiagent:refused:https://h.example|m")
      bodies.length = 0
      await send(withParamFallback(host, "https://h.example"))
      expect(bodies.map((b) => "stream_options" in b)).toEqual([true, false])
    } finally {
      ;(kv as any).getJson = origGet; (kv as any).setJson = origSet; (kv as any).remove = origRemove; (kv as any).listPrefix = origList
      resetParamFallbackForTests(); sqlite.close()
    }
  })
})
