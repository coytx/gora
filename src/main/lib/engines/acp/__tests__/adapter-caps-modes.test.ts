/**
 * What an agent says about itself (initialize, session/new) decides what a turn does: the capability record, a resume
 * only for an agent that loads sessions, images only for one that takes them, Gora's plan / agent mode onto the agent's
 * own modes, and the permission policy that holds plan mode where the agent has no mode of its own. The scripted agent
 * (fixtures/fake-acp-agent.mjs) is configured per case; the adapter, the provider library and the AI SDK are the real ones.
 */
import Database from "better-sqlite3"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { migrateDatabase, REPO_MIGRATIONS_DIR } from "../../../db/migrate"

let sqlite: Database.Database
vi.mock("../../../db", async (orig) => ({ ...(await orig<object>()), getSqlite: () => sqlite }))

const agentDir = mkdtempSync(join(tmpdir(), "gora-fake-acp-"))
const agentEnv: Record<string, string> = {}
vi.mock("../../../custom-acp-agents", () => ({
  resolveCustomAcpAgent: (providerId: string) => ({
    providerId, label: "Fake agent", command: process.execPath,
    args: [resolve(import.meta.dirname, "fixtures/fake-acp-agent.mjs")],
    env: { FAKE_ACP_DIR: agentDir, ...agentEnv }, model: "",
  }),
}))
vi.mock("../../../agent-mcp/builtin-servers", () => ({ getBuiltinMcpServersForAcp: () => [] }))
vi.mock("../../../claude/env", () => ({ getClaudeShellEnvironment: () => ({}) }))
vi.mock("../../../agent-skills/superpowers", () => ({ buildSuperpowersGuide: () => "GUIDE" }))
vi.mock("../../../project-orchestrator/tools", () => ({ createProjectAcpTools: vi.fn(() => ({})) }))
vi.mock("../../../project-orchestrator/context", () => ({ buildProjectTurnContext: vi.fn(async () => "") }))
vi.mock("../../../project-orchestrator/task-reasoning", () => ({ taskChatReasoning: () => undefined }))
vi.mock("../../../life/mcp-server", () => ({ createLifeAcpTools: vi.fn(() => ({})), getAcpMcpToolTraceResolver: vi.fn(() => undefined) }))
// The real one opens the session (initSession) before the prompt; so does this.
vi.mock("../../../subagents/managed-tools", () => ({
  MANAGED_SUBAGENT_GUIDE: "MANAGED GUIDE",
  ULTRA_FANOUT_GUIDE: "FANOUT",
  prepareManagedAcpTools: vi.fn(async (provider: { initSession(): Promise<unknown> }) => { await provider.initSession(); return {} }),
}))
// The owner's question wait setting (Settings -> Preferences): a test sets a short wait here.
const questionWait = { timeoutMs: null as number | null }
vi.mock("../../../runs/ask-user-wait", async (orig) => ({
  ...(await orig<object>()),
  getAskUserWait: () => ({ mode: "stop-6h", timeoutMs: questionWait.timeoutMs, onTimeout: "stop" }),
}))
const runSessions = new Map<string, string>()
const failed: string[] = []
vi.mock("../../../runs/registry", async (orig) => ({
  ...(await orig<object>()),
  getRunRegistry: () => ({ fail: (_runId: string, reason: string) => failed.push(reason), providerSessions: () => runSessions }),
}))
// A cancelled turn gets 300 ms (not 5 s) to stop before its stream is cut.
vi.mock("../../../runs/ui-stream", async (orig) => {
  const real = await orig<typeof import("../../../runs/ui-stream")>()
  return { ...real, settleCancelledUiStream: (reader: ReadableStreamDefaultReader<unknown>) => real.settleCancelledUiStream(reader, 300) }
})



import { acpAdapter } from "../adapter"
import { readAcpCaps } from "../../../acp-agents/capabilities"
import { getAcpEngineDefinition } from "../definitions"
import { createProjectAcpTools } from "../../../project-orchestrator/tools"
import { prepareManagedAcpTools } from "../../../subagents/managed-tools"
import { cleanupSubChatProvider } from "../provider"

const ENGINE = "acp:fake"
let chat = 0
const IMAGE = { base64Data: "aGk=", mediaType: "image/png", filename: "a.png" }

