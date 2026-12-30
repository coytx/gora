/**
 * The Hub personality on ACP engines (Kimi, Codex, …). The ACP provider sends
 * the system prompt only on a fresh agent session; every later turn carries
 * just the user message. The adapter therefore puts the personality (and the
 * hub context the session has not seen) into the turn prompt when it changed,
 * and remembers per sub-chat what the session was told.
 */
import Database from "better-sqlite3"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { z } from "zod"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { migrateDatabase, REPO_MIGRATIONS_DIR } from "../../../db/migrate"

let sqlite: Database.Database
vi.mock("../../../db", async (orig) => ({ ...(await orig<object>()), getSqlite: () => sqlite }))

const streamCalls: Array<{ messages: any[] }> = []
let finishReason: "stop" | "error" = "stop"
vi.mock("ai", async (orig) => ({
  ...(await orig<object>()),
  streamText: vi.fn((options: { messages: any[] }) => {
    streamCalls.push(options)
    return {
      toUIMessageStream: ({ onFinish }: { onFinish: (event: any) => Promise<void> }) => new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "start" })
          controller.enqueue({ type: "text-start", id: "t" })
          controller.enqueue({ type: "text-delta", id: "t", delta: "Ок" })
          controller.enqueue({ type: "text-end", id: "t" })
          controller.enqueue({ type: "finish", finishReason })
          await onFinish({ responseMessage: { id: `a${streamCalls.length}`, role: "assistant", parts: [{ type: "text", text: "Ок" }] }, finishReason })
          controller.close()
        },
      }),
    }
  }),
}))

/** The provider process of the sub-chat: its agent session and the library's private fresh flag. */
const agent = { sessionId: "sess-1", fresh: true }
vi.mock("../provider", async (orig) => ({
  ...(await orig<object>()),
  getOrCreateSubChatProvider: vi.fn(async () => {
    const model = { isFreshSession: agent.fresh }
    return { model, languageModel: () => model, getSessionId: () => agent.sessionId, tools: {}, cleanup: vi.fn() }
  }),
  cleanupSubChatProvider: vi.fn(),
  createAcpProvider: vi.fn(),
}))
vi.mock("../definitions", () => ({
  anyEngineSchema: z.string(),
  assertAcpEngineAvailable: vi.fn(async () => {}),
  engineHooks: {
    describeError: (_d: unknown, error: unknown) => String(error),
    isAuthError: () => false,
    normalizeChunk: (_d: unknown, chunk: unknown) => chunk,
    normalizeMessage: (_d: unknown, message: unknown) => message,
    childModelId: (_d: unknown, model: string | undefined) => model ?? "",
    wireModelId: (_d: unknown, modelId: string) => modelId,
    emptyResponseMessage: () => "empty",
  },
  getAcpEngineDefinition: () => ({ workspaceEngine: "acp" }),
  isAcpFamilyProvider: () => true,
  isAcpEngineProvider: () => true,
  isSessionNotFoundError: () => false,
  isSessionInUseError: () => false,
  lastAnswerOfAnotherEngine: () => -1,
  resolveAcpLaunch: vi.fn(),
  resolveAcpModel: vi.fn(),
  resumeSessionIdFor: (_e: unknown, _m: unknown, requested: string | undefined) => requested,
}))
vi.mock("../../../provider-availability", () => ({ getProviderRuntimeSecrets: vi.fn(async () => ({})) }))
vi.mock("../../../subagents/managed-tools", () => ({ MANAGED_SUBAGENT_GUIDE: "MANAGED GUIDE", HUB_SUBAGENT_GUIDE: "HUB GUIDE", prepareManagedAcpTools: vi.fn(async () => ({})) }))
vi.mock("../../../life/mcp-server", () => ({ createLifeAcpTools: vi.fn(() => ({})), getAcpMcpToolTraceResolver: vi.fn(() => undefined) }))
vi.mock("../../../project-orchestrator/tools", () => ({ createProjectAcpTools: vi.fn(() => ({})) }))
vi.mock("../../../project-orchestrator/context", () => ({ buildProjectTurnContext: vi.fn(async () => "") }))
vi.mock("../../../acp-process-watch", () => ({ watchAcpAgentProcess: vi.fn(() => () => {}) }))
vi.mock("../../../runs/registry", async (orig) => ({ ...(await orig<object>()), getRunRegistry: () => ({ fail: vi.fn(), providerSessions: () => new Map() }) }))

