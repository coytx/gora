/**
 * A chat turn on an ACP engine against a real agent process: the scripted
 * agent in fixtures/fake-acp-agent.mjs speaks the frames traced from Kimi Code
 * CLI 2.5.2, the provider library and the AI SDK are the real ones. Covers the
 * owner's questions (no option is ever picked for them), cancel through
 * `session/cancel` with the partial answer kept, the session lock on a
 * restart, the session a turn resumes, a failed tool's text and the message
 * metadata events.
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
vi.mock("../../../provider-availability", async (orig) => ({ ...(await orig<object>()), getProviderRuntimeSecrets: async () => ({}) }))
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
import { getAcpEngineDefinition } from "../definitions"
import { cleanupSubChatProvider, getOrCreateSubChatProvider, subChatProviderSessionId } from "../provider"
import { respondToolApproval } from "../../claude/approvals"
import { isEnvelopeChunk } from "../../../runs/registry"

const ENGINE = "acp:fake"
const tick = (ms = 10) => new Promise<void>((done) => setTimeout(done, ms))
const until = async <T>(read: () => T | undefined | null | false, label: string, ms = 8_000): Promise<T> => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const value = read()
    if (value) return value
    await tick()
  }
  throw new Error(`timed out waiting for ${label}`)
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

let chat = 0
/** One sub-chat: its transcript and the turns run in it. */
function subChat() {
  const subChatId = `sub-${++chat}`
  const messages: any[] = []
  let runs = 0
  const start = (prompt: string) => {
    const runId = `${subChatId}-run-${++runs}`
    const user = { id: `${runId}-user`, role: "user", parts: [{ type: "text", text: prompt }], metadata: { provider: ENGINE } }
    messages.push(user)
    const abortController = new AbortController()
    const emitted: any[] = []
    const saves: Array<{ message: any; options: any }> = []
    const recorded: string[] = []
    const turn = {
      input: { runId, engine: ENGINE, cwd: agentDir, chatId: "chat", subChatId, prompt, mode: "agent" },
      prepared: { secrets: {}, definition: getAcpEngineDefinition(ENGINE as any), resolvedModel: "", engineModelId: "" },
      run: {
        runId, subChatId, chatId: "chat", abortController, signal: abortController.signal,
        sink: { emit: (chunk: any) => { emitted.push(chunk); return true } }, userMessage: user, isAuthoritative: () => true,
        recordProviderSessionId: (sessionId: string) => { recorded.push(sessionId); runSessions.set(user.id, sessionId) },
      },
      scope: { hub: false, document: false, cwd: agentDir },
      provider: ENGINE,
      documentPrompt: null,
      hub: null,
      supersedesActiveRun: false,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      transcript: () => ({ messages: [...messages], history: messages.slice(0, -1), revision: 0, sessionId: null }),
      workspaceContext: async () => "",
      requireScope: () => {},
      requireActive: () => {},
      saveAssistantMessage: async (message: any, options: any) => {
        saves.push({ message, options })
        messages.push(message)
        return { persisted: true, interrupted: false }
      },
    } as any
    const outcome = acpAdapter.run(turn)
    const text = () => saves.flatMap((save) => save.message.parts).filter((part: any) => part.type === "text").map((part: any) => part.text).join("")
    return { outcome, emitted, saves, recorded, abort: () => abortController.abort(), text }
  }
  return { subChatId, messages, start }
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

describe("a question of the agent to the owner", { timeout: 30_000 }, () => {
  it("waits for the owner's answer and returns the option they chose, with the question as the agent asked it", async () => {
    const turn = open().start("ask")
    const question = await until(() => turn.emitted.find((chunk) => chunk.type === "ask-user-question"), "the question")
    // The permission request carries the first question only; header and descriptions come from the tool call.
    expect(question.questions).toEqual([{
      question: "Which color?", header: "Color", multiSelect: false,
      options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cold" }],
    }])
    // Nothing is answered for the owner while they think.
    await tick(300)
    expect(turn.emitted.some((chunk) => chunk.type === "tool-output-available")).toBe(false)

    expect(respondToolApproval({ toolUseId: question.toolUseId, approved: true, updatedInput: { answers: { "Which color?": "Blue" } } })).toBe(true)
    expect(await turn.outcome).toMatchObject({ status: "completed" })
    expect(turn.text()).toBe("answer=q0_opt_1")
    expect(turn.emitted.find((chunk) => chunk.type === "ask-user-question-result")).toMatchObject({
      toolUseId: question.toolUseId, result: { answers: { "Which color?": "Blue" } },
    })
    // The question is the tool call the transcript shows.
    expect(turn.saves[0]!.message.parts.find((part: any) => part.toolCallId === question.toolUseId)).toBeTruthy()
  })

  it("an answer in the owner's own words selects nothing: the agent is told the question was not answered", async () => {
    const turn = open().start("ask")
    const question = await until(() => turn.emitted.find((chunk) => chunk.type === "ask-user-question"), "the question")
    respondToolApproval({ toolUseId: question.toolUseId, approved: true, updatedInput: { answers: { "Which color?": "Other: purple" } } })
    await turn.outcome
    expect(turn.text()).toBe("answer=cancelled")
  })

  it("Skip takes the agent's own way to decline", async () => {
    const turn = open().start("ask")
    const question = await until(() => turn.emitted.find((chunk) => chunk.type === "ask-user-question"), "the question")
    respondToolApproval({ toolUseId: question.toolUseId, approved: false, message: "User skipped questions - proceed with defaults" })
    await turn.outcome
    expect(turn.text()).toBe("answer=q0_skip")
  })

  it("plan approval is the owner's decision too", async () => {
    const turn = open().start("plan")
    const question = await until(() => turn.emitted.find((chunk) => chunk.type === "ask-user-question"), "the plan approval")
    expect(question.questions[0]).toMatchObject({ question: "1. Create hello.txt", options: [{ label: "Approve" }, { label: "Revise" }, { label: "Reject and Exit" }] })
    respondToolApproval({ toolUseId: question.toolUseId, approved: true, updatedInput: { answers: { "1. Create hello.txt": "Revise" } } })
    await turn.outcome
    expect(turn.text()).toBe("answer=plan_revise")
  })

  it("waits as long as the owner's question wait setting says, and the answer still arrives after more than the old 60 s limit would allow", async () => {
    questionWait.timeoutMs = null // no limit: nothing expires by itself
    const turn = open().start("ask")
    const question = await until(() => turn.emitted.find((chunk) => chunk.type === "ask-user-question"), "the question")
    await tick(400)
    expect(turn.emitted.some((chunk) => chunk.type === "ask-user-question-timeout")).toBe(false)
    respondToolApproval({ toolUseId: question.toolUseId, approved: true, updatedInput: { answers: { "Which color?": "Red" } } })
    await turn.outcome
    expect(turn.text()).toBe("answer=q0_opt_0")
  })

  it("out of the set time the question is shown as expired and no option is picked for the owner", async () => {
    questionWait.timeoutMs = 150
    const turn = open().start("ask")
    const question = await until(() => turn.emitted.find((chunk) => chunk.type === "ask-user-question"), "the question")
    await until(() => turn.emitted.find((chunk) => chunk.type === "ask-user-question-timeout"), "the timeout")
    await turn.outcome
    expect(turn.emitted.find((chunk) => chunk.type === "ask-user-question-timeout")).toMatchObject({ toolUseId: question.toolUseId })
    expect(turn.text()).not.toMatch(/^answer=q0_opt/)
  })

  it("a cancelled turn answers the open question as cancelled", async () => {
    const turn = open().start("ask")
    await until(() => turn.emitted.find((chunk) => chunk.type === "ask-user-question"), "the question")
    turn.abort()
    expect(await turn.outcome).toMatchObject({ status: "cancelled" })
    expect(turn.text()).toBe("answer=cancelled")
  })
})

describe("tool calls", { timeout: 30_000 }, () => {
  it("an ordinary tool permission is approved, and a failed command shows its own output instead of {}", async () => {
    const turn = open().start("bash-fail")
    expect(await turn.outcome).toMatchObject({ status: "completed" })
    expect(turn.emitted.some((chunk) => chunk.type === "ask-user-question")).toBe(false)
    expect(turn.text()).toBe("permission=approve_once")
    const output = "ls: cannot access '/nonexistent': No such file or directory\nCommand failed with exit code: 2."
    expect(turn.emitted.find((chunk) => chunk.type === "tool-output-error")).toMatchObject({ errorText: output })
    expect(turn.saves[0]!.message.parts.find((part: any) => part.state === "output-error")).toMatchObject({ errorText: output })
  })
})

describe("message metadata", { timeout: 30_000 }, () => {
  it("labels the message when it starts and completes it at the finish, with no event per part", async () => {
    const turn = open().start("bash-fail")
    const outcome = await turn.outcome
    expect(turn.emitted.filter((chunk) => chunk.type === "message-metadata")).toEqual([])
    const sessionId = turn.recorded[0]
    expect(sessionId).toMatch(/^fake-/)
    // The model is the one the agent reports for the session (the chat names none).
    expect(turn.emitted.find((chunk) => chunk.type === "start").messageMetadata).toEqual({ model: "m-old", provider: ENGINE, sessionId })
    expect(outcome.finishChunk).toMatchObject({ type: "finish", messageMetadata: { provider: ENGINE, sessionId, resultSubtype: "success", durationMs: expect.any(Number) } })
    expect(turn.saves[0]!.message.metadata).toMatchObject({ provider: ENGINE, sessionId, resultSubtype: "success" })
  })
})

describe("cancelling a turn", { timeout: 30_000 }, () => {
  it("stops the turn in the agent, keeps the partial answer, and the same agent takes the next message", async () => {
    const chatA = open()
    const first = chatA.start("slow")
    await until(() => first.emitted.some((chunk) => chunk.type === "tool-input-available"), "the running tool")
    const cancelledAt = Date.now()
    first.abort()
    expect(await first.outcome).toMatchObject({ status: "cancelled" })
    // session/cancel, not the registry's 10 s force-close and not a kill.
    expect(Date.now() - cancelledAt).toBeLessThan(2_000)
    expect(first.saves).toHaveLength(1)
    expect(first.saves[0]!.options).toMatchObject({ successful: false, aborted: true })
    const pid = Number(/pid=(\d+)/.exec(first.text())![1])
    // The tool it was running is part of the answer.
    expect(first.saves[0]!.message.parts.some((part: any) => part.type === "tool-Bash")).toBe(true)
    expect(alive(pid)).toBe(true)
    expect(failed).toEqual([])
    // The interrupted tool's result reaches the run's stream too (live viewers, replay), not only the saved message.
    const interrupted = first.emitted.find((chunk) => chunk.type === "tool-output-error")
    expect(interrupted).toMatchObject({ type: "tool-output-error" })
    expect(String(interrupted.errorText)).toMatch(/interrupted/i)
    expect(first.emitted.filter((chunk) => chunk.type === "start")).toHaveLength(1)

    const second = chatA.start("hello")
    expect(await second.outcome).toMatchObject({ status: "completed" })
    expect(second.text()).toBe(`ok pid=${pid} session=${first.recorded[0]}`)
  })

  it("an agent that ignores the cancel is stopped for good: the partial answer is kept and the next turn gets the session", async () => {
    agentEnv.FAKE_ACP_EXIT_DELAY_MS = "500"
    const chatA = open()
    const first = chatA.start("stuck")
    await until(() => first.emitted.some((chunk) => chunk.type === "tool-input-available"), "the running tool")
    first.abort()
    expect(await first.outcome).toMatchObject({ status: "cancelled" })
    expect(first.saves).toHaveLength(1)
    expect(first.saves[0]!.options).toMatchObject({ aborted: true })
    const pid = Number(/pid=(\d+)/.exec(first.text())![1])
    // The run ends only when the agent process is gone: its session lock went with it.
    expect(alive(pid)).toBe(false)

    const second = chatA.start("hello")
    expect(await second.outcome).toMatchObject({ status: "completed" })
    expect(second.text()).toMatch(new RegExp(`^ok pid=(?!${pid}\\b)\\d+ session=${first.recorded[0]}$`))
    expect(second.emitted.some((chunk) => chunk.type === "error")).toBe(false)
  })

  it("a session still held by an exiting process is tried once more instead of failing the message", async () => {
    const chatA = open()
    chatA.messages.push(
      { id: "u0", role: "user", parts: [{ type: "text", text: "earlier" }], metadata: { provider: ENGINE } },
      { id: "a0", role: "assistant", parts: [{ type: "text", text: "earlier answer" }], metadata: { provider: ENGINE, sessionId: "fake-held" } },
    )
    agentEnv.FAKE_ACP_LOCKED_UNTIL = String(Date.now() + 600)
    const turn = chatA.start("hello")
    expect(await turn.outcome).toMatchObject({ status: "completed" })
    expect(turn.text()).toMatch(/^ok pid=\d+ session=fake-held$/)
    expect(turn.emitted.some((chunk) => chunk.type === "error")).toBe(false)
  })
})

describe("the agent process of a sub-chat", { timeout: 30_000 }, () => {
  it("is gone when its cleanup resolves, and its successor is not started before that", async () => {
    agentEnv.FAKE_ACP_EXIT_DELAY_MS = "400"
    const subChatId = "sub-provider"
    chats.push(subChatId)
    const context = { engine: ENGINE as any, cwd: agentDir, model: "", secrets: {} as any, sessionName: subChatId }
    const first: any = await getOrCreateSubChatProvider(subChatId, context, undefined)
    await first.initSession()
    const session = first.getSessionId() as string
    const pid = first.model.agentProcess.pid as number

    const dropped = cleanupSubChatProvider(subChatId)
    expect(dropped).toBeInstanceOf(Promise)
    // Asked for at once: it waits for the exit instead of meeting the session lock.
    const second: any = await getOrCreateSubChatProvider(subChatId, context, session)
    expect(alive(pid)).toBe(false)
    await second.initSession()
    expect(second.getSessionId()).toBe(session)
    await dropped
  })
})

describe("the session a turn continues", { timeout: 30_000 }, () => {
  it("keeps the agent's session across turns, and starts a new one after another engine answered", async () => {
    const chatA = open()
    const first = chatA.start("one")
    await first.outcome
    const [, pid, session] = /^ok pid=(\d+) session=(\S+)$/.exec(first.text())!
    // Known to the run before any answer exists.
    expect(first.recorded).toEqual([session])

    const second = chatA.start("two")
    await second.outcome
    expect(second.text()).toBe(`ok pid=${pid} session=${session}`)

    // The chat moves to another engine and back: the old session knows nothing of that turn.
    chatA.messages.push(
      { id: "u-claude", role: "user", parts: [{ type: "text", text: "to claude" }], metadata: { provider: "claude-code" } },
      { id: "a-claude", role: "assistant", parts: [{ type: "text", text: "claude did work" }], metadata: { provider: "claude-code", sessionId: "claude-session" } },
    )
    expect(subChatProviderSessionId(chatA.subChatId)).toBe(session)
    const third = chatA.start("three")
    await third.outcome
    const [, , fresh] = /^ok pid=(\d+) session=(\S+)$/.exec(third.text())!
    expect(fresh).not.toBe(session)
    expect(alive(Number(pid))).toBe(false)
  })

  it("resumes the session of an interrupted turn that left no answer (recorded on its run)", async () => {
    const chatA = open()
    const first = chatA.start("stuck")
    const session = await until(() => first.recorded[0], "the session")
    first.abort()
    await first.outcome
    // Nothing of the first turn in the transcript but its user message.
    chatA.messages.splice(1)
    const second = chatA.start("hello")
    await second.outcome
    expect(second.text()).toMatch(new RegExp(`session=${session}$`))
  })
})

describe("an agent that accepts the prompt and never answers", { timeout: 30_000 }, () => {
  it("emits only the stream envelope: nothing the first-output watchdog may take for the model's output", async () => {
    const turn = open().start("hang")
    await until(() => turn.recorded[0], "the session")
    // Long enough for the stream to open and the prompt to be sent.
    await tick(1_500)
    expect(turn.emitted.length).toBeGreaterThan(0)
    expect(turn.emitted.filter((chunk) => !isEnvelopeChunk(chunk))).toEqual([])
    turn.abort()
    expect(await turn.outcome).toMatchObject({ status: "cancelled" })
  })
})

describe("a subagent child", { timeout: 30_000 }, () => {
  /** A child whose agent is inside a long tool call and sends nothing more. */
  const stuckChild = async () => {
    const abortController = new AbortController()
    const emitted: any[] = []
    const outcome = acpAdapter.runChild!({
      input: { runId: `child-${++chat}`, provider: ENGINE, prompt: "stuck", cwd: agentDir, mode: "agent" },
      signal: abortController.signal, emit: (chunk: any) => { emitted.push(chunk) },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, reportModel: () => {},
    } as any)
    const pid = Number(await until(() => /pid=(\d+)/.exec(emitted.map((chunk) => chunk.delta ?? "").join(""))?.[1], "the child's agent"))
    return { outcome, pid, abort: () => abortController.abort() }
  }

  it("a stop ends it and its agent without waiting for the agent's next chunk", async () => {
    const child = await stuckChild()
    child.abort()
    await child.outcome
    await until(() => !alive(child.pid), "the agent to be gone")
  })

  it("a dead agent process fails it instead of leaving it running", async () => {
    const child = await stuckChild()
    process.kill(child.pid, "SIGKILL")
    await expect(child.outcome).rejects.toThrow(/engine process exited/)
  })
})