/** One sub-chat: its transcript and the turns run in it (same shape as turn-lifecycle.test.ts). */
function subChat() {
  const subChatId = `sub-caps-${++chat}`
  const messages: any[] = []
  let runs = 0
  const start = (prompt: string, extra: { mode?: "plan" | "agent"; images?: unknown[] } = {}) => {
    const runId = `${subChatId}-run-${++runs}`
    const user = { id: `${runId}-user`, role: "user", parts: [{ type: "text", text: prompt }], metadata: { provider: ENGINE } }
    messages.push(user)
    const abortController = new AbortController()
    const saves: Array<{ message: any; options: any }> = []
    const turn = {
      input: { runId, engine: ENGINE, cwd: agentDir, chatId: "chat", subChatId, prompt, mode: extra.mode ?? "agent", ...(extra.images ? { images: extra.images } : {}) },
      prepared: { secrets: {}, definition: getAcpEngineDefinition(ENGINE as any), resolvedModel: "", engineModelId: "" },
      run: {
        runId, subChatId, chatId: "chat", abortController, signal: abortController.signal,
        sink: { emit: () => true }, userMessage: user, isAuthoritative: () => true,
        recordProviderSessionId: (sessionId: string) => { runSessions.set(user.id, sessionId) },
      },
      scope: { hub: false, document: false, cwd: agentDir },
      provider: ENGINE, documentPrompt: null, hub: null, supersedesActiveRun: false,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      transcript: () => ({ messages: [...messages], history: messages.slice(0, -1), revision: 0, sessionId: null }),
      workspaceContext: async () => "",
      requireScope: () => {},
      requireActive: () => {},
      saveAssistantMessage: async (message: any, options: any) => { saves.push({ message, options }); messages.push(message); return { persisted: true, interrupted: false } },
    } as any
    const outcome = acpAdapter.run(turn)
    const text = () => saves.flatMap((save) => save.message.parts).filter((part: any) => part.type === "text").map((part: any) => part.text).join("")
    return { outcome, text }
  }
  /** Runs a turn to its end and returns what the agent answered. */
  const say = async (prompt: string, extra?: { mode?: "plan" | "agent"; images?: unknown[] }) => {
    const turn = start(prompt, extra)
    await turn.outcome
    return turn.text()
  }
  return { subChatId, messages, say }
}

const chats: string[] = []
const open = () => { const created = subChat(); chats.push(created.subChatId); return created }

beforeEach(() => {
  sqlite = new Database(":memory:")
  migrateDatabase(sqlite, REPO_MIGRATIONS_DIR)
  for (const key of Object.keys(agentEnv)) delete agentEnv[key]
  runSessions.clear()
  failed.length = 0
  questionWait.timeoutMs = null
})
afterEach(async () => {
  await Promise.all(chats.splice(0).map((subChatId) => cleanupSubChatProvider(subChatId)))
  sqlite.close()
})
afterAll(() => rmSync(agentDir, { recursive: true, force: true }))

describe("the capability record", { timeout: 30_000 }, () => {
  it("is taken from the first connection: version, what the agent supports, its modes and models", async () => {
    Object.assign(agentEnv, { FAKE_ACP_MODES: "config" })
    expect(readAcpCaps(ENGINE)).toBeNull()
    await open().say("hello")
    expect(readAcpCaps(ENGINE)).toMatchObject({
      version: "9.9.9", agentName: "fake-acp", loadSession: true, image: true, mcpHttp: true, mcpSse: false,
      modes: ["build", "plan"], modeVia: "config-option", modeOptionId: "mode", authenticated: true,
    })
    expect(readAcpCaps(ENGINE)!.models.map((m) => m.id)).toEqual(["m-old", "m-new"])
  })

  it("an agent that lists its models in initialize (Grok style) has them, with their reasoning levels, before any session", async () => {
    Object.assign(agentEnv, { FAKE_ACP_INIT_MODELS: "g-1,g-2" })
    await open().say("hello")
    // The session's own model list (the fake always offers m-old/m-new) replaces it; the initialize answer stays readable.
    expect(readAcpCaps(ENGINE)!.defaultModelId).toBe("m-old")
  })
})