import { acpAdapter } from "../adapter"
import { acpSessionIsFresh } from "../provider"
import { readAcpTurnState } from "../../../life/hub-acp-turn-state"
import { buildHubSystemPrompt } from "../../../life/hub-prompt"
import { DEFAULT_CHAT_MODE_ID } from "../../../life/chat-modes"

const ARSEN = { id: "mode-arsen", name: "Arsen Markaryan", systemPrompt: "Ты — Арсен Маркарян.\nГовори жёстко и коротко." }
const BASE = { id: DEFAULT_CHAT_MODE_ID, name: "Основной", systemPrompt: "" }
const digest = { habitsDue: [], diaryStreak: 1, followUpsDue: [] }

const saves: any[] = []
function hubTurn(mode: typeof ARSEN, prompt = "Привет", persisted = true) {
  const abortController = new AbortController()
  return {
    input: { runId: `r${streamCalls.length}`, engine: "kimi", cwd: "/tmp", chatId: "hub", subChatId: "sub-1", prompt, mode: "agent", sessionId: agent.sessionId },
    prepared: { secrets: {}, definition: { workspaceEngine: "acp" }, resolvedModel: "kimi-m", engineModelId: "kimi-m" },
    run: { runId: "r", subChatId: "sub-1", chatId: "hub", abortController, signal: abortController.signal, sink: { emit: vi.fn() }, userMessage: null, isAuthoritative: () => true },
    scope: { hub: true, document: false, cwd: "/tmp" },
    provider: "kimi",
    documentPrompt: null,
    hub: { systemPrompt: buildHubSystemPrompt({ mode, digest }), mode, digest, evoBlock: "", graphHints: "" },
    supersedesActiveRun: false,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    transcript: () => ({ messages: [], history: [], revision: 0, sessionId: null }),
    workspaceContext: async () => "",
    requireScope: () => {},
    requireActive: () => {},
    saveAssistantMessage: vi.fn(async (message: any, options: any) => { saves.push({ message, options }); return { persisted, interrupted: false } }),
  } as any
}

const lastCall = () => {
  const call = streamCalls.at(-1)!
  return {
    system: call.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n"),
    user: call.messages.find((m) => m.role === "user").content[0].text as string,
  }
}

beforeEach(() => {
  sqlite = new Database(":memory:")
  migrateDatabase(sqlite, REPO_MIGRATIONS_DIR)
  streamCalls.length = 0
  saves.length = 0
  finishReason = "stop"
  Object.assign(agent, { sessionId: "sess-1", fresh: true })
})
afterEach(() => sqlite.close())

