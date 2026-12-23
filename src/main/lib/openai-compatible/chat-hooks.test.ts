/**
 * An API-agent turn through the real chat path (real migrated SQLite, run registry and AI SDK; only the model's
 * network is synthetic) with plugin hooks: UserPromptSubmit blocks or adds context, Stop makes the agent go on
 * (with a loop guard), and nothing runs in plan mode.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { HookDef } from "../gora-plugins/hooks/types"

const fakes = vi.hoisted(() => ({
  requests: [] as Array<{ body: any }>,
  hooks: [] as HookDef[],
  scope: { revision: 0 },
}))
vi.mock("./context-size", () => ({ probeOpenAICompatibleContextSize: async () => null, probeModelContextSize: async () => null, isLocalBaseUrl: () => false }))
vi.mock("./config", () => ({ getOpenAICompatibleProvider: async (id: string) => ({ id, name: "Fixture", baseUrl: "https://fixture.invalid/v1", apiKey: "SYNTHETIC_PRIVATE_KEY", models: ["exact/model"], defaultModel: "exact/model", enabled: true }) }))
vi.mock("../provider-credentials", () => ({ getProviderCredentialService: () => fakes.scope }))
vi.mock("../life/mcp-server", () => ({ isHubChat: () => false, createLifeAcpTools: () => ({}) }))
vi.mock("../project-orchestrator/tools", () => ({ createProjectAcpTools: () => ({}) }))
vi.mock("../agent-skills/api-skills", async (original) => ({ ...(await original<typeof import("../agent-skills/api-skills")>()), listSkillsForAgents: async () => [] }))
vi.mock("../gora-plugins/active", () => ({ activeGoraMcpServers: async () => [], goraMcpFingerprint: () => "", withGoraMcpForAcp: async (base: unknown[]) => base, goraMcpForClaude: async () => [] }))
vi.mock("../gora-plugins/hooks/load", () => ({ loadEnabledHooks: async () => fakes.hooks }))
vi.mock("./runtime", async (original) => {
  const actual = await original<typeof import("./runtime")>()
  return { ...actual, compatibleLanguageModel: (provider: any, model: string) => actual.compatibleLanguageModel(provider, model, async (_url, init) => {
    fakes.requests.push({ body: JSON.parse(String(init!.body)) })
    const encode = (delta: any, finish: string | null = null) => new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encode({ role: "assistant", content: `answer ${fakes.requests.length}` }))
      controller.enqueue(encode({}, "stop"))
      controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
      controller.close()
    } }), { headers: { "content-type": "text/event-stream" } })
  }) }
})

type Db = typeof import("../db")
describe.skipIf(!process.versions.electron)("plugin hooks in an API-agent turn", () => {
  let profileRoot: string
  let work: string
  let db: Db
  let chat: typeof import("./chat")
  let runs: typeof import("../runs/registry")
  let registry: InstanceType<typeof import("../runs/registry")["RunRegistry"]>
  const hook = (event: HookDef["event"], command: string): HookDef => ({ plugin: "mp:kit", root: work, event, matcher: "", command, timeout: 10 })
  const run = async (patch: Record<string, unknown> = {}) => {
    const started = await chat.startOpenAICompatibleRun({ chatId: "workspace", subChatId: "sub-workspace", runId: crypto.randomUUID(), userMessageId: crypto.randomUUID(), providerId: "openai:fixture", model: "exact/model", prompt: "Original prompt", mode: "agent", ...patch } as never, { clientMessageId: crypto.randomUUID() })
    const finished = await registry.whenFinished(started.runId)
    const events = db.getSqlite().prepare("SELECT payload FROM run_events WHERE run_id=? ORDER BY seq").all(started.runId).map((row: any) => JSON.parse(row.payload))
    return { finished, events }
  }
  const lastUser = (request: { body: any }) => String([...request.body.messages].reverse().find((message: any) => message.role === "user")?.content)

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-chat-hooks-"))
    work = join(profileRoot, "workspace")
    mkdirSync(work)
    const { installRuntime } = await import("../../runtime")
    const { createTestRuntime } = await import("../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../db")
    db.initDatabase()
    runs = await import("../runs/registry")
    chat = await import("./chat")
    db.getDatabase().insert(db.projects).values({ id: "project", name: "Fixture", path: work }).run()
    db.getDatabase().insert(db.chats).values({ id: "workspace", name: "workspace", projectId: "project", kind: "regular", worktreePath: work }).run()
    db.getDatabase().insert(db.subChats).values({ id: "sub-workspace", chatId: "workspace", messages: "[]" }).run()
  })
  beforeEach(() => {
    fakes.requests = []; fakes.hooks = []
    db.getSqlite().exec("DELETE FROM runs; UPDATE sub_chats SET messages='[]', message_revision=0, stream_id=NULL")
    registry = new runs.RunRegistry({ log: () => {}, flushIntervalMs: 5 })
    runs.setRunRegistry(registry)
  })
  afterEach(() => runs.setRunRegistry(null))
  afterAll(() => { db.closeDatabase(); rmSync(profileRoot, { recursive: true, force: true }) })

  it("sends the model the text behind the owner's tokens, in this message and in earlier ones", async () => {
    const quote = (text: string) => `@[quote:q:${Buffer.from(text).toString("base64")}]`
    await run({ prompt: `${quote("first selection")} explain` })
    await run({ prompt: `${quote("second selection")} fix this` })
    const users = fakes.requests[1]!.body.messages.filter((message: any) => message.role === "user").map((message: any) => String(message.content))
    expect(users[0]).toContain("> first selection")
    expect(users[1]).toContain("> second selection")
    expect(users.join()).not.toContain("@[")
  })

  it("adds a UserPromptSubmit hook's context to the prompt the model gets", async () => {
    fakes.hooks = [hook("UserPromptSubmit", "echo 'Project rule: answer in one line'")]
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests).toHaveLength(1)
    expect(lastUser(fakes.requests[0]!)).toContain("Original prompt")
    expect(lastUser(fakes.requests[0]!)).toContain("Project rule: answer in one line")
  })

  it("stops the turn when a UserPromptSubmit hook blocks: the model is never called and the owner reads the reason", async () => {
    fakes.hooks = [hook("UserPromptSubmit", "echo 'not on a Friday' >&2; exit 2")]
    const { finished, events } = await run()
    expect(finished.status).toBe("failed")
    expect(fakes.requests).toHaveLength(0)
    expect(JSON.stringify(events)).toContain("not on a Friday")
  })

  it("makes the agent go on when a Stop hook asks, sending its reason as the next message", async () => {
    const marker = join(work, "stopped-once")
    fakes.hooks = [hook("Stop", `if [ -e ${marker} ]; then exit 0; fi; touch ${marker}; echo 'run the tests first' >&2; exit 2`)]
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests).toHaveLength(2)
    expect(lastUser(fakes.requests[1]!)).toContain("run the tests first")
    expect(JSON.stringify(fakes.requests[1]!.body.messages)).toContain("answer 1")
  })

  it("ends the turn after the loop guard's cap when a Stop hook never lets go", async () => {
    fakes.hooks = [hook("Stop", "echo 'again' >&2; exit 2")]
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests).toHaveLength(1 + 3)
  })

  it("runs no hook in plan mode, which may not run code", async () => {
    const marker = join(work, "plan-ran")
    fakes.hooks = [hook("UserPromptSubmit", `touch ${marker}; exit 2`), hook("Stop", `touch ${marker}; exit 2`)]
    const { finished } = await run({ mode: "plan" })
    expect(finished.status).toBe("completed")
    expect(existsSync(marker)).toBe(false)
    expect(fakes.requests).toHaveLength(1)
  })

  it("lets a failing hook leave the run alone", async () => {
    fakes.hooks = [hook("UserPromptSubmit", "exit 9"), hook("Stop", "exit 9")]
    const { finished } = await run()
    expect(finished.status).toBe("completed")
    expect(fakes.requests).toHaveLength(1)
  })
})
