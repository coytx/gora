/**
 * The real Claude adapter on the durable run pipeline, against a scripted SDK stream (no CLI, no
 * network): what a turn does when the CLI stays alive for a background job, and how long a question
 * to the owner waits.
 *
 * Regressions (Nov 8, project Helpdesk):
 *  - run 2409800d answered at 03:44 with a background shell running and stayed "running" until the
 *    60-minute watchdog failed it at 04:45 with an empty error; three task updates waited behind it;
 *  - two questions to the owner expired after 60 seconds and the agent decided alone.
 *
 * better-sqlite3 is built for Electron's ABI, so run this file through `npm test`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const sdk = vi.hoisted(() => {
  /** One `query()` call: the options it got and a stream the test feeds; aborting its controller ends the "process". */
  const open = (request: { prompt: unknown; options: Record<string, any> }) => {
    const queued: Array<IteratorResult<any> | Error> = []
    let waiter: { resolve(step: IteratorResult<any>): void; reject(error: Error): void } | null = null
    const deliver = (item: IteratorResult<any> | Error) => {
      if (!waiter) return void queued.push(item)
      const { resolve, reject } = waiter
      waiter = null
      if (item instanceof Error) reject(item)
      else resolve(item)
    }
    const stream = {
      request,
      /** The CLI process is gone (the query was closed or its controller aborted). */
      ended: false,
      push: (...messages: any[]) => { for (const value of messages) deliver({ done: false, value }) },
      end: () => { stream.ended = true; deliver({ done: true, value: undefined }) },
      next: (): Promise<IteratorResult<any>> => {
        const item = queued.shift()
        if (item instanceof Error) return Promise.reject(item)
        if (item) return Promise.resolve(item)
        if (stream.ended) return Promise.resolve({ done: true, value: undefined })
        return new Promise((resolve, reject) => { waiter = { resolve, reject } })
      },
      return: async (): Promise<IteratorResult<any>> => { stream.end(); return { done: true, value: undefined } },
      stopTask: async () => {},
      [Symbol.asyncIterator]: () => stream,
    }
    request.options.abortController?.signal.addEventListener("abort", () => {
      if (stream.ended) return
      stream.ended = true
      deliver(new Error("Claude Code process aborted by user"))
    })
    state.streams.push(stream)
    return stream
  }
  const state = { streams: [] as Array<ReturnType<typeof open>>, open, taskChats: new Set<string>(), reportedRuns: new Set<string>() }
  return state
})

/** The text of the user message a query was started with (the engine always hands the SDK a streamed prompt). */
const promptTexts = new WeakMap<object, Promise<string>>()
async function promptText(stream: { request: { prompt: unknown } }): Promise<string> {
  const prompt = stream.request.prompt
  if (typeof prompt === "string") return prompt
  // The streamed prompt stays pending after its message: read the first one only, once.
  if (!promptTexts.has(stream)) {
    promptTexts.set(stream, (prompt as AsyncIterable<any>)[Symbol.asyncIterator]().next().then((first) => {
      const content = first.value?.message?.content
      return typeof content === "string" ? content : JSON.stringify(content)
    }))
  }
  return promptTexts.get(stream)!
}