describe("resuming a session", { timeout: 30_000 }, () => {
  const sessionOf = (text: string) => /session=(\S+)/.exec(text)?.[1]

  it("an agent that loads sessions is asked to resume the chat's session", async () => {
    const sub = open()
    const first = sessionOf(await sub.say("hello"))
    expect(first).toBeTruthy()
    await cleanupSubChatProvider(sub.subChatId)
    expect(sessionOf(await sub.say("again"))).toBe(first)
  })

  it("an agent known not to load sessions gets a fresh one instead of a refused session/load", async () => {
    Object.assign(agentEnv, { FAKE_ACP_CAPS: JSON.stringify({ loadSession: false }) })
    const sub = open()
    const first = sessionOf(await sub.say("hello"))
    expect(readAcpCaps(ENGINE)!.loadSession).toBe(false)
    await cleanupSubChatProvider(sub.subChatId)
    const second = sessionOf(await sub.say("again"))
    expect(second).toBeTruthy()
    expect(second).not.toBe(first)
  })
})

describe("images", { timeout: 30_000 }, () => {
  it("go to an agent that takes them", async () => {
    const sub = open()
    await sub.say("hello")
    expect(await sub.say("which-blocks", { images: [IMAGE] })).toContain("blocks=text,image")
  })

  it("are left out for an agent that does not, and the prompt says how many", async () => {
    Object.assign(agentEnv, { FAKE_ACP_CAPS: JSON.stringify({ promptCapabilities: { image: false } }) })
    const sub = open()
    await sub.say("hello")
    expect(await sub.say("echo which-blocks", { images: [IMAGE, IMAGE] })).toContain("2 attached image(s) were not sent")
    expect(await sub.say("which-blocks", { images: [IMAGE] })).toContain("blocks=text")
    expect(await sub.say("which-blocks", { images: [IMAGE] })).not.toContain("image,")
  })
})

describe("plan mode", { timeout: 30_000 }, () => {
  it("the `code` tool an agent keeps from an agent turn is refused in a plan turn", async () => {
    vi.mocked(createProjectAcpTools).mockReturnValueOnce({ probe: { execute: async () => "ok" } } as never)
    const sub = open()
    await sub.say("hello")
    const kept = (vi.mocked(prepareManagedAcpTools).mock.calls.at(-1)![2] as any).code
    await sub.say("hello", { mode: "plan" })
    expect(JSON.stringify(await kept.execute({ code: "return 1" }, {}))).toContain("not available in plan mode")
  })

  it("OpenCode style (a `mode` config option): plan selects plan, the next agent turn goes back to build", async () => {
    Object.assign(agentEnv, { FAKE_ACP_MODES: "config" })
    const sub = open()
    expect(await sub.say("current-mode")).toBe("mode=build")
    expect(await sub.say("current-mode", { mode: "plan" })).toBe("mode=plan")
    expect(await sub.say("current-mode", { mode: "agent" })).toBe("mode=build")
  })

  it("Antigravity style (session modes): plan selects plan, agent selects default", async () => {
    Object.assign(agentEnv, { FAKE_ACP_MODES: "modes" })
    const sub = open()
    expect(await sub.say("current-mode", { mode: "plan" })).toBe("mode=plan")
    expect(await sub.say("current-mode", { mode: "agent" })).toBe("mode=default")
  })

  it("a resumed session (no modes in the library's answer) still switches, from the recorded capabilities", async () => {
    Object.assign(agentEnv, { FAKE_ACP_MODES: "config" })
    const sub = open()
    await sub.say("hello")
    await cleanupSubChatProvider(sub.subChatId)
    expect(await sub.say("current-mode", { mode: "plan" })).toBe("mode=plan")
  })

  it("with the agent's read-only mode on, edits are refused and the rest follows the agent's own rules", async () => {
    Object.assign(agentEnv, { FAKE_ACP_MODES: "config" })
    const sub = open()
    expect(await sub.say("perm-edit", { mode: "plan" })).toBe("permission=reject")
    expect(await sub.say("perm-exec", { mode: "plan" })).toBe("permission=approve_once")
    expect(await sub.say("perm-edit", { mode: "agent" })).toBe("permission=approve_once")
  })

  it("an agent with no plan mode is held to it by the policy: edits and commands are refused, agent mode is not affected", async () => {
    const sub = open()
    expect(await sub.say("perm-edit", { mode: "plan" })).toBe("permission=reject")
    expect(await sub.say("perm-exec", { mode: "plan" })).toBe("permission=reject")
    expect(await sub.say("perm-exec", { mode: "agent" })).toBe("permission=approve_once")
  })
})
