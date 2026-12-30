/**
 * The Home chat on the real Claude Code CLI against a fake Anthropic endpoint on
 * loopback: what each request of a session carries. The CLI keeps the system
 * prompt of the session's start, so the hub context goes with the turns; past the
 * threshold a new session starts with the last exchanges.
 *
 * Runs only with `GORA_TEST_CLAUDE_BIN=<path to a claude binary>`; nothing leaves
 * the machine and nothing is billed.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("../../claude/credentials", () => ({ getStoredClaudeOAuthToken: () => null, hasStoredClaudeCredential: () => true }))
vi.mock("../../provider-availability", () => ({
  assertProviderAvailable: vi.fn(async () => {}),
  getProviderRuntimeSecrets: async () => ({ customModel: null }),
  ProviderUnavailableError: class ProviderUnavailableError extends Error {},
}))

const binary = process.env.GORA_TEST_CLAUDE_BIN

interface Recorded {
  system: string
  /** Every message of the request as text, and what came after the model's last answer (the CLI may add its own notes). */
  all: string
  last: string
  messages: number
  tools: number
}

const textOf = (content: unknown): string => typeof content === "string"
  ? content
  : ((content ?? []) as any[]).map((part) => part.text ?? (part.type === "tool_result" ? textOf(part.content) : "")).join("\n")

