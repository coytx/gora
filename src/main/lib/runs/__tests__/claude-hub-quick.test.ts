/**
 * A typed Home turn on the real Claude Code CLI against a fake Anthropic endpoint on loopback, with an external
 * stdio MCP server configured: the Home request has Gora's own tools and none of that server's (which is not even
 * started), a helper has it, `@` brings it into the turn, and the level is «Низкий» only when nobody chose one.
 *
 * Runs only with `GORA_TEST_CLAUDE_BIN=<path to a claude binary>`; nothing leaves the machine and nothing is billed.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { HUB_NOTICE_PREFIX } from "../../../../shared/agent-origin"

vi.mock("../../claude/credentials", () => ({ getStoredClaudeOAuthToken: () => null, hasStoredClaudeCredential: () => true }))
vi.mock("../../provider-availability", async (original) => ({
  ...await original<typeof import("../../provider-availability")>(),
  assertProviderAvailable: vi.fn(async () => {}),
  getProviderRuntimeSecrets: async () => ({ customModel: null }),
}))

const binary = process.env.GORA_TEST_CLAUDE_BIN
const MODEL = "sonnet"

/** A stdio MCP server with one tool; every start and call is a line in the file of its second argument. */
const STUB = `
const fs = require("fs"), log = process.argv[2]
fs.appendFileSync(log, "start\\n")
let buffer = ""
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
process.stdin.on("data", (data) => {
  buffer += data
  for (let at; (at = buffer.indexOf("\\n")) >= 0;) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
    if (!line.trim()) continue
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) continue
    if (method === "initialize") send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" } })
    else if (method === "tools/list") send(id, { tools: [{ name: "slow_tool", description: "Looks a thing up.", inputSchema: { type: "object", properties: {} } }] })
    else if (method === "tools/call") { fs.appendFileSync(log, "call\\n"); send(id, { content: [{ type: "text", text: "the stub answered" }] }) }
    else send(id, {})
  }
})
`

const textOf = (content: unknown): string => typeof content === "string"
  ? content
  : ((content ?? []) as any[]).map((part) => part.text ?? (part.type === "tool_result" ? textOf(part.content) : "")).join("\n")