describe("ACP Hub personality per turn", () => {
  it("reaches the agent on every switch and is not repeated", async () => {
    // 1. Fresh session: the system prompt has the personality; the turn stays clean.
    await acpAdapter.run(hubTurn(ARSEN))
    expect(lastCall().system).toContain('## Active chat mode: "Arsen Markaryan"')
    expect(lastCall().user).not.toContain("Личность чата")
    expect(lastCall().user).toContain("Current user request:\nПривет")
    expect(readAcpTurnState("sub-1", sqlite)).toMatchObject({ sessionId: "sess-1", modeId: "mode-arsen" })

    // 2. Same session, same personality: nothing extra.
    agent.fresh = false
    await acpAdapter.run(hubTurn(ARSEN))
    expect(lastCall().user).not.toContain("Личность чата")

    // 3. Switched to «Основной»: an explicit note to drop Arsen.
    await acpAdapter.run(hubTurn(BASE))
    expect(lastCall().user).toContain("## Active chat mode: default Gora («Основной»)")
    expect(lastCall().user).toContain('("Arsen Markaryan")')
    expect(lastCall().user.indexOf("Личность чата")).toBeLessThan(lastCall().user.indexOf("Current user request:"))

    // 4. Back to Arsen, then an edited prompt: the full instructions each time.
    await acpAdapter.run(hubTurn(ARSEN))
    expect(lastCall().user).toContain("### Mode instructions\nТы — Арсен Маркарян.\nГовори жёстко и коротко.")
    const edited = { ...ARSEN, systemPrompt: `${ARSEN.systemPrompt}\nБез смайликов.` }
    await acpAdapter.run(hubTurn(edited))
    expect(lastCall().user).toContain("Без смайликов.")
    await acpAdapter.run(hubTurn(edited))
    expect(lastCall().user).not.toContain("Личность чата")
  })

  it("a failed turn records nothing, so the next one tells the agent again", async () => {
    await acpAdapter.run(hubTurn(BASE))
    agent.fresh = false
    finishReason = "error"
    await acpAdapter.run(hubTurn(ARSEN))
    expect(lastCall().user).toContain('"Arsen Markaryan"')
    expect(readAcpTurnState("sub-1", sqlite)?.modeId).toBe(DEFAULT_CHAT_MODE_ID)
    finishReason = "stop"
    await acpAdapter.run(hubTurn(ARSEN))
    expect(lastCall().user).toContain('"Arsen Markaryan"')
    expect(readAcpTurnState("sub-1", sqlite)?.modeId).toBe("mode-arsen")
  })

  it("a reply that was not saved does not count as told", async () => {
    agent.fresh = false
    await acpAdapter.run(hubTurn(ARSEN, "Привет", false))
    expect(readAcpTurnState("sub-1", sqlite)).toBeNull()
  })

  it("a resumed session after a restart (loadSession, record kept) is not told again; a new session is", async () => {
    await acpAdapter.run(hubTurn(ARSEN))
    agent.fresh = false
    await acpAdapter.run(hubTurn(ARSEN))
    expect(lastCall().user).not.toContain("Личность чата")
    agent.sessionId = "sess-2"
    await acpAdapter.run(hubTurn(ARSEN))
    expect(lastCall().user).toContain('"Arsen Markaryan"')
  })

  it("document chats are untouched", async () => {
    agent.fresh = false
    const turn = { ...hubTurn(ARSEN), documentPrompt: "DOC PROMPT", hub: null, scope: { hub: false, document: true, cwd: "/tmp" } }
    await acpAdapter.run(turn)
    expect(lastCall().user).toBe("Привет")
    expect(readAcpTurnState("sub-1", sqlite)).toBeNull()
  })
})

describe("library contract", () => {
  it("reads the provider's fresh-session flag, undefined when it is gone", () => {
    expect(acpSessionIsFresh({ model: { isFreshSession: true } } as any)).toBe(true)
    expect(acpSessionIsFresh({ model: { isFreshSession: false } } as any)).toBe(false)
    expect(acpSessionIsFresh({} as any)).toBeUndefined()
    expect(acpSessionIsFresh({ model: { isFreshSession: "yes" } } as any)).toBeUndefined()
  })

  it("@mcpc-tech/acp-ai-provider still sends system messages only on a fresh session", () => {
    const root = resolve(import.meta.dirname, "../../../../../..")
    const source = readFileSync(join(root, "node_modules/@mcpc-tech/acp-ai-provider/index.mjs"), "utf8")
    expect(source).toContain('const messages = !isFreshSession ? options.prompt.filter((m) => m.role === "user").slice(-1) : options.prompt;')
    expect(source).toMatch(/convertAiSdkMessagesToAcp\(options, this\.isFreshSession, jsonSchemaPrompt\);\s*this\.isFreshSession = false;/)
    expect(source).toMatch(/this\.config\.existingSessionId[\s\S]{0,400}loadSession[\s\S]{0,400}this\.isFreshSession = false;/)
  })
})
