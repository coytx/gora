/**
 * The Home chat on an ACP engine: a turn whose agent session has grown past
 * the threshold reaches the engine with `forceNewSession` and the last
 * exchanges in the hub system prompt (a fresh ACP session reads it), for Claude
 * in `hub.carryOver` (its turn message); smaller sessions and other chats are
 * left alone. Fake engines through the shared pipeline's test seam. Run with
 * Electron's Node (better-sqlite3 ABI).
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { HUB_SESSION_ROTATE_CHARS } from "../../life/hub-session-rotation"
import type { EngineTurn } from "../engine"
import type { RunOutcome } from "../registry"

const claudeSdk = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock("../../claude/credentials", () => ({ getStoredClaudeOAuthToken: () => "fixture-active-gora-token", hasStoredClaudeCredential: () => true }))
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: claudeSdk.query,
  tool: (name: string, description: string, inputSchema: unknown, execute: unknown) => ({ name, description, inputSchema, execute }),
  createSdkMcpServer: (options: unknown) => options,
}))
vi.mock("../../provider-availability", () => ({
  assertProviderAvailable: vi.fn(async () => {}),
  getProviderRuntimeSecrets: async () => ({ customModel: null, cursorApiKey: "cursor-test-key" }),
  ProviderUnavailableError: class ProviderUnavailableError extends Error {},
}))

type Db = typeof import("../../db")
type EngineModule = typeof import("../engine")
type RunsRouterModule = typeof import("../../trpc/routers/runs")
type TrpcModule = typeof import("../../trpc")
type RegistryModule = typeof import("../registry")

const PROVIDERS = ["claude-code", "kimi"] as const

describe.skipIf(!process.versions.electron)("Home chat agent session rotation", () => {
  let profileRoot: string
  let db: Db
  let engine: EngineModule
  let runsRouter: RunsRouterModule
  let trpc: TrpcModule
  let registryModule: RegistryModule
  const cwd = "/tmp/gora-hub-rotation"
  const seen: Array<{ forceNewSession: boolean | undefined; systemPrompt: string | null; prompt: string; carryOver: string | null }> = []

  const sqlite = () => db.getSqlite()
  const capture = async (turn: EngineTurn): Promise<RunOutcome> => {
    seen.push({ forceNewSession: turn.input.forceNewSession, systemPrompt: turn.hub?.systemPrompt ?? null, prompt: turn.input.prompt, carryOver: turn.hub?.carryOver ?? null })
    turn.run.sink.emit({ type: "start" })
    return { status: "completed" }
  }
  const setMessages = (subChatId: string, messages: unknown[]) =>
    sqlite().prepare("UPDATE sub_chats SET messages = ? WHERE id = ?").run(JSON.stringify(messages), subChatId)
  const session = (provider: string, sessionId: string, chars: number) => [
    { id: "u1", role: "user", parts: [{ type: "text", text: "find the latest mobile build" }] },
    {
      id: "a1", role: "assistant", metadata: { provider, sessionId },
      parts: [{ type: "tool-Bash", state: "output-available", input: { command: "ls" }, output: "x".repeat(chars) }, { type: "text", text: "It is app-release-36.apk" }],
    },
  ]
  const start = async (provider: (typeof PROVIDERS)[number], subChatId: string, chatId: string, id: string, extra: Record<string, unknown> = {}) => {
    const caller = runsRouter.runsRouter.createCaller(trpc.createLocalRendererContext({ getWindow: () => null, windowId: 1 }))
    const started = await caller.start({
      provider, clientMessageId: `m-${id}`,
      input: { subChatId, chatId, prompt: "hi", cwd, mode: "agent", ...(provider === "kimi" ? { runId: `run-${id}` } : {}), ...extra },
    } as Parameters<typeof caller.start>[0])
    await registryModule.getRunRegistry().whenFinished(started.runId)
    return seen[seen.length - 1]!
  }

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-hub-rotation-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    registryModule = await import("../registry")
    engine = await import("../engine")
    trpc = await import("../../trpc")
    runsRouter = await import("../../trpc/routers/runs")

    const now = new Date()
    const d = db.getDatabase()
    d.insert(db.projects).values({ id: "project-home", name: "Home", path: cwd, createdAt: now, updatedAt: now }).run()
    d.insert(db.chats).values({ id: "hub-chat", name: "Main", projectId: "project-home", kind: "hub", createdAt: now, updatedAt: now }).run()
    d.insert(db.chats).values({ id: "work-chat", name: "W", projectId: "project-home", createdAt: now, updatedAt: now }).run()
    d.insert(db.subChats).values({ id: "hub-sub", name: "Main", chatId: "hub-chat", messages: "[]", createdAt: now, updatedAt: now }).run()
    d.insert(db.subChats).values({ id: "work-sub", name: "W", chatId: "work-chat", messages: "[]", createdAt: now, updatedAt: now }).run()
  })

  afterAll(() => {
    for (const provider of PROVIDERS) engine.setEngineRunForTests(provider, null)
    registryModule.setRunRegistry(null)
    db.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {} }))
    sqlite().prepare("DELETE FROM runs").run()
    sqlite().prepare("UPDATE sub_chats SET messages = '[]', stream_id = NULL").run()
    seen.length = 0
    for (const provider of PROVIDERS) engine.setEngineRunForTests(provider, capture)
  })

  it("starts a fresh agent session with the last exchanges once the Home session is too large", async () => {
    setMessages("hub-sub", session("kimi", "session-grown", HUB_SESSION_ROTATE_CHARS + 10_000))
    const turn = await start("kimi", "hub-sub", "hub-chat", "big")
    expect(turn.forceNewSession).toBe(true)
    expect(turn.systemPrompt).toContain("## Conversation so far")
    expect(turn.systemPrompt).toContain("Owner: find the latest mobile build")
    expect(turn.systemPrompt).toContain("Assistant: It is app-release-36.apk")
    // The owner's request itself is unchanged.
    expect(turn.prompt).toBe("hi")
  })

  it("resumes a Home session that is still small", async () => {
    setMessages("hub-sub", session("kimi", "session-small", 2_000))
    const turn = await start("kimi", "hub-sub", "hub-chat", "small")
    expect(turn.forceNewSession).toBeUndefined()
    expect(turn.systemPrompt).not.toBeNull()
    expect(turn.systemPrompt).not.toContain("## Conversation so far")
  })

  it("leaves a project chat's large session alone", async () => {
    setMessages("work-sub", session("kimi", "session-work", HUB_SESSION_ROTATE_CHARS * 2))
    const turn = await start("kimi", "work-sub", "work-chat", "work")
    expect(turn.forceNewSession).toBeUndefined()
    expect(turn.systemPrompt).toBeNull()
  })

  const CLAUDE_SESSION = "22222222-2222-4222-8222-222222222222"
  const claudeSession = (contextTokens: number) => [
    { id: "u0", role: "user", parts: [{ type: "text", text: "hello" }] },
    { id: "a0", role: "assistant", metadata: { provider: "claude-code", sessionId: CLAUDE_SESSION, contextTokens: 20_000 }, parts: [{ type: "text", text: "hi" }] },
    { id: "u1", role: "user", parts: [{ type: "text", text: "find the latest mobile build" }] },
    { id: "a1", role: "assistant", metadata: { provider: "claude-code", sessionId: CLAUDE_SESSION, contextTokens }, parts: [{ type: "text", text: "It is app-release-36.apk" }] },
  ]

  it("starts Claude's grown session over, the last exchanges for the message", async () => {
    setMessages("hub-sub", claudeSession(120_000))
    const turn = await start("claude-code", "hub-sub", "hub-chat", "claude")
    expect(turn.forceNewSession).toBe(true)
    expect(turn.carryOver).toContain("Assistant: It is app-release-36.apk")
    expect(turn.systemPrompt).not.toContain("## Conversation so far")
  })

  it("resumes Claude's small session", async () => {
    setMessages("hub-sub", claudeSession(50_000))
    const turn = await start("claude-code", "hub-sub", "hub-chat", "claude-small")
    expect(turn.forceNewSession).toBeFalsy()
    expect(turn.carryOver).toBeNull()
  })

  it("starts it over on a spoken turn too: the Home chat may be used by voice alone", async () => {
    setMessages("hub-sub", claudeSession(120_000))
    const turn = await start("claude-code", "hub-sub", "hub-chat", "spoken", { deviceContext: { platform: "android", voiceMode: true } })
    expect(turn.forceNewSession).toBe(true)
  })

  it("does not start Claude over while a background job of an earlier turn is still running", async () => {
    const { watchClaudeTail, stopClaudeTails } = await import("../../engines/claude/background-tail")
    const silent = new Promise<never>(() => {})
    void watchClaudeTail({
      subChatId: "hub-sub", sessionId: CLAUDE_SESSION, iterator: { next: () => silent }, pending: silent,
      liveTasks: new Map([["job", {}]]), nestedTaskIds: new Set(), stop: () => {}, onWake: () => {},
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
    })
    try {
      setMessages("hub-sub", claudeSession(120_000))
      const turn = await start("claude-code", "hub-sub", "hub-chat", "job")
      expect(turn.forceNewSession).toBeFalsy()
    } finally {
      stopClaudeTails()
    }
  })

  it.each([
    ["a background job's report", { backgroundWake: true }],
    ["a lock-screen turn", { deviceContext: { platform: "android", locked: true } }],
  ])("does not start Claude over on %s", async (_name, extra) => {
    setMessages("hub-sub", claudeSession(120_000))
    const turn = await start("claude-code", "hub-sub", "hub-chat", `keep-${Object.keys(extra)[0]}-${JSON.stringify(extra).length}`, extra)
    expect(turn.forceNewSession).toBeFalsy()
  })
})
