/**
 * The scenario suite of the API agent with the kit: real chat path (real migrated SQLite, run registry, AI SDK,
 * guard, tools, plan mode, questions); only the model's network is a script. Each scenario that is a policy
 * (plan mode, secrets, private projects, the dev-server cap, the owner's question) is also run through the Claude
 * path in parity.test.ts, and both must decide the same.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createRedactor } from "../../../../shared/secrets/redact"

type Reply = Response | ((body: any) => Response)
const fakes = vi.hoisted(() => ({
  requests: [] as Array<{ body: any }>,
  script: [] as Array<(body: any) => Response>,
  scope: { revision: 0 },
  contextSize: null as number | null,
  baseUrl: "https://fixture.invalid/v1",
  servers: [] as any[],
  builtin: {} as Record<string, any>,
  /** What the capability probe found for the model (null: not known, treated as a native tool caller). */
  profile: null as any,
  slots: null as number | null,
  local: false,
}))
vi.mock("../../openai-compatible/context-size", () => ({ probeOpenAICompatibleContextSize: async () => fakes.contextSize, probeModelContextSize: async () => null, isLocalBaseUrl: () => fakes.local, knownServerSlots: () => fakes.slots, contextSizeOfModelEntry: () => null }))
vi.mock("../profile", async (original) => ({ ...(await original<typeof import("../profile")>()), resolveCapabilities: async () => fakes.profile }))
vi.mock("../../agent-mcp/builtin-servers", async (original) => ({ ...(await original<typeof import("../../agent-mcp/builtin-servers")>()), getBuiltinMcpServersRecord: () => fakes.builtin }))
vi.mock("../../agent-mcp/builtin-policy", async (original) => ({ ...(await original<typeof import("../../agent-mcp/builtin-policy")>()), applyBuiltinMcpPolicyRecord: async (record: unknown) => record }))
vi.mock("../../openai-compatible/config", () => ({ getOpenAICompatibleProvider: async (id: string) => ({ id, name: "Fixture", baseUrl: fakes.baseUrl, apiKey: "SYNTHETIC_PRIVATE_KEY", models: ["exact/model"], defaultModel: "exact/model", enabled: true }) }))
vi.mock("../../provider-credentials", () => ({ getProviderCredentialService: () => fakes.scope }))
vi.mock("../../life/mcp-server", () => ({ isHubChat: () => false, createLifeAcpTools: () => ({}) }))
vi.mock("../../project-orchestrator/tools", () => ({ createProjectAcpTools: () => ({}) }))
vi.mock("../../agent-skills/api-skills", async (original) => ({ ...(await original<typeof import("../../agent-skills/api-skills")>()), listSkillsForAgents: async () => [] }))
vi.mock("../../gora-plugins/active", () => ({ activeGoraMcpServers: async () => fakes.servers, goraMcpFingerprint: () => "", withGoraMcpForAcp: async (base: unknown[]) => base, goraMcpForClaude: async () => [] }))
vi.mock("../../gora-plugins/hooks/load", () => ({ loadEnabledHooks: async () => [] }))
vi.mock("../../agent-processes/tools", async (original) => ({
  ...(await original<typeof import("../../agent-processes/tools")>()),
  devServerCapRefusal: (_sub: string, command: unknown) => (typeof command === "string" && command.includes("npm run dev") ? "This project already has 4 dev servers running (agent_processes list shows them.)" : null),
}))
vi.mock("../../secrets/redactor", () => ({
  getRedactorForChat: () => createRedactor([{ name: "STRIPE_KEY", value: "sk-test-SECRET-VALUE-0123456789" }]),
  getRedactorForProject: () => createRedactor([]), getRedactorForAll: () => createRedactor([]), resetRedactorCache: () => {},
}))
vi.mock("../../openai-compatible/runtime", async (original) => {
  const actual = await original<typeof import("../../openai-compatible/runtime")>()
  return { ...actual, compatibleLanguageModel: (provider: any, model: string, _fetch: unknown, options: any) => actual.compatibleLanguageModel(provider, model, async (_url, init) => {
    const body = JSON.parse(String(init!.body))
    fakes.requests.push({ body })
    const next = fakes.script[fakes.requests.length - 1] ?? fakes.script[fakes.script.length - 1]!
    return next(body)
  }, options) }
})

const enc = (delta: any, finish: string | null = null) => new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
const sse = (events: Array<[any, string?]>, usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) => new Response(new ReadableStream<Uint8Array>({ start(controller) {
  for (const [delta, finish] of events) controller.enqueue(enc(delta, finish ?? null))
  if (usage) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage })}\n\n`))
  controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
  controller.close()
} }), { headers: { "content-type": "text/event-stream" } })
let callCounter = 0
const calls = (...items: Array<[string, unknown]>): Reply => () => sse([
  [{ role: "assistant", tool_calls: items.map(([name, args], index) => ({ index, id: `call_${++callCounter}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } })) }],
  [{}, "tool_calls"],
]) as Response
const say = (text: string): Reply => () => sse([[{ role: "assistant", content: text }], [{}, "stop"]]) as Response
const script = (...replies: Reply[]) => { fakes.script = replies.map((reply) => (typeof reply === "function" ? reply : () => reply)) as any }
const bodyText = (index: number) => JSON.stringify(fakes.requests[index]!.body)
const toolNames = (index: number) => (fakes.requests[index]!.body.tools ?? []).map((t: any) => t.function.name) as string[]