vi.mock("../../provider-availability", () => ({
  assertProviderAvailable: async () => {},
  getProviderRuntimeSecrets: async () => ({ customModel: null }),
  ProviderUnavailableError: class ProviderUnavailableError extends Error {},
}))
vi.mock("../../claude/launch", async (original) => ({
  ...await original<typeof import("../../claude/launch")>(),
  getClaudeQuery: async () => sdk.open,
  createClaudeLaunch: (input: { cwd: string; model?: string; configDir: string; abortController?: AbortController }) => ({
    env: {}, model: input.model, binaryPath: "claude", configDir: input.configDir, connectionMethod: "claude-subscription",
    hasExistingApiConfig: false, hasOAuthToken: true,
    options: { cwd: input.cwd, env: {}, permissionMode: "bypassPermissions", includePartialMessages: true, pathToClaudeCodeExecutable: "claude", abortController: input.abortController },
  }),
}))
vi.mock("../../engines/claude/config", async (original) => ({
  ...await original<typeof import("../../engines/claude/config")>(),
  prepareIsolatedConfigDir: async () => "/tmp/gora-test-claude-config",
}))
vi.mock("../../engines/claude/mcp", () => ({ resolveClaudeTurnMcpServers: async () => ({ mcpServers: {}, lifeMcp: null, helperServers: [] }), hubHelperMcpServers: async () => ({}) }))
vi.mock("../../engines/claude/prompt", async (original) => ({
  ...await original<typeof import("../../engines/claude/prompt")>(),
  buildClaudePrompt: async (input: { prompt: string }) => ({ prompt: input.prompt, systemPrompt: "", agents: {}, voiceHubTurn: false }),
}))
vi.mock("../../mcp-stdio-availability", async (original) => ({
  ...await original<typeof import("../../mcp-stdio-availability")>(),
  prepareClaudeMcpOptions: () => ({}),
}))
vi.mock("../../workspace-intelligence/engine-runtime", async (original) => ({
  ...await original<typeof import("../../workspace-intelligence/engine-runtime")>(),
  resolveWorkspaceEngineContext: async () => "",
  publishPersistedWorkspaceTurn: () => true,
}))
vi.mock("../../project-orchestrator/tools", async (original) => ({
  ...await original<typeof import("../../project-orchestrator/tools")>(),
  getProjectToolRole: (chatId: string) => (sdk.taskChats.has(chatId) ? "task" : null),
  taskReportedInRun: (_chatId: string, runId: string) => sdk.reportedRuns.has(runId),
}))

type Db = typeof import("../../db")
type RegistryModule = typeof import("../registry")
type RunsRouterModule = typeof import("../../trpc/routers/runs")
type TrpcModule = typeof import("../../trpc")
type TailModule = typeof import("../../engines/claude/background-tail")
type ApprovalsModule = typeof import("../../engines/claude/approvals")
type WaitModule = typeof import("../ask-user-wait")

const SESSION_A = "11111111-1111-4111-8111-111111111111"
const SESSION_B = "22222222-2222-4222-8222-222222222222"
const HOUR = 60 * 60_000
const cwd = "/tmp/gora-claude-background"

const init = (sessionId: string) => ({ type: "system", subtype: "init", session_id: sessionId, model: "claude-test", tools: [], mcp_servers: [] })
const shellStarted = { type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "toolu_1", description: "Run the crawler", task_type: "local_bash" }
const shellFinished = { type: "system", subtype: "task_notification", task_id: "b1", status: "completed", output_file: "/tmp/b1.output", summary: 'Background command "Run the crawler" completed (exit code 0)' }
const says = (uuid: string, text: string) => ({ type: "assistant", uuid, message: { model: "claude-test", content: [{ type: "text", text }] } })
const result = (sessionId: string, subtype = "success") => ({ type: "result", subtype, session_id: sessionId, usage: { input_tokens: 1, output_tokens: 1 } })