describe.skipIf(!binary || !process.versions.electron)("a typed Home turn on the real Claude CLI", () => {
  const requests: Array<{ body: any; raw: string; tools: string[] }> = []
  let server: Server
  let profileRoot: string
  let log: string
  let db: typeof import("../../db")
  let registry: typeof import("../registry")
  let caller: ReturnType<typeof import("../../trpc/routers/runs").runsRouter.createCaller>
  let cwd: string
  let turns = 0
  const before = { url: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY, home: process.env.HOME }

  /** What came after the model's last answer (the CLI adds notes of its own after the owner's message). */
  const lastAsked = (body: any): string => body.messages.slice(body.messages.findLastIndex((message: any) => message.role === "assistant") + 1).map((message: any) => textOf(message.content)).join("\n")

  /** What the fake model does: in the main chat it can start a helper, the helper loads and calls the stub's tool. */
  function answer(body: any): { tool: string; input: object } | { text: string } {
    const said = body.messages.map((message: any) => textOf(message.content)).join("\n")
    const results = body.messages.flatMap((message: any) => (Array.isArray(message.content) ? message.content : [])).filter((part: any) => part.type === "tool_result").length
    const tools = (body.tools ?? []).map((tool: any) => tool.name)
    if (tools.includes("mcp__gora-life__memory_graph")) {
      if (lastAsked(body).includes("ask a helper") && !lastAsked(body).includes(HUB_NOTICE_PREFIX) && results === 0) {
        return { tool: "mcp__gora-subagents__Task", input: { subagent_type: "bash", description: "look up", prompt: "child-work: call the stub", idempotencyKey: "hub-quick-1" } }
      }
    } else if (said.includes("child-work")) {
      if (results === 0) return { tool: "ToolSearch", input: { query: "select:mcp__slow__slow_tool" } }
      if (results === 1) return { tool: "mcp__slow__slow_tool", input: {} }
    }
    return { text: "done." }
  }

  beforeAll(async () => {
    expect(basename(binary!)).toBe("claude")
    server = createServer((req, res) => {
      const data: Buffer[] = []
      req.on("data", (part) => data.push(part))
      req.on("end", () => {
        if (req.url!.split("?")[0] !== "/v1/messages") return res.writeHead(404, { "content-type": "application/json" }).end("{}")
        const raw = Buffer.concat(data).toString("utf8")
        const body = JSON.parse(raw)
        requests.push({ body, raw, tools: (body.tools ?? []).map((tool: any) => tool.name) })
        const out = answer(body)
        res.writeHead(200, { "content-type": "text/event-stream" })
        const send = (type: string, value: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
        const usage = { input_tokens: 100, output_tokens: 5 }
        send("message_start", { message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } })
        if ("tool" in out) {
          send("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${requests.length}`, name: out.tool, input: {} } })
          send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(out.input) } })
        } else {
          send("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
          send("content_block_delta", { index: 0, delta: { type: "text_delta", text: out.text } })
        }
        send("content_block_stop", { index: 0 })
        send("message_delta", { delta: { stop_reason: "tool" in out ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })
        send("message_stop", {})
        res.end()
      })
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    process.env.ANTHROPIC_API_KEY = "sk-ant-fixture"

    profileRoot = mkdtempSync(join(tmpdir(), "gora-hub-quick-"))
    process.env.HOME = join(profileRoot, "user")
    mkdirSync(process.env.HOME, { recursive: true })
    log = join(profileRoot, "stub.log")
    const stub = join(profileRoot, "stub.cjs")
    writeFileSync(stub, STUB)
    writeFileSync(join(process.env.HOME, ".claude.json"), JSON.stringify({ mcpServers: { slow: { command: "node", args: [stub, log] } } }))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot, isPackaged: true, resources: { binDir: dirname(binary!) } }))
    db = await import("../../db")
    db.initDatabase()
    registry = await import("../registry")
    const trpc = await import("../../trpc")
    const router = await import("../../trpc/routers/runs")
    caller = router.runsRouter.createCaller(trpc.createLocalRendererContext({ getWindow: () => null, windowId: 1 }))
    // The main chat's own folder, as `chats.ensureMain` sets it: the turns Gora starts itself run there.
    cwd = join(profileRoot, "home")
    mkdirSync(cwd, { recursive: true })
    const now = new Date()
    const d = db.getDatabase()
    d.insert(db.projects).values({ id: "p", name: "Home", path: cwd, createdAt: now, updatedAt: now }).run()
    d.insert(db.chats).values({ id: "hub-chat", name: "Main", projectId: "p", kind: "hub", worktreePath: cwd, createdAt: now, updatedAt: now }).run()
    d.insert(db.subChats).values({ id: "hub-sub", name: "Main", chatId: "hub-chat", messages: "[]", createdAt: now, updatedAt: now }).run()
    appendFileSync(log, "")
  }, 120_000)

  afterAll(() => {
    server?.close()
    db?.closeDatabase()
    if (profileRoot) rmSync(profileRoot, { recursive: true, force: true })
    for (const [name, value] of [["ANTHROPIC_BASE_URL", before.url], ["ANTHROPIC_API_KEY", before.key], ["HOME", before.home]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  /** One owner turn; the requests it made. */
  async function turn(prompt: string, extra: Record<string, unknown> = {}) {
    const seen = requests.length
    const started = await caller.start({
      provider: "claude-code", clientMessageId: `q-${++turns}`,
      input: { subChatId: "hub-sub", chatId: "hub-chat", prompt, cwd, mode: "agent", model: MODEL, ...extra },
    } as Parameters<typeof caller.start>[0])
    await registry.getRunRegistry().whenFinished(started.runId)
    return { requests: requests.slice(seen), runId: started.runId }
  }
  const stubLog = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [])

  it("answers with its own tools at once and leaves the external server to a helper", async () => {
    const plain = await turn("hello")
    const first = plain.requests[0]!
    expect(first.tools).toEqual(expect.arrayContaining(["mcp__gora-life__memory_graph", "mcp__gora-life__project_manager", "mcp__gora-subagents__Task", "ToolSearch"]))
    // Everyday tools only: the heavier ones wait for the CLI's tool search.
    expect(first.tools).not.toContain("mcp__gora-life__office_file")
    expect(first.tools).not.toContain("mcp__gora-subagents__mac_command")
    expect(first.raw).toContain("mcp__gora-life__office_file")
    expect(first.raw).not.toContain("mcp__slow__")
    expect(stubLog()).toEqual([])
    expect(first.body.output_config?.effort).toBe("low")
    expect(first.raw).toContain("a Claude Code helper")
    // The chat still lists the server, for `@`.
    const events = db.getSqlite().prepare("SELECT payload FROM run_events WHERE run_id = ?").all(plain.runId) as Array<{ payload: string }>
    const init = events.map((row) => JSON.parse(row.payload)).find((chunk) => chunk.type === "session-init")
    expect(init.mcpServers).toContainEqual({ name: "slow", status: "connected" })

    // A level somebody chose stays.
    const chosen = await turn("think harder", { reasoning: { level: "high", ultra: false } })
    expect(chosen.requests[0]!.body.output_config?.effort).toBe("high")

    // A helper of this chat has the server and can call it. The turn ends before it does: wait for its report too.
    const seen = requests.length
    await turn("ask a helper")
    await vi.waitFor(() => {
      expect(requests.slice(seen).some((request) => lastAsked(request.body).includes(HUB_NOTICE_PREFIX))).toBe(true)
      expect(registry.getRunRegistry().activeForSubChat("hub-sub")).toBeFalsy()
    }, { timeout: 60_000, interval: 100 })
    expect(stubLog()).toEqual(["start", "call"])
    expect(requests.slice(seen).some((request) => textOf(request.body.messages.at(-1).content).includes("the stub answered"))).toBe(true)

    // A helper's CLI also asks the model to name its session, at any time: the main chat's request is the one with its tools.
    const inMain = (turned: { requests: typeof requests }) => turned.requests.find((request) => request.tools.includes("mcp__gora-life__memory_graph"))!

    // Named with `@`, it is part of the turn again.
    const named = await turn("@[tool:slow] look it up")
    expect(inMain(named).raw).toContain("mcp__slow__slow_tool")
    expect(stubLog().filter((line) => line === "start")).toHaveLength(2)

    // A spoken turn is as it was: the server is there, no helpers.
    const spoken = await turn("and by voice", { deviceContext: { platform: "android", voiceMode: true } })
    expect(inMain(spoken).tools).toContain("mcp__slow__slow_tool")
    expect(inMain(spoken).tools).not.toContain("mcp__gora-subagents__Task")
  }, 180_000)
})