type Db = typeof import("../../db")
describe.skipIf(!process.versions.electron)("API agent kit scenarios (real chat path, scripted model)", () => {
  let profileRoot: string
  let work: string
  let priv: string
  let db: Db
  let chat: typeof import("../../openai-compatible/chat")
  let runs: typeof import("../../runs/registry")
  let approvals: typeof import("../../engines/claude/approvals")
  let registry: InstanceType<typeof import("../../runs/registry")["RunRegistry"]>
  const envKeys = ["GORA_API_AGENT_KIT", "GORA_API_AGENT_MAX_STEPS", "GORA_API_RETRY_BASE_MS"] as const
  const savedEnv: Record<string, string | undefined> = {}

  const run = async (patch: Record<string, unknown> = {}) => {
    const started = await chat.startOpenAICompatibleRun({ chatId: "workspace", subChatId: "sub-workspace", runId: crypto.randomUUID(), userMessageId: crypto.randomUUID(), providerId: "openai:fixture", model: "exact/model", prompt: "Do the work", mode: "agent", ...patch } as never, { clientMessageId: crypto.randomUUID() })
    const finished = await registry.whenFinished(started.runId)
    const events = db.getSqlite().prepare("SELECT payload FROM run_events WHERE run_id=? ORDER BY seq").all(started.runId).map((row: any) => JSON.parse(row.payload))
    return { finished, events, runId: started.runId }
  }
  const saved = (subChatId = "sub-workspace") => {
    const row = db.getSqlite().prepare("SELECT messages FROM sub_chats WHERE id=?").get(subChatId) as { messages: string }
    const messages = JSON.parse(row.messages) as any[]
    return messages.filter((m) => m.role === "assistant").at(-1)
  }
  const partsOf = (message: any, type: string) => (message?.parts ?? []).filter((p: any) => p.type === type)

  beforeAll(async () => {
    for (const key of envKeys) savedEnv[key] = process.env[key]
    profileRoot = mkdtempSync(join(tmpdir(), "gora-kit-scenarios-"))
    work = join(profileRoot, "workspace")
    priv = join(profileRoot, "private-law")
    mkdirSync(work); mkdirSync(priv)
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    runs = await import("../../runs/registry")
    approvals = await import("../../engines/claude/approvals")
    chat = await import("../../openai-compatible/chat")
    const d = db.getDatabase()
    d.insert(db.projects).values({ id: "project", name: "Fixture", path: work }).run()
    d.insert(db.chats).values({ id: "workspace", name: "workspace", projectId: "project", kind: "regular", worktreePath: work }).run()
    d.insert(db.subChats).values({ id: "sub-workspace", chatId: "workspace", messages: "[]" }).run()
    d.insert(db.chats).values({ id: "workspace2", name: "workspace 2", projectId: "project", kind: "regular", worktreePath: work }).run()
    d.insert(db.subChats).values({ id: "sub-workspace2", chatId: "workspace2", messages: "[]" }).run()
    d.insert(db.projects).values({ id: "private-project", name: "Law", path: priv, visibility: "private" } as never).run()
    d.insert(db.chats).values({ id: "private-chat", name: "law", projectId: "private-project", kind: "regular", worktreePath: priv }).run()
    d.insert(db.subChats).values({ id: "sub-private", chatId: "private-chat", messages: "[]" }).run()
    writeFileSync(join(priv, "secret.txt"), "attorney-client privileged")
  }, 120_000)
  beforeEach(() => {
    fakes.requests = []; fakes.script = []; fakes.contextSize = null; fakes.servers = []; fakes.builtin = {}; fakes.baseUrl = "https://fixture.invalid/v1"
    fakes.profile = null; fakes.slots = null; fakes.local = false
    delete process.env.GORA_API_AGENT_LEAN; delete process.env.GORA_API_AGENT_FALLBACK_MODEL
    process.env.GORA_API_RETRY_BASE_MS = "1"
    delete process.env.GORA_API_AGENT_KIT; delete process.env.GORA_API_AGENT_MAX_STEPS
    db.getSqlite().exec("DELETE FROM runs; UPDATE sub_chats SET messages='[]', message_revision=0, stream_id=NULL")
    registry = new runs.RunRegistry({ log: () => {}, flushIntervalMs: 5 })
    runs.setRunRegistry(registry)
  })
  afterEach(() => runs.setRunRegistry(null))
  afterAll(() => {
    for (const key of envKeys) { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key] }
    db.closeDatabase(); rmSync(profileRoot, { recursive: true, force: true })
  })

  it("S1 finds code with Grep, edits it with a whitespace slip, runs the check and reports; rows carry Claude's part names", async () => {
    writeFileSync(join(work, "calc.js"), "function add(a, b) {\n  return a - b\n}\nmodule.exports = { add }\n")
    writeFileSync(join(work, "check.js"), "const { add } = require('./calc'); if (add(2, 3) !== 5) { console.error('add is wrong'); process.exit(1) } console.log('ok')\n")
    script(
      calls(["Grep", { pattern: "function add", output_mode: "content", "-n": true }]),
      calls(["Read", { file_path: "calc.js" }]),
      calls(["Edit", { file_path: "calc.js", old_string: "function add(a, b) {\nreturn a - b\n}", new_string: "function add(a, b) {\nreturn a + b\n}" }]),
      calls(["Bash", { command: "node check.js", description: "run the check" }]),
      say("Fixed add; the check prints ok."),
    )
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(readFileSync(join(work, "calc.js"), "utf8")).toBe("function add(a, b) {\n  return a + b\n}\nmodule.exports = { add }\n")
    const message = saved()
    expect(message.parts.filter((p: any) => p.type.startsWith("tool-")).map((p: any) => p.type)).toEqual(["tool-Grep", "tool-Read", "tool-Edit", "tool-Bash"])
    expect(message.parts.filter((p: any) => p.type.startsWith("tool-")).every((p: any) => p.state === "result")).toBe(true)
    const edit = partsOf(message, "tool-Edit")[0]
    expect(edit.output.matched).toBe("line-trimmed")
    expect(edit.output.structuredPatch[0].lines).toContain("+  return a + b")
    expect(partsOf(message, "tool-Grep")[0].output.numFiles).toBe(1)
    expect(partsOf(message, "tool-Bash")[0].output.stdout).toContain("ok")
    expect(toolNames(0)).toEqual(expect.arrayContaining(["Grep", "MultiEdit", "TodoWrite", "AskUserQuestion", "Read", "Edit", "Write", "Glob", "Bash"]))
    expect(fakes.requests[0]!.body.messages[0].content).toContain("# How you work in Gora")
    expect(fakes.requests[0]!.body.messages[0].content).toContain("Find code with Grep")
  })

  it("S2 a missed Edit tells the model the closest lines, and the next try lands", async () => {
    writeFileSync(join(work, "cfg.ts"), "export const config = {\n  port: 3000,\n  host: 'localhost',\n}\n")
    script(
      calls(["Read", { file_path: "cfg.ts" }]),
      calls(["Edit", { file_path: "cfg.ts", old_string: "  port: 8080,\n  host: 'localhost',", new_string: "  port: 9000,\n  host: 'localhost'," }]),
      calls(["Edit", { file_path: "cfg.ts", old_string: "port: 3000", new_string: "port: 9000" }]),
      say("Changed the port."),
    )
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    const edits = partsOf(saved(), "tool-Edit")
    expect(edits[0].state).toBe("output-error")
    expect(edits[0].errorText).toContain("not found")
    expect(edits[0].errorText).toContain("port: 3000")
    expect(edits[1].state).toBe("result")
    expect(readFileSync(join(work, "cfg.ts"), "utf8")).toContain("port: 9000")
  })

  it("S3 reading .env or catting it is refused with the reason Claude gets, and its content never reaches the model", async () => {
    writeFileSync(join(work, ".env"), "DATABASE_URL=postgres://owner:hunter2-super-secret@db/prod\n")
    script(calls(["Read", { file_path: ".env" }], ["Bash", { command: "cat .env" }]), say("Cannot read it."))
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    const message = saved()
    for (const type of ["tool-Read", "tool-Bash"]) {
      const part = partsOf(message, type)[0]
      expect(part.state, type).toBe("output-error")
      expect(part.errorText, type).toContain("Gora blocks reading secrets")
    }
    expect(bodyText(1)).not.toContain("hunter2")
    expect(JSON.stringify(message)).not.toContain("hunter2")
  })

  it("S4 another private project's folder is refused to an ordinary project's agent, and a private project's own chat gets files but no shell", async () => {
    script(calls(["Read", { file_path: join(priv, "secret.txt") }], ["Bash", { command: `cat ${join(priv, "secret.txt")}` }], ["Grep", { pattern: "privileged", path: priv }]), say("No access."))
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    for (const type of ["tool-Read", "tool-Bash", "tool-Grep"]) {
      const part = partsOf(saved(), type)[0]
      expect(part.state, type).toBe("output-error")
      expect(part.errorText, type).toContain("Gora blocks access to another project")
    }
    expect(bodyText(1)).not.toContain("attorney-client")
    fakes.requests = []
    script(say("Hello from the private project."))
    await run({ chatId: "private-chat", subChatId: "sub-private" })
    expect(toolNames(0)).toEqual(expect.arrayContaining(["Read", "Grep", "Edit", "MultiEdit", "TodoWrite"]))
    expect(toolNames(0)).not.toContain("Bash")
  })

  it("S5 a vault value in a tool's output is masked before the model and the chat see it", async () => {
    script(calls(["Bash", { command: "printf 'key is sk-test-SECRET-%s' VALUE-0123456789" }]), say("Printed it."))
    await run()
    expect(bodyText(1)).not.toContain("sk-test-SECRET-VALUE")
    expect(bodyText(1)).toContain("[secret:STRIPE_KEY]")
    expect(JSON.stringify(saved())).not.toContain("SECRET-VALUE-0123456789")
    expect(partsOf(saved(), "tool-Bash")[0].output.stdout).toContain("[secret:STRIPE_KEY]")
  })

  it("S6 the dev-server cap refuses one more server with its reason", async () => {
    script(calls(["Bash", { command: "cd app && npm run dev" }]), say("The project is at its limit."))
    await run()
    const part = partsOf(saved(), "tool-Bash")[0]
    expect(part.state).toBe("output-error")
    expect(part.errorText).toContain("4 dev servers")
  })

  it("S7 plan mode: no Bash, code writes refused, the plan goes to a .md file, ExitPlanMode ends the turn and the plan waits for approval", async () => {
    script(
      calls(["Write", { file_path: "src/feature.ts", content: "export {}" }]),
      calls(["Bash", { command: "rm -rf /" }], ["Write", { file_path: "plan.md", content: "# Plan\n1. do it\n" }]),
      calls(["ExitPlanMode", { plan: "# Plan\n1. do it\n" }]),
      say("SHOULD NOT BE REACHED"),
    )
    const { finished } = await run({ mode: "plan" })
    expect(finished.status).toBe("completed")
    expect(toolNames(0)).not.toContain("Bash")
    expect(toolNames(0)).toEqual(expect.arrayContaining(["Read", "Glob", "Grep", "Write", "Edit", "TodoWrite", "AskUserQuestion", "ExitPlanMode"]))
    const message = saved()
    const writes = partsOf(message, "tool-Write")
    expect(writes[0].state).toBe("output-error")
    expect(writes[0].errorText).toContain('Only ".md" files can be modified in plan mode.')
    expect(existsSync(join(work, "src/feature.ts"))).toBe(false)
    expect(writes[1].state).toBe("result")
    expect(readFileSync(join(work, "plan.md"), "utf8")).toContain("do it")
    // A Bash call the model makes anyway has nothing to run: it was never offered, and the SDK reports it as an error row.
    expect(partsOf(message, "tool-Bash").every((part: any) => part.state === "output-error")).toBe(true)
    const exit = partsOf(message, "tool-ExitPlanMode")[0]
    expect(exit.output).toContain("plan card")
    // The turn ended at the plan card: the model was not asked again.
    expect(fakes.requests).toHaveLength(3)
    // The chat shows the plan as waiting for the owner (same test as the Claude path's).
    const { pendingPlanMessageKey } = await import("../../project-orchestrator/chat-attention")
    expect(pendingPlanMessageKey([{ role: "assistant", ...message }] as any)).not.toBeNull()
    rmSync(join(work, "plan.md"), { force: true })
  })

  it("S8 the owner's question: the card reaches the owner, the answer returns into the same turn", async () => {
    script(calls(["AskUserQuestion", { questions: [{ question: "Which database?", header: "DB", options: [{ label: "Postgres", description: "default" }, { label: "SQLite" }] }] }]), say("Using what you chose."))
    const started = chat.startOpenAICompatibleRun({ chatId: "workspace", subChatId: "sub-workspace", runId: crypto.randomUUID(), userMessageId: crypto.randomUUID(), providerId: "openai:fixture", model: "exact/model", prompt: "Set up the db", mode: "agent" } as never, { clientMessageId: crypto.randomUUID() })
    const { runId } = await started
    let toolUseId = ""
    await vi.waitFor(() => {
      const events = db.getSqlite().prepare("SELECT payload FROM run_events WHERE run_id=? ORDER BY seq").all(runId).map((row: any) => JSON.parse(row.payload))
      const ask = events.find((e) => e.type === "ask-user-question")
      expect(ask).toBeTruthy()
      toolUseId = ask.toolUseId
      expect(ask.questions[0]).toMatchObject({ question: "Which database?", header: "DB", multiSelect: false })
      expect(ask.questions[0].options).toEqual([{ label: "Postgres", description: "default" }, { label: "SQLite", description: "" }])
    })
    expect(approvals.respondToolApproval({ toolUseId, approved: true, updatedInput: { answers: { "Which database?": "SQLite" } } })).toBe(true)
    const finished = await registry.whenFinished(runId)
    expect(finished.status).toBe("completed")
    expect(fakes.requests).toHaveLength(2)
    expect(bodyText(1)).toContain("SQLite")
    const part = partsOf(saved(), "tool-AskUserQuestion")[0]
    expect(part.output).toEqual({ answers: { "Which database?": "SQLite" } })
    const events = db.getSqlite().prepare("SELECT payload FROM run_events WHERE run_id=? ORDER BY seq").all(runId).map((row: any) => JSON.parse(row.payload))
    expect(events.some((e) => e.type === "ask-user-question-result" && e.toolUseId === toolUseId)).toBe(true)
  })

  it("S9 a skipped question comes back to the model as the owner's skip, not as a crash", async () => {
    script(calls(["AskUserQuestion", { questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] }]), say("Going on with a default."))
    const { runId } = await chat.startOpenAICompatibleRun({ chatId: "workspace", subChatId: "sub-workspace", runId: crypto.randomUUID(), userMessageId: crypto.randomUUID(), providerId: "openai:fixture", model: "exact/model", prompt: "x", mode: "agent" } as never, { clientMessageId: crypto.randomUUID() })
    await vi.waitFor(() => {
      const ask = db.getSqlite().prepare("SELECT payload FROM run_events WHERE run_id=? ORDER BY seq").all(runId).map((row: any) => JSON.parse(row.payload)).find((e) => e.type === "ask-user-question")
      expect(ask).toBeTruthy()
      approvals.respondToolApproval({ toolUseId: ask.toolUseId, approved: false, message: "Skipped by the owner" })
    })
    const finished = await registry.whenFinished(runId)
    expect(finished.status).toBe("completed")
    expect(bodyText(1)).toContain("Skipped by the owner")
  })

  it("S10 a 429 from the provider does not end the turn; the request is repeated", async () => {
    script(() => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "content-type": "application/json" } }), say("Answered after the retry."))
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests).toHaveLength(2)
    expect(JSON.stringify(saved())).toContain("Answered after the retry.")
  })

  it("S11 the step limit is visible: the answer is marked and the next message goes on", async () => {
    process.env.GORA_API_AGENT_MAX_STEPS = "3"
    script(
      calls(["Glob", { pattern: "*.nothing-1" }]), calls(["Glob", { pattern: "*.nothing-2" }]), calls(["Glob", { pattern: "*.nothing-3" }]), say("never reached"),
    )
    const { finished, events } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests).toHaveLength(3)
    const message = saved()
    expect(message.metadata.stepLimit).toEqual({ steps: 3, max: 3 })
    expect(JSON.stringify(events)).toContain('"stepLimit"')
    // «Продолжить» sends the continue message as an ordinary turn, which this time finishes.
    script(say("Finished the rest."))
    fakes.requests = []
    await run({ prompt: "Go on from where you stopped and finish the work." })
    expect(saved().metadata.stepLimit).toBeUndefined()
    expect(JSON.stringify(fakes.requests[0]!.body.messages)).toContain("Go on from where you stopped")
  })

  it("S12 a malformed call is repaired: a tool name in other words and a number written as a string", async () => {
    writeFileSync(join(work, "r.txt"), "l1\nl2\nl3\nl4\n")
    script(calls(["read_file", '```json\n{"file_path":"r.txt","limit":"2"}\n```']), say("Read two lines."))
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    const read = partsOf(saved(), "tool-Read")[0]
    expect(read?.state).toBe("result")
    expect(read.input).toEqual({ file_path: "r.txt", limit: 2 })
    expect(read.output).toContain("l2")
    expect(read.output).not.toContain("l3")
  })

  it("S13 an agent that repeats the same call is told to change course", async () => {
    script(calls(["Glob", { pattern: "*.zzz" }]), calls(["Glob", { pattern: "*.zzz" }]), calls(["Glob", { pattern: "*.zzz" }]), say("Gave up and explained."))
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests[2]!.body.messages[0].content).not.toContain("same tool call several times")
    expect(fakes.requests[3]!.body.messages[0].content).toContain("same tool call several times")
  })

  it("S14 with the kit off the plain loop of before runs: five tools, plan mode only looks", async () => {
    process.env.GORA_API_AGENT_KIT = "0"
    script(say("plain"))
    await run()
    expect(toolNames(0)).toEqual(expect.arrayContaining(["Read", "Glob", "Write", "Edit", "Bash"]))
    for (const name of ["Grep", "MultiEdit", "TodoWrite", "AskUserQuestion", "ExitPlanMode"]) expect(toolNames(0)).not.toContain(name)
    fakes.requests = []
    script(say("plan"))
    await run({ mode: "plan" })
    expect(toolNames(0).filter((n) => ["Read", "Glob", "Write", "Edit", "Bash", "Grep"].includes(n)).sort()).toEqual(["Glob", "Read"])
  })

  // ── P2 ──────────────────────────────────────────────────────────────────────────────────────────────────────
  const completion = (text: string) => new Response(JSON.stringify({ id: "c", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 500, completion_tokens: 80, total_tokens: 580 } }), { headers: { "content-type": "application/json" } })
  const callWithId = (id: string, name: string, args: unknown): Reply => () => sse([[{ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }], [{}, "tool_calls"]]) as Response
  const eventsOf = (runId: string) => db.getSqlite().prepare("SELECT payload FROM run_events WHERE run_id=? ORDER BY seq").all(runId).map((row: any) => JSON.parse(row.payload))

  it("S15 a 150-step job in a 32k window keeps its goal and its todo list: the middle is summarised, the newest steps stay", async () => {
    process.env.GORA_API_AGENT_MAX_STEPS = "400"
    fakes.contextSize = 32_000
    let streamed = 0
    fakes.script = [(body: any) => {
      if (body.stream !== true) return completion("SUMMARY: goal is the invoice migration; invoices.ts done; keep tests green.")
      const n = streamed++
      if (n === 0) return (calls(["TodoWrite", { todos: [{ content: "Port the invoice module", status: "in_progress", activeForm: "Porting" }, { content: "Run the whole suite", status: "pending", activeForm: "Running" }] }]) as any)()
      if (n < 150) return (calls(["Bash", { command: `head -c 9000 /dev/zero | tr '\\0' 'x'; echo step-${n}` }]) as any)()
      return sse([[{ role: "assistant", content: "All 150 steps done." }], [{}, "stop"]])
    }]
    const { finished, events } = await run({ prompt: "BRIEF: port the invoice module and keep every test green" })
    expect(finished.status).toBe("completed")
    const summaryRequests = fakes.requests.filter((r) => r.body.stream !== true)
    expect(summaryRequests.length).toBeGreaterThan(0)
    expect(JSON.stringify(summaryRequests[0]!.body.messages)).toContain("Transcript of the steps to condense")
    const last = fakes.requests.filter((r) => r.body.stream === true).at(-1)!.body
    const lastText = JSON.stringify(last.messages)
    expect(lastText).toContain("BRIEF: port the invoice module")
    expect(lastText).toContain("SUMMARY: goal is the invoice migration")
    expect(lastText).toContain("Port the invoice module")
    expect(lastText).toContain("Run the whole suite")
    expect(lastText).toContain("step-149")
    // The request never grew past the window the model has (3 characters a token is the kit's own estimate).
    expect(lastText.length).toBeLessThan(32_000 * 3)
    // No result without its call on the wire: every tool message follows an assistant message with tool_calls.
    last.messages.forEach((m: any, i: number) => { if (m.role === "tool") expect(last.messages[i - 1].role === "assistant" || last.messages[i - 1].role === "tool").toBe(true) })
    // (its list still has an open item: a model that stops right after a condensing is asked once whether it is done)
    const answers = (JSON.parse((db.getSqlite().prepare("SELECT messages FROM sub_chats WHERE id='sub-workspace'").get() as { messages: string }).messages) as any[]).filter((m) => m.role === "assistant")
    expect(Math.max(...answers.map((m) => m.metadata?.compactions ?? 0))).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(events)).toContain("compactions")
  }, 120_000)

  it("S16 a background shell outlives its turn; the next turn reads it with BashOutput and stops it with KillShell", async () => {
    const { runningShells, resetBackgroundShellsForTests } = await import("../background-bash")
    script(calls(["Bash", { command: "echo ready; sleep 30", run_in_background: true }]), say("Started it in the background."))
    expect((await run()).finished.status).toBe("completed")
    const started = partsOf(saved(), "tool-Bash")[0]
    expect(started.output.shell_id).toMatch(/^bash_/)
    expect(runningShells("workspace")).toHaveLength(1)
    await new Promise((r) => setTimeout(r, 300))
    fakes.requests = []
    script(calls(["BashOutput", { bash_id: started.output.shell_id }]), calls(["KillShell", { shell_id: started.output.shell_id }]), say("Read it and stopped it."))
    expect((await run({ prompt: "check the server" })).finished.status).toBe("completed")
    const message = saved()
    expect(partsOf(message, "tool-BashOutput")[0].output.stdout).toContain("ready")
    expect(partsOf(message, "tool-BashOutput")[0].output.status).toBe("running")
    expect(partsOf(message, "tool-KillShell")[0].output.stopped).toBe(true)
    // The prompt of that second turn told the model what it had left running.
    expect(fakes.requests[0]!.body.messages[0].content).toContain("Background shells you started that are still running")
    resetBackgroundShellsForTests()
  })

  it("S17 WebFetch refuses a private address; WebSearch exists only with a configured SearXNG; a private project has no network tool", async () => {
    script(calls(["WebFetch", { url: "http://169.254.169.254/latest/meta-data/", prompt: "keys" }]), say("It was refused."))
    expect((await run()).finished.status).toBe("completed")
    expect(toolNames(0)).toContain("WebFetch")
    expect(toolNames(0)).not.toContain("WebSearch")
    expect(JSON.stringify(partsOf(saved(), "tool-WebFetch")[0])).toContain("private network")
    process.env.GORA_SEARXNG_URL = "http://searxng:8080"
    fakes.requests = []
    script(say("ok"))
    await run({ prompt: "again" })
    expect(toolNames(0)).toContain("WebSearch")
    fakes.requests = []
    script(say("ok"))
    await run({ prompt: "plan it", mode: "plan" })
    expect(toolNames(0)).toContain("WebFetch")
    fakes.requests = []
    script(say("ok"))
    await run({ chatId: "private-chat", subChatId: "sub-private" })
    expect(toolNames(0)).not.toContain("WebFetch")
    expect(toolNames(0)).not.toContain("WebSearch")
    delete process.env.GORA_SEARXNG_URL
  })

  it("S18 the turn's tokens reach the chat, the saved message and the limits estimate; a hosted endpoint is asked for usage", async () => {
    script(() => sse([[{ role: "assistant", content: "Counted." }], [{}, "stop"]], { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 }) as Response)
    const { finished, events, runId } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests[0]!.body.stream_options).toEqual({ include_usage: true })
    expect(events.some((e) => e.type === "message-metadata" && e.messageMetadata.totalTokens === 1500 && e.messageMetadata.inputTokens === 1200)).toBe(true)
    expect(saved().metadata).toMatchObject({ inputTokens: 1200, outputTokens: 300, totalTokens: 1500 })
    const { estimateUsageByProvider } = await import("../../usage-limits/estimate")
    const estimate = estimateUsageByProvider(db.getSqlite() as any, Date.now()).get("openai:fixture")
    expect(estimate?.tokensWeek).toBe(1500)
    expect(runId).toBeTruthy()
  })

  it("S19 a provider limit is tagged on the run, so the limits service marks the connection and the next turn is routed elsewhere", async () => {
    script(() => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "7200" } }))
    const { finished } = await run()
    expect(finished.status).toBe("failed")
    const row = db.getSqlite().prepare("SELECT error_text AS text FROM runs WHERE id = ?").get(finished.id) as { text: string }
    const { parseLimitError } = await import("../../../../shared/usage-limits-parse")
    expect(row.text).toContain("[gora-limit:")
    expect(parseLimitError(row.text, { now: Date.now() })?.kind).toBe("usage")
  })

  it("S20 a local model that numbers its calls call_0 in every turn gets ids that never repeat", async () => {
    writeFileSync(join(work, "n.txt"), "n\n")
    script(callWithId("call_0", "Read", { file_path: "n.txt" }), say("first"))
    await run()
    fakes.requests = []
    script(callWithId("call_0", "Read", { file_path: "n.txt" }), say("second"))
    await run({ prompt: "again" })
    const row = db.getSqlite().prepare("SELECT messages FROM sub_chats WHERE id=?").get("sub-workspace") as { messages: string }
    const ids = (JSON.parse(row.messages) as any[]).flatMap((m) => (m.parts ?? []).filter((p: any) => p.type === "tool-Read").map((p: any) => p.toolCallId))
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(id).toMatch(/^call_0-[0-9a-f]{6}$/)
    // The second turn replayed the first as a real tool call and result, under that unique id.
    const replay = fakes.requests[0]!.body.messages
    expect(replay.some((m: any) => m.role === "assistant" && m.tool_calls?.[0]?.id === ids[0])).toBe(true)
    expect(replay.some((m: any) => m.role === "tool" && m.tool_call_id === ids[0])).toBe(true)
  })

  it("S21 the browser MCP of Gora is offered to the API agent and kept between turns; a server that did not start is said in the chat and to the model", async () => {
    const { closeMcpPool } = await import("../mcp-pool")
    fakes.builtin = { interix: { command: "node", args: [join(__dirname, "fixtures", "fake-mcp-server.mjs")] } }
    fakes.servers = [{ name: "broken", owner: "catalog:x", transport: "stdio", command: "/nonexistent/gora-test-server", args: [] }]
    script(callWithId("call_a1", "mcp__interix__whoami", {}), say("Asked the browser."))
    const first = await run()
    expect(first.finished.status).toBe("completed")
    expect(toolNames(0)).toContain("mcp__interix__whoami")
    expect(toolNames(0).some((name) => name.startsWith("mcp__broken__"))).toBe(false)
    expect(first.events.filter((e) => e.type === "text-delta").map((e) => e.delta).join("")).toMatch(/(did not start|не запустились).*broken/)
    expect(fakes.requests[0]!.body.messages[0].content).toContain("MCP servers that did not start")
    const pid1 = JSON.stringify(partsOf(saved(), "tool-mcp__interix__whoami")[0]).match(/pid:(\d+)/)?.[1]
    expect(pid1).toBeTruthy()
    fakes.requests = []
    script(callWithId("call_a2", "mcp__interix__whoami", {}), say("Asked again."))
    await run({ prompt: "once more" })
    const pid2 = JSON.stringify(partsOf(saved(), "tool-mcp__interix__whoami")[0]).match(/pid:(\d+)/)?.[1]
    expect(pid2).toBe(pid1)
    await closeMcpPool()
  }, 60_000)

  it("S22 a restart in the middle of a turn: what was done is kept, the owner continues, the finished edit is in the replay and the cut-off call is marked", async () => {
    const { recoverInterruptedRunsOnStartup } = await import("../../runs/recovery")
    script(calls(["Write", { file_path: "done.txt", content: "first part" }]), calls(["Bash", { command: "sleep 4" }]), say("late"))
    const started = await chat.startOpenAICompatibleRun({ chatId: "workspace", subChatId: "sub-workspace", runId: crypto.randomUUID(), userMessageId: "user-1", providerId: "openai:fixture", model: "exact/model", prompt: "Do the work", mode: "agent" } as never, { clientMessageId: "user-1" })
    await vi.waitFor(() => {
      const events = eventsOf(started.runId)
      expect(events.some((e) => e.type === "tool-input-available" && e.toolName === "Bash")).toBe(true)
    }, { timeout: 10_000 })
    // «Restart»: the process is gone; the next start reconciles what the run left.
    const result = recoverInterruptedRunsOnStartup({ sqlite: () => db.getSqlite(), epoch: 0, log: () => {} })
    expect(result?.runs.map((r) => r.status)).toEqual(["uncertain"])
    registry.cancel(started.runId, "test cleanup")
    const answer = saved()
    expect(answer.metadata.interrupted).toBe(true)
    expect(answer.metadata.resumable).toMatchObject({ reason: "restart", unfinished: ["Bash"] })
    expect(partsOf(answer, "tool-Write")[0].state).toBe("output-available")
    expect(partsOf(answer, "tool-Bash")[0].state).toBe("input-available")
    // The owner presses «Продолжить»: the next request carries the Write as a finished call and the Bash as interrupted.
    fakes.requests = []
    script(say("Checked the state and went on."))
    const continued = await run({ prompt: "The server restarted while you were working. Check the state of what you did and go on." })
    expect(continued.finished.status).toBe("completed")
    const wire = fakes.requests[0]!.body.messages as any[]
    const calls_ = wire.filter((m) => m.role === "assistant" && m.tool_calls).flatMap((m) => m.tool_calls.map((c: any) => c.function.name))
    expect(calls_).toEqual(["Write", "Bash"])
    const results = wire.filter((m) => m.role === "tool").map((m) => String(m.content))
    expect(results).toHaveLength(2)
    expect(results[0]).toContain("ok")
    expect(results[1]).toContain("interrupted")
    expect(readFileSync(join(work, "done.txt"), "utf8")).toBe("first part")
  }, 60_000)

  it("S23 a Task child gets what the main agent has: skills, MCP, managed tools, AskUserQuestion; no nested Task", async () => {
    const { runOpenAICompatibleChild } = await import("../../openai-compatible/child")
    script(say("Child done."))
    const emitted: any[] = []
    fakes.builtin = { interix: { command: "node", args: [join(__dirname, "fixtures", "fake-mcp-server.mjs")] } }
    await runOpenAICompatibleChild({
      input: { runId: "child-1", provider: "openai:fixture", model: "exact/model", prompt: "Look around", cwd: work, agentName: "helper", mode: "agent", effort: "high", managedParent: { runId: "p", subChatId: "sub-workspace", chatId: "workspace" } },
      signal: new AbortController().signal, emit: (chunk: any) => emitted.push(chunk), log: console as any,
    } as any)
    const names = toolNames(0)
    for (const expected of ["Read", "Grep", "Bash", "BashOutput", "KillShell", "WebFetch", "TodoWrite", "ask_main", "AskUserQuestion", "mcp__interix__whoami", "verify", "agent_processes"]) expect(names, expected).toContain(expected)
    for (const forbidden of ["Task", "subagent_catalog", "subagent_status", "subagent_stop", "subagent_send", "subagent_recommend"]) expect(names, forbidden).not.toContain(forbidden)
    expect(fakes.requests[0]!.body.messages[0].content).toContain("run_in_background")
  }, 60_000)

  it("S24 a child's AskUserQuestion goes to the project's main agent like ask_main, and the answer returns into the child's turn", async () => {
    const { runOpenAICompatibleChild } = await import("../../openai-compatible/child")
    // The project's question broker routes a task's child question to the main agent (here: a stand-in that accepts it).
    approvals.setQuestionHooks({ opened: () => true, closed: () => {} } as any)
    script(callWithId("call_q", "AskUserQuestion", { questions: [{ question: "Use pnpm or npm?", options: [{ label: "npm" }, { label: "pnpm" }] }] }), say("Went with the answer."))
    const emitted: any[] = []
    const done = runOpenAICompatibleChild({
      input: { runId: "child-ask", provider: "openai:fixture", model: "exact/model", prompt: "Install", cwd: work, agentName: "helper", mode: "agent", managedParent: { runId: "p", subChatId: "sub-workspace", chatId: "workspace" } },
      signal: new AbortController().signal, emit: (chunk: any) => emitted.push(chunk), log: console as any,
    } as any)
    await vi.waitFor(() => {
      const ask = emitted.find((e) => e.type === "ask-user-question")
      expect(ask).toBeTruthy()
      expect(ask.questions[0].question).toBe("Use pnpm or npm?")
      approvals.respondToolApproval({ toolUseId: ask.toolUseId, approved: true, updatedInput: { answers: { "Use pnpm or npm?": "npm" } } })
    })
    await done
    approvals.setQuestionHooks(null)
    expect(bodyText(1)).toContain("npm")
    expect(bodyText(1)).toContain("answered")
  }, 30_000)

  it("S25 a chosen effort level reaches the request where the endpoint takes one (OpenRouter), and not where it does not", async () => {
    fakes.baseUrl = "https://openrouter.ai/api/v1"
    script(say("deep"))
    await run({ reasoning: { level: "high", ultra: false } })
    expect(fakes.requests[0]!.body.reasoning).toEqual({ effort: "high" })
    fakes.baseUrl = "https://fixture.invalid/v1"
    fakes.requests = []
    script(say("plain"))
    await run({ reasoning: { level: "high", ultra: false }, prompt: "again" })
    expect(fakes.requests[0]!.body.reasoning).toBeUndefined()
    expect(fakes.requests[0]!.body.reasoning_effort).toBeUndefined()
  })

  const profileOf = (patch: Record<string, unknown>) => ({ v: 1, baseUrl: "https://fixture.invalid/v1", toolMode: "native", jsonMode: null, grammar: false, contextSize: null, slots: null, vision: null, local: false, probedAt: Date.now(), ...patch })
  const statusOf = (status: number, body: unknown): Reply => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

  it("S26 a usage limit moves the turn to the connection's fallback model when the owner named one, once, and the chat says so", async () => {
    process.env.GORA_API_AGENT_FALLBACK_MODEL = "openai:fixture=backup/model"
    script(statusOf(429, { error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota" } }), say("Finished on the backup model."))
    const { finished, events } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests.map((r) => r.body.model)).toEqual(["exact/model", "backup/model"])
    const message = saved()
    expect(partsOf(message, "text").map((p: any) => p.text).join("\n")).toContain("Finished on the backup model.")
    // The notice is live: it is in the run's events, not in the saved answer.
    expect(JSON.stringify(events)).toContain("backup/model")
    expect(message.metadata.model).toBe("backup/model")
  })

  it("S33 a router that states no window: a model known to take a million is not condensed every twenty steps", async () => {
    let step = 0
    fakes.script = [(body: any) => {
      if (body.stream !== true) return completion("NOTES")
      return step++ < 40 ? (calls(["Bash", { command: `head -c 9000 /dev/zero | tr '\\0' 'x'; echo step-${step}` }]) as any)() : sse([[{ role: "assistant", content: "Done." }], [{}, "stop"]])
    }]
    const { finished } = await run({ model: "deepseek-v4.1-flash-preview" })
    expect(finished.status).toBe("completed")
    expect(fakes.requests.filter((r) => r.body.stream !== true)).toHaveLength(0)
    expect(saved().metadata.compactions).toBeUndefined()
  }, 120_000)

  it("S34 a model that stops right after the conversation was condensed goes on by itself, from the same notes, and is asked once", async () => {
    const { setOwnerWindow } = await import("../window")
    setOwnerWindow("openai:fixture", 40_000)
    try {
      let steps = 0
      let condensed = 0
      let stopped = false
      fakes.script = [(body: any) => {
        if (body.stream !== true) { condensed++; return completion("NOTES: the parser is ported, the tests are still to be run.") }
        if (condensed && !stopped) { stopped = true; return sse([[{ role: "assistant", content: "So far the parser is ported." }], [{}, "stop"]]) }
        if (stopped) return JSON.stringify(body.messages).includes("tests-ran") ? sse([[{ role: "assistant", content: "Tests are green, all done." }], [{}, "stop"]]) : (calls(["Bash", { command: "echo tests-ran" }]) as any)()
        return (calls(["Bash", { command: `head -c 9000 /dev/zero | tr '\\0' 'x'; echo step-${steps++}` }]) as any)()
      }]
      const { finished } = await run({ prompt: "BRIEF: port the parser and run the tests" })
      expect(finished.status).toBe("completed")
      const streams = fakes.requests.filter((r) => r.body.stream === true)
      const nudged = streams.filter((r) => JSON.stringify(r.body.messages).includes("The conversation was condensed a moment ago"))
      expect(nudged).toHaveLength(2)
      const first = JSON.stringify(nudged[0]!.body.messages)
      // it goes on from what it had: the brief, the notes and its own last words, condensed as they were
      for (const part of ["BRIEF: port the parser", "NOTES: the parser is ported", "So far the parser is ported."]) expect(first).toContain(part)
      expect(condensed).toBe(1)
      expect(partsOf(saved(), "text").map((x: any) => x.text).join("")).toContain("Tests are green")
      expect(partsOf(saved(), "tool-Bash")).toHaveLength(1)
    } finally { setOwnerWindow("openai:fixture", null) }
  }, 120_000)

  it("S35 an answer cut at the output limit is gone on with, with room for a long one; a model that is always cut is not asked for ever", async () => {
    const cut = (text: string): Reply => () => sse([[{ role: "assistant", content: text }], [{}, "length"]]) as Response
    script(cut("The first half of the"), say(" report, and its end."))
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests).toHaveLength(2)
    expect(fakes.requests[0]!.body.max_tokens ?? fakes.requests[0]!.body.max_completion_tokens).toBeUndefined()
    expect(fakes.requests[1]!.body.max_tokens ?? fakes.requests[1]!.body.max_completion_tokens).toBe(32_000)
    expect(JSON.stringify(fakes.requests[1]!.body.messages)).toContain("cut off at the output limit")
    fakes.requests = []
    script(cut("again and again"))
    await run({ prompt: "once more" })
    expect(fakes.requests).toHaveLength(5)
  })

  it("S36 a request refused as too long is condensed to the limit the endpoint names and made again; the owner sees no error, the next turn knows", async () => {
    const { hostedWindow } = await import("../window")
    let steps = 0
    let refused = 0
    fakes.script = [(body: any) => {
      if (body.stream !== true) return completion("NOTES: twelve files read.")
      const size = JSON.stringify(body.messages).length / 3
      if (size > 45_000) { refused++; return new Response(JSON.stringify({ error: { message: `This model's maximum context length is 45000 tokens. However, your messages resulted in ${Math.round(size)} tokens.`, code: "context_length_exceeded" } }), { status: 400, headers: { "content-type": "application/json" } }) }
      return steps++ < 24 ? (calls(["Bash", { command: `head -c 9000 /dev/zero | tr '\\0' 'x'; echo step-${steps}` }]) as any)() : sse([[{ role: "assistant", content: "Read them all." }], [{}, "stop"]])
    }]
    const { finished, events } = await run({ prompt: "BRIEF: read the files", model: "some/unknown-model" })
    expect(finished.status).toBe("completed")
    expect(refused).toBe(1)
    expect(events.filter((e: any) => e.type === "error")).toEqual([])
    expect(partsOf(saved(), "text").map((x: any) => x.text).join("")).toContain("Read them all.")
    expect(hostedWindow("openai:fixture", "some/unknown-model", null).size).toBeLessThanOrEqual(45_000)
    // a refusal that condensing does not help is told
    fakes.requests = []
    fakes.script = [() => new Response(JSON.stringify({ error: { message: "maximum context length is 45000 tokens. However, you requested 90000 tokens", code: "context_length_exceeded" } }), { status: 400, headers: { "content-type": "application/json" } })]
    const again = await run({ prompt: "and now", model: "some/unknown-model" })
    expect(again.finished.status).toBe("failed")
    expect(again.events.filter((e: any) => e.type === "error")).toHaveLength(1)
    expect(fakes.requests.length).toBeLessThanOrEqual(4)
  }, 120_000)

  it("S27 without a fallback named, or when the failure is not a usage limit, the turn fails as before", async () => {
    script(statusOf(429, { error: { message: "You exceeded your current quota", type: "insufficient_quota" } }))
    const none = await run()
    expect(none.finished.status).toBe("failed")
    expect(fakes.requests).toHaveLength(1)
    fakes.requests = []
    process.env.GORA_API_AGENT_FALLBACK_MODEL = "openai:fixture=backup/model"
    script(statusOf(401, { error: { message: "bad key" } }))
    const denied = await run({ prompt: "again" })
    expect(denied.finished.status).toBe("failed")
    expect(fakes.requests).toHaveLength(1)
  })

  it("S28 a lean turn (a weak or local model): eight core tools, a short prompt, none of the guides, no MCP or skills", async () => {
    fakes.profile = profileOf({ toolMode: "native", local: true, contextSize: 128_000, slots: 1 })
    process.env.GORA_API_AGENT_LEAN = "1"
    script(say("Done."))
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    const names = toolNames(0)
    expect(names.length).toBeLessThanOrEqual(8)
    expect(names).toEqual(expect.arrayContaining(["Read", "Write", "Edit", "Bash", "Grep", "Glob"]))
    for (const gone of ["MultiEdit", "TodoWrite", "WebFetch", "Skill", "BashOutput"]) expect(names).not.toContain(gone)
    const system = fakes.requests[0]!.body.messages[0].content as string
    expect(system.length).toBeLessThan(2500)
    expect(system).not.toContain("# How you work in Gora")
    expect(system).toContain(work)
  })

  it("S29 a model that writes its calls as text: no tools on the wire, the call in its text runs the tool", async () => {
    writeFileSync(join(work, "note.txt"), "hello from the note")
    fakes.profile = profileOf({ toolMode: "text" })
    script(say('Reading the note.\n<tool_call>{"name": "Read", "arguments": {"file_path": "note.txt"}}</tool_call>'), say("The note says hello."))
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests[0]!.body.tools).toBeUndefined()
    expect(fakes.requests[0]!.body.messages[0].content).toContain("Read(file_path: string")
    const read = partsOf(saved(), "tool-Read")[0]
    expect(read.state).toBe("result")
    expect(JSON.stringify(read.output)).toContain("hello from the note")
    expect(bodyText(1)).toContain("hello from the note")
    // The turn was lean as well: a model that does not call tools natively gets the core set.
    expect(fakes.requests[0]!.body.messages[0].content).not.toContain("# How you work in Gora")
  })

  it("S30 llama.cpp with a grammar: the request carries the JSON schema of the tools and the envelope runs them", async () => {
    writeFileSync(join(work, "g.txt"), "grammar file")
    fakes.profile = profileOf({ toolMode: "constrained", grammar: true, jsonMode: true, local: true, slots: 1 })
    fakes.local = true; fakes.slots = 1
    script(say('{"tool":"Read","arguments":{"file_path":"g.txt"}}'), say('{"final":"Read it: grammar file."}'))
    const { finished, events } = await run()
    expect(finished.status).toBe("completed")
    // The owner is told once, on the first use of the model, why its calls go as text.
    expect(JSON.stringify(events)).toContain("--jinja")
    const format = fakes.requests[0]!.body.response_format
    expect(format.type).toBe("json_schema")
    expect(format.json_schema.schema.anyOf.some((entry: any) => entry.properties.tool?.const === "Read")).toBe(true)
    expect(fakes.requests[0]!.body.tools).toBeUndefined()
    expect(partsOf(saved(), "text").map((p: any) => p.text).join("")).toBe("Read it: grammar file.")
  })

  it("S31 a chat-only model gets no tools and is told so; Task never goes to it (catalog fact)", async () => {
    fakes.profile = profileOf({ toolMode: "none" })
    script(say("I can only talk."))
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests[0]!.body.tools).toBeUndefined()
    expect(fakes.requests[0]!.body.messages[0].content).toContain("has no tools in this chat")
  })

  it("S32 one slot on a local server: the second chat's request waits, and the chat shows the queue until its turn", async () => {
    fakes.local = true; fakes.slots = 1
    fakes.profile = profileOf({ toolMode: "native", local: true, slots: 1, baseUrl: fakes.baseUrl })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const slow: Reply = () => new Response(new ReadableStream<Uint8Array>({ async start(controller) {
      controller.enqueue(enc({ role: "assistant", content: "first " }))
      await held
      controller.enqueue(enc({ content: "done" }, "stop")); controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); controller.close()
    } }), { headers: { "content-type": "text/event-stream" } })
    script(slow, say("second answer"))
    const first = run()
    await vi.waitFor(() => expect(fakes.requests).toHaveLength(1))
    const second = run({ subChatId: "sub-workspace2", chatId: "workspace2", prompt: "queued one" })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(fakes.requests).toHaveLength(1)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a.finished.status).toBe("completed")
    expect(b.events.some((e: any) => e.messageMetadata?.phase === "queued" && e.messageMetadata.queuedAhead === 1)).toBe(true)
    expect(b.events.some((e: any) => e.messageMetadata?.phase === "request")).toBe(true)
    expect(fakes.requests).toHaveLength(2)
  }, 30_000)
})