describe.skipIf(!binary || !process.versions.electron)("Home chat on the real Claude CLI", () => {
  const requests: Recorded[] = []
  /** What the fake model reports as sent, and whether it refuses the next request. */
  const model = { inputTokens: 21_000, refuse: false }
  let server: Server
  let profileRoot: string
  let db: typeof import("../../db")
  let registry: typeof import("../registry")
  let memory: typeof import("../../life/memory-graph")
  let modes: typeof import("../../life/chat-modes")
  let caller: ReturnType<typeof import("../../trpc/routers/runs").runsRouter.createCaller>
  let cwd: string
  let turns = 0
  const before = { url: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY }

  beforeAll(async () => {
    expect(basename(binary!)).toBe("claude")
    server = createServer((req, res) => {
      const data: Buffer[] = []
      req.on("data", (part) => data.push(part))
      req.on("end", () => {
        const path = req.url!.split("?")[0]
        if (path !== "/v1/messages") return res.writeHead(404, { "content-type": "application/json" }).end("{}")
        const body = JSON.parse(Buffer.concat(data).toString("utf8"))
        requests.push({
          system: textOf(body.system),
          all: body.messages.map((message: any) => textOf(message.content)).join("\n"),
          last: body.messages.slice(body.messages.findLastIndex((message: any) => message.role === "assistant") + 1).map((message: any) => textOf(message.content)).join("\n"),
          messages: body.messages.length,
          tools: (body.tools ?? []).length,
        })
        if (model.refuse) {
          return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "fixture refusal" } }))
        }
        const usage = { input_tokens: model.inputTokens, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
        res.writeHead(200, { "content-type": "text/event-stream" })
        const send = (type: string, value: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
        send("message_start", { message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } })
        send("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
        send("content_block_delta", { index: 0, delta: { type: "text_delta", text: `answer number ${requests.length}.` } })
        send("content_block_stop", { index: 0 })
        send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })
        send("message_stop", {})
        res.end()
      })
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    process.env.ANTHROPIC_API_KEY = "sk-ant-fixture"

    profileRoot = mkdtempSync(join(tmpdir(), "gora-hub-cli-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot, isPackaged: true, resources: { binDir: dirname(binary!) } }))
    db = await import("../../db")
    db.initDatabase()
    registry = await import("../registry")
    memory = await import("../../life/memory-graph")
    modes = await import("../../life/chat-modes")
    const trpc = await import("../../trpc")
    const router = await import("../../trpc/routers/runs")
    caller = router.runsRouter.createCaller(trpc.createLocalRendererContext({ getWindow: () => null, windowId: 1 }))
    cwd = join(profileRoot, "data", "documents-agent")
    mkdirSync(cwd, { recursive: true })
    const now = new Date()
    const d = db.getDatabase()
    d.insert(db.projects).values({ id: "p", name: "Home", path: cwd, createdAt: now, updatedAt: now }).run()
    d.insert(db.chats).values({ id: "hub-chat", name: "Main", projectId: "p", kind: "hub", createdAt: now, updatedAt: now }).run()
    d.insert(db.subChats).values({ id: "hub-sub", name: "Main", chatId: "hub-chat", messages: "[]", createdAt: now, updatedAt: now }).run()
  }, 120_000)

  afterAll(() => {
    server?.close()
    db?.closeDatabase()
    if (profileRoot) rmSync(profileRoot, { recursive: true, force: true })
    if (before.url === undefined) delete process.env.ANTHROPIC_BASE_URL
    else process.env.ANTHROPIC_BASE_URL = before.url
    if (before.key === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = before.key
  })

  /** One owner turn; the requests it made. */
  async function turn(prompt: string, extra: Record<string, unknown> = {}) {
    const seen = requests.length
    const started = await caller.start({
      provider: "claude-code", clientMessageId: `m-${++turns}`,
      input: { subChatId: "hub-sub", chatId: "hub-chat", prompt, cwd, mode: "agent", model: "claude-haiku-4-5-20251001", ...extra },
    } as Parameters<typeof caller.start>[0])
    await registry.getRunRegistry().whenFinished(started.runId)
    return requests.slice(seen)
  }
  const transcript = () => (db.getSqlite().prepare("SELECT messages, session_id AS sessionId FROM sub_chats WHERE id = 'hub-sub'").get() as { messages: string; sessionId: string })
  const lastRequest = async (prompt: string, extra?: Record<string, unknown>) => (await turn(prompt, extra)).at(-1)!

  it("sends the hub context in the turns, then only what changed, and starts over past the threshold", async () => {
    const first = await turn("Please remember: my bicycle is called Comet")
    // No side request that names the session.
    expect(first.every((request) => request.tools > 0)).toBe(true)
    expect(first[0]!.system).toContain("## Current context")
    expect(first[0]!.system).not.toContain("## Today digest\n```json")
    expect(first[0]!.last).toContain("## Today digest\n```json")
    const session = transcript().sessionId

    // A new fact is in the very next request of the same session.
    memory.memoryGraph.upsertNode({ kind: "fact", title: "The bicycle lives in the blue shed" })
    const second = await lastRequest("where is the bicycle?")
    expect(second.messages).toBeGreaterThan(1)
    expect(second.last).toContain("blue shed")
    expect(second.last).not.toContain("Today digest")
    expect(second.system).toBe(first[0]!.system)
    expect(transcript().sessionId).toBe(session)

    // A changed personality, on a spoken turn of the same session.
    const mode = modes.chatModes.create({ name: "Brief", systemPrompt: "Answer in five words." })
    modes.chatModes.setActive(mode.id)
    const spoken = await lastRequest("and the bicycle now?", { deviceContext: { platform: "android", voiceMode: true } })
    expect(spoken.last).toContain("Answer in five words.")
    expect(spoken.system).toBe(first[0]!.system)

    // A turn the model never answered sends its changes again.
    memory.memoryGraph.upsertNode({ kind: "fact", title: "The bicycle needs a new chain" })
    model.refuse = true
    const refused = await lastRequest("what does the bicycle need?")
    expect(refused.last).toContain("new chain")
    model.refuse = false
    const retried = await lastRequest("what does the bicycle need, again?")
    expect(retried.last).toContain("new chain")

    // A locked phone: the rules reach the resumed session, and the next turn lifts them.
    const locked = await lastRequest("set a timer", { deviceContext: { platform: "android", locked: true } })
    expect(locked.last).toContain("## Телефон заблокирован")
    const unlocked = await lastRequest("thanks")
    expect(unlocked.last).toContain("Телефон разблокирован")

    for (const n of [1, 2, 3]) await turn(`small talk ${n}`)
    // The session has grown: the next turn after it starts a new one.
    model.inputTokens = 120_000
    await turn("the last big question")
    model.inputTokens = 22_000
    const stored = JSON.parse(transcript().messages) as unknown[]
    const fresh = await lastRequest("carry on with the bicycle")
    expect(transcript().sessionId).not.toBe(session)
    expect(fresh.messages).toBe(1)
    expect(fresh.all.match(/## Conversation so far/g)).toHaveLength(1)
    expect(fresh.all.match(/Owner: the last big question/g)).toHaveLength(1)
    expect(fresh.all).toContain("Owner: small talk 1")
    expect(fresh.all).not.toContain("Owner: where is the bicycle?")
    expect(fresh.all).toMatch(/the whole conversation is in \S+chat-history-[0-9a-f]+\.md/)
    // A new session gets everything again.
    expect(fresh.last).toContain("## Today digest\n```json")
    expect(fresh.last).toContain("Answer in five words.")
    expect(fresh.last).toContain("blue shed")
    // The owner's chat: nothing added but this turn's question and answer, and no context block in it.
    const after = JSON.parse(transcript().messages) as unknown[]
    expect(after.slice(0, stored.length)).toEqual(stored)
    expect(after).toHaveLength(stored.length + 2)
    expect(transcript().messages).not.toContain("Today digest")
    expect(transcript().messages).not.toContain("Conversation so far")

    // And it is resumed from there.
    const next = await lastRequest("ok")
    expect(next.messages).toBeGreaterThan(1)
    expect(next.last).not.toContain("Today digest")
  }, 180_000)
})