describe.skipIf(!process.versions.electron)("Claude turns with background work and questions (scripted SDK)", () => {
  let profileRoot: string
  let db: Db
  let registryModule: RegistryModule
  let runsRouter: RunsRouterModule
  let trpc: TrpcModule
  let tails: TailModule
  let approvals: ApprovalsModule
  let wait: WaitModule
  let clock = 0
  const chat = { chatId: "chat-main", subChatId: "sub-main" }
  const task = { chatId: "chat-task", subChatId: "sub-task" }

  const registry = () => registryModule.getRunRegistry()
  const rpc = () => runsRouter.runsRouter.createCaller(trpc.createLocalRendererContext({ getWindow: () => null, windowId: 1 }))
  const start = async (where: { chatId: string; subChatId: string }, prompt: string) =>
    (await rpc().start({ provider: "claude-code", clientMessageId: crypto.randomUUID(), input: { ...where, prompt, cwd, mode: "agent" } })).runId
  const transcript = (subChatId: string) =>
    JSON.parse((db.getSqlite().prepare("SELECT messages FROM sub_chats WHERE id = ?").get(subChatId) as { messages: string }).messages) as Array<{ role: string; parts: any[]; metadata?: any }>
  const runRow = (runId: string) => db.getSqlite().prepare("SELECT status, error_text FROM runs WHERE id = ?").get(runId) as { status: string; error_text: string | null }
  const sessionOf = (subChatId: string) => (db.getSqlite().prepare("SELECT session_id FROM sub_chats WHERE id = ?").get(subChatId) as { session_id: string | null }).session_id
  /** Let pending promises and zero-delay timers run (real or fake clock). */
  const settle = async (rounds = 20) => {
    for (let i = 0; i < rounds; i += 1) {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1)
      else await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
  }
  const until = async (predicate: () => boolean, label: string) => {
    for (let i = 0; i < 100; i += 1) {
      if (predicate()) return
      await settle(2)
    }
    throw new Error(`timed out waiting for ${label}`)
  }
  /** The CLI keeps its session file where the adapter looks for a session to resume. */
  const writeSessionFile = async (subChatId: string, sessionId: string) => {
    const { getRuntime } = await import("../../../runtime")
    const dir = join(getRuntime().host.paths.claudeSessions, subChatId, "projects", cwd.replace(/[/.]/g, "-"))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${sessionId}.jsonl`), "")
  }

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-runs-claude-background-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    registryModule = await import("../registry")
    trpc = await import("../../trpc")
    runsRouter = await import("../../trpc/routers/runs")
    tails = await import("../../engines/claude/background-tail")
    approvals = await import("../../engines/claude/approvals")
    wait = await import("../ask-user-wait")
    const now = new Date()
    db.getDatabase().insert(db.projects).values({ id: "project-bg", name: "P", path: cwd, createdAt: now, updatedAt: now }).run()
    for (const { chatId, subChatId } of [chat, task]) {
      db.getDatabase().insert(db.chats).values({ id: chatId, name: chatId, projectId: "project-bg", createdAt: now, updatedAt: now }).run()
      db.getDatabase().insert(db.subChats).values({ id: subChatId, name: subChatId, chatId, messages: "[]", createdAt: now, updatedAt: now }).run()
    }
    sdk.taskChats.add(task.chatId)
  })

  afterAll(() => {
    registryModule.setRunRegistry(null)
    db.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    clock = Date.now()
    // The registry's own watchdog is exercised by hand: its clock is the test's.
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {}, now: () => clock, stallTimeoutMs: HOUR, watchdogIntervalMs: 24 * HOUR }))
    db.getSqlite().prepare("UPDATE sub_chats SET messages = '[]', stream_id = NULL, session_id = NULL").run()
    db.getSqlite().prepare("DELETE FROM runs").run()
    sdk.streams.length = 0
    wait.setAskUserWaitMode("stop-6h")
  })

  afterEach(() => {
    tails.stopClaudeTails()
    vi.useRealTimers()
  })

  it("a chat's turn ends at the result while its background shell runs; the shell's end becomes a follow-up turn", async () => {
    // Turn 1 starts a background shell and answers. The CLI stays alive: the stream never ends.
    const first = await start(chat, "start the crawler")
    await until(() => sdk.streams.length === 1, "the first query")
    sdk.streams[0].push(init(SESSION_A), shellStarted, says("a1", "The crawler is running in the background."), result(SESSION_A))
    await until(() => runRow(first).status === "completed", "the first turn to end at its result")
    expect(registry().isActive(chat.subChatId)).toBe(false)
    expect(sdk.streams[0].ended).toBe(false) // the shell's process is left alone
    expect(transcript(chat.subChatId).map((message) => message.role)).toEqual(["user", "assistant"])
    const answer = transcript(chat.subChatId)[1]
    expect(answer.parts.find((part) => part.type === "text")).toMatchObject({ text: "The crawler is running in the background." })
    expect(answer.parts.find((part) => part.type === "tool-BackgroundTask")).toMatchObject({ state: "call" })
    expect(sessionOf(chat.subChatId)).toBe(SESSION_A)
    expect(tails.hasLiveClaudeTail(chat.subChatId, SESSION_A)).toBe(true)

    // Turn 2 (task updates, the owner): it starts at once and continues on a fork of the session the shell's process still holds.
    await writeSessionFile(chat.subChatId, SESSION_A)
    const second = await start(chat, "3 task updates")
    await until(() => sdk.streams.length === 2, "the second query")
    expect(sdk.streams[1].request.options).toMatchObject({ resume: SESSION_A, forkSession: true })
    sdk.streams[1].push(init(SESSION_B), says("a2", "Noted."), result(SESSION_B))
    sdk.streams[1].end()
    await until(() => runRow(second).status === "completed", "the second turn")
    expect(sdk.streams[0].ended).toBe(false)

    // The shell ends: its process is stopped before the CLI's own turn, and the chat gets a follow-up turn.
    await writeSessionFile(chat.subChatId, SESSION_B)
    sdk.streams[0].push(shellFinished, init(SESSION_A))
    await until(() => sdk.streams.length === 3, "the follow-up query")
    expect(sdk.streams[0].ended).toBe(true)
    expect(await promptText(sdk.streams[2])).toMatch(/Background task "Run the crawler" \(b1\) finished/)
    expect(await promptText(sdk.streams[2])).toContain("/tmp/b1.output")
    expect(sdk.streams[2].request.options.resume).toBe(SESSION_B)
    expect(sdk.streams[2].request.options.forkSession).toBeUndefined()
    sdk.streams[2].push(init(SESSION_B), says("a3", "The crawler finished: 120 documents."), result(SESSION_B))
    sdk.streams[2].end()
    await until(() => transcript(chat.subChatId).length === 6, "the follow-up answer")
    const followUp = transcript(chat.subChatId)
    expect(followUp.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"])
    expect(followUp[4].parts[0].text).toMatch(/not a message from the owner/i)
    expect(followUp[5].parts.find((part) => part.type === "tool-BackgroundTask")).toMatchObject({ toolCallId: "bgtask-b1", state: "result", output: { status: "completed" } })
    expect(followUp[5].parts.find((part) => part.type === "text")).toMatchObject({ text: "The crawler finished: 120 documents." })
    expect((db.getSqlite().prepare("SELECT count(*) AS n FROM runs WHERE status = 'completed'").get() as { n: number }).n).toBe(3)
  })

  it("work the server's restart cut in the background goes on by one new turn of the chat, once", async () => {
    const { resumeCutBackgroundWork } = await import("../../engines/claude/adapter")
    const { kv } = await import("../../db/kv")
    const { createLogger } = await import("../../log")
    const log = createLogger("test")
    const noted = () => kv.listPrefix("background_open:").length
    const first = await start(chat, "start the workflow")
    await until(() => sdk.streams.length === 1, "the first query")
    sdk.streams[0].push(init(SESSION_A), shellStarted, says("a1", "Working in the background."), result(SESSION_A))
    await until(() => runRow(first).status === "completed", "the first turn")
    expect(noted()).toBe(1)
    expect(tails.chatsWithLiveBackground()).toEqual([chat.subChatId])

    // The server goes down in the pause: no run is active, the work dies with the process, its note stays
    tails.stopClaudeTails()
    await settle()
    expect(sdk.streams[0].ended).toBe(true)
    expect(noted()).toBe(1)

    // The next start tells the chat, with the options of the ended turn
    await writeSessionFile(chat.subChatId, SESSION_A)
    expect(resumeCutBackgroundWork(log)).toBe(1)
    await until(() => sdk.streams.length === 2, "the follow-up query")
    expect(await promptText(sdk.streams[1])).toMatch(/server was restarted[\s\S]*"Run the crawler" \(b1\)/)
    expect(sdk.streams[1].request.options.resume).toBe(SESSION_A)
    sdk.streams[1].push(init(SESSION_A), says("a2", "Picked it up."), result(SESSION_A))
    sdk.streams[1].end()
    await until(() => transcript(chat.subChatId).length === 4, "the follow-up answer")
    expect(noted()).toBe(0)
    expect(resumeCutBackgroundWork(log)).toBe(0)
  })

  it("nothing is left to resume when the background work reported, or when the owner wrote first after the restart", async () => {
    const { resumeCutBackgroundWork } = await import("../../engines/claude/adapter")
    const { createLogger } = await import("../../log")
    const log = createLogger("test")
    const first = await start(chat, "run it")
    await until(() => sdk.streams.length === 1, "the first query")
    sdk.streams[0].push(init(SESSION_A), shellStarted, says("a1", "Running."), result(SESSION_A))
    await until(() => runRow(first).status === "completed", "the first turn")
    await writeSessionFile(chat.subChatId, SESSION_A)
    sdk.streams[0].push(shellFinished, init(SESSION_A))
    await until(() => sdk.streams.length === 2, "the ordinary follow-up")
    sdk.streams[1].push(init(SESSION_A), { ...shellStarted, task_id: "b2", tool_use_id: "toolu_2" }, says("a2", "Done, started another."), result(SESSION_A))
    await until(() => transcript(chat.subChatId).length === 4, "its answer")
    tails.stopClaudeTails()
    await settle()
    // The owner's own message reaches the chat before the start-up pass: that turn hears of the cut work from the CLI
    const third = await start(chat, "how is it going")
    await until(() => sdk.streams.length === 3, "the owner's query")
    sdk.streams[2].push(init(SESSION_A), says("a3", "Continuing."), result(SESSION_A))
    sdk.streams[2].end()
    await until(() => runRow(third).status === "completed", "the owner's turn")
    expect(resumeCutBackgroundWork(log)).toBe(0)
  })

  it("a project task's turn stays open while its background job runs, is not failed as stalled, and then reports through a follow-up turn", async () => {
    const first = await start(task, "crawl the registry")
    await until(() => sdk.streams.length === 1, "the task's query")
    sdk.streams[0].push(init(SESSION_A), shellStarted, says("a1", "Crawling in the background."), result(SESSION_A))
    await settle()
    // The task is still working: its run is open and silent, and the watchdog leaves it alone for hours.
    expect(runRow(first).status).toBe("running")
    expect(registry().isWaitingInSilence(task.subChatId)).toBe(true)
    clock += 5 * HOUR
    expect(registry().sweepStalled()).toBe(0)
    expect(runRow(first).status).toBe("running")

    sdk.streams[0].push(shellFinished, init(SESSION_A))
    await until(() => runRow(first).status === "completed", "the task's turn to end when its job reported")
    expect(sdk.streams[0].ended).toBe(true)
    expect(transcript(task.subChatId)[1].parts.find((part) => part.type === "tool-BackgroundTask")).toMatchObject({ state: "result", output: { status: "completed" } })
    await until(() => sdk.streams.length === 2, "the task's follow-up query")
    expect(await promptText(sdk.streams[1])).toMatch(/Background task "Run the crawler" \(b1\) finished/)
    sdk.streams[1].push(init(SESSION_A), says("a2", "Crawl complete."), result(SESSION_A))
    sdk.streams[1].end()
    await until(() => transcript(task.subChatId).length === 4, "the task's follow-up answer")
  })

  it("a project task's run is not held for ever by a job that never ends: after the wait the process is stopped and the run ends", async () => {
    process.env.GORA_TASK_TAIL_WAIT_MS = "60"
    try {
      const runId = await start(task, "run the dev server")
      await until(() => sdk.streams.length === 1, "the task's query")
      sdk.streams[0].push(init(SESSION_A), shellStarted, says("a1", "The dev server is up."), result(SESSION_A))
      await settle()
      expect(runRow(runId).status).toBe("running")
      await until(() => runRow(runId).status === "completed", "the wait for the job to run out")
      expect(sdk.streams[0].ended).toBe(true)
      expect(transcript(task.subChatId)[1].parts.find((part) => part.type === "tool-BackgroundTask")).toMatchObject({ state: "result", output: { status: "stopped" } })
      // The stopped job is no news for a follow-up turn.
      await settle(50)
      expect(sdk.streams.length).toBe(1)
    } finally {
      delete process.env.GORA_TASK_TAIL_WAIT_MS
    }
  })

  it("a project task that has already reported in this run is not held for its background job at all", async () => {
    const runId = await start(task, "finish and report")
    sdk.reportedRuns.add(runId)
    await until(() => sdk.streams.length === 1, "the task's query")
    sdk.streams[0].push(init(SESSION_A), shellStarted, says("a1", "Reported; a tail -f is still running."), result(SESSION_A))
    await until(() => runRow(runId).status === "completed", "the run to end at once")
    expect(sdk.streams[0].ended).toBe(true)
    await settle(50)
    expect(sdk.streams.length).toBe(1)
  })

  it("a question waits six hours without the watchdog killing the run, then the turn ends with the question still open", async () => {
    vi.useFakeTimers({ now: clock })
    // This time the registry runs its real watchdog on the (fake) wall clock.
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {} }))
    const questions = [{ question: "Merge T11 into main?", header: "Merge", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false }]
    const runId = await start(chat, "finish T11")
    await until(() => sdk.streams.length === 1, "the query")
    const stream = sdk.streams[0]
    stream.push(init(SESSION_A), { type: "assistant", uuid: "a1", message: { model: "claude-test", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: { questions } }] } })
    await settle()
    // The CLI asks for permission to use the tool and waits for the owner.
    const permission = stream.request.options.canUseTool("AskUserQuestion", { questions }, { toolUseID: "toolu_q" }) as Promise<{ behavior: string; message?: string; interrupt?: boolean }>
    await vi.advanceTimersByTimeAsync(6 * HOUR - 60_000)
    expect(runRow(runId).status).toBe("running")

    await vi.advanceTimersByTimeAsync(60_000)
    const denied = await permission
    expect(denied).toMatchObject({ behavior: "deny", interrupt: true })
    expect(denied.message).toBe(wait.ASK_USER_STOP_MESSAGE)
    // The CLI ends the turn on an interrupting refusal.
    stream.push(result(SESSION_A, "error_during_execution"))
    stream.end()
    await until(() => runRow(runId).status !== "running", "the turn to end")
    expect(runRow(runId)).toEqual({ status: "completed", error_text: null })
    const question = transcript(chat.subChatId)[1].parts.find((part) => part.type === "tool-AskUserQuestion")
    expect(question).toMatchObject({ state: "result", result: "Timed out", input: { questions } })
    // Too late for the tool round trip: the renderer sends the owner's answer as a new message.
    expect(approvals.respondToolApproval({ toolUseId: "toolu_q", approved: true })).toBe(false)
  })

  it("a CLI that ignores the interrupting refusal is ended, and the turn still ends cleanly", async () => {
    vi.useFakeTimers({ now: clock })
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {} }))
    const questions = [{ question: "Drop the table?", header: "Drop", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false }]
    const runId = await start(chat, "clean up")
    await until(() => sdk.streams.length === 1, "the query")
    const stream = sdk.streams[0]
    stream.push(init(SESSION_A), { type: "assistant", uuid: "a1", message: { model: "claude-test", content: [{ type: "tool_use", id: "toolu_q2", name: "AskUserQuestion", input: { questions } }] } })
    await settle()
    const permission = stream.request.options.canUseTool("AskUserQuestion", { questions }, { toolUseID: "toolu_q2" })
    await vi.advanceTimersByTimeAsync(6 * HOUR)
    await permission
    expect(stream.ended).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(stream.ended).toBe(true)
    await until(() => runRow(runId).status !== "running", "the turn to end")
    expect(runRow(runId)).toEqual({ status: "completed", error_text: null })
  })
})
