import { beforeEach, describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({
  runs: new Map<string, any>(),
  byClient: new Map<string, any>(),
  calls: [] as Array<[string, ...unknown[]]>,
  callerTarget: "workspace",
  outcome: "completed",
  noOtherEngine: false,
  live: [] as any[],
}))
const REFUSAL = "Authentication required: Your current subscription does not have access to Kimi Code right now. Upgrade your plan to continue."

vi.mock("../../subagents/parent-wake", () => {
  const record = (name: string) => (...args: unknown[]) => { fake.calls.push([name, ...args]) }
  const wake = { handles: () => true, follow: record("follow"), queued: record("queued"), unqueued: record("unqueued"), notStarted: record("notStarted"), seen: record("seen") }
  return { parentWake: async () => wake, withParentWake: (use: (value: typeof wake) => void) => use(wake) }
})
vi.mock("../../runs/registry", () => ({
  hashRunRequest: () => "hash",
  getRunRegistry: () => ({
    get: (id: string) => (id === "parent" ? { id: "parent", chatId: "chat", subChatId: "sub", status: "running", target: fake.callerTarget, parentRunId: null } : fake.runs.get(id) ?? null),
    getInput: () => null,
    findByClientMessageId: (_sub: string, cid: string) => fake.byClient.get(cid) ?? null,
    listChildren: () => fake.live,
    cancelReasonOf: () => null,
    cancel: () => true,
    whenFinished: (id: string) => (fake.runs.has(id) ? Promise.resolve(fake.runs.get(id)) : new Promise(() => {})),
    attach: (_id: string, _from: number, observer: any) => { observer.next({ type: "event", event: { type: "text-delta", delta: "the answer" } }); observer.complete(); return { detach() {} } },
  }),
}))
vi.mock("../../trpc/routers/subagents", () => ({
  startSubagentRun: (input: any) => {
    const record = { id: input.runId, requestHash: "hash", provider: input.provider, status: fake.outcome, errorText: fake.outcome === "failed" ? REFUSAL : null }
    fake.runs.set(record.id, record)
    fake.byClient.set(input.clientMessageId, record)
    return { runId: record.id }
  },
}))
vi.mock("../../trpc", () => ({ createHeadlessContext: () => ({}) }))
vi.mock("../repository", () => ({ getProjectChat: () => null }))
vi.mock("../hub-link", () => ({ hubChatOfSubChat: () => null, hubNotices: { notify: () => {} } }))
vi.mock("../../gora-agents/delegation", () => ({ resolveSubagentAgent: () => null, applyAgentDefaults: (named: unknown) => named }))
vi.mock("../../subagents/agent-types", () => ({ agentDefinition: async () => null, agentBrief: () => "" }))
vi.mock("../../subagents/routing-store", () => ({ projectIdOfChat: () => null }))
vi.mock("../../life/mcp-server", () => ({ isHubChat: () => false }))
vi.mock("../../usage-limits/runtime", () => ({ recordEngineAccessRefusal: () => { fake.noOtherEngine = true } }))

const { runManagedSubagentToText, setManagedSubagentResolverForTests } = await import("../subagent-bridge")
const { beginDrain, resetDrainForTests } = await import("../drain")
const context = { parent: { runId: "parent", subChatId: "sub", chatId: "chat" }, provider: "claude-code", cwd: "/p", mode: "agent" as const }
const task = { subagent_type: "general-purpose", description: "the backend", prompt: "build it", idempotencyKey: "k1", wait: false }
const names = () => fake.calls.map(([name]) => name)

beforeEach(() => {
  fake.runs.clear(); fake.byClient.clear(); fake.calls = []; fake.callerTarget = "workspace"; fake.outcome = "completed"; fake.noOtherEngine = false; fake.live = []
  setManagedSubagentResolverForTests(async () => {
    if (fake.noOtherEngine) throw new Error("no usable engine")
    return { provider: "kimi", source: "profile", modelSource: "provider-default", catalog: { source: "runtime", stale: false } } as any
  })
})

describe("a helper started without waiting", () => {
  it("is followed for the chat, whose agent is told not to wait in a loop", async () => {
    const answer = JSON.parse(await runManagedSubagentToText(task, context))
    expect(answer.hint).toContain("this chat gets a turn with its result")
    expect(fake.calls).toEqual([["follow", { id: answer.runId, chatId: "chat", subChatId: "sub", description: "the backend" }]])
  })

  it("is the caller's own business when a helper starts it", async () => {
    fake.callerTarget = "subagent"
    const answer = JSON.parse(await runManagedSubagentToText(task, context))
    expect(answer.hint).toBe("poll subagent_status")
    expect(fake.calls).toEqual([])
  })

  it("is not news any more once a repeated call brought its answer", async () => {
    const { runId } = JSON.parse(await runManagedSubagentToText(task, context))
    expect(await runManagedSubagentToText({ ...task, wait: true }, context)).toContain("the answer")
    expect(fake.calls.at(-1)).toEqual(["seen", "sub", [runId]])
    fake.calls = []
    await runManagedSubagentToText(task, context)
    expect(names()).not.toContain("follow")
  })

  it("that waited for a place is forgotten with a stopped parent, and told about when the server stopped the parent", async () => {
    const queueUp = async () => {
      const controller = new AbortController()
      // Another call of this execution holds the only place.
      fake.live = [{ id: "busy", status: "running" }, { id: "b2", status: "running" }, ...Array.from({ length: 40 }, (_, i) => ({ id: `x${i}`, status: "running" }))]
      const answer = JSON.parse(await runManagedSubagentToText({ ...task, idempotencyKey: `q${fake.calls.length}` }, { ...context, signal: controller.signal } as any))
      expect(answer.status).toBe("queued")
      expect(names()).toContain("queued")
      controller.abort()
      await vi.waitFor(() => expect(fake.calls.length).toBeGreaterThan(1))
      const last = fake.calls.at(-1)!
      fake.calls = []
      return last
    }
    expect((await queueUp())[0]).toBe("unqueued")
    beginDrain()
    const [name, child, , reason] = await queueUp()
    expect([name, reason]).toEqual(["notStarted", "the server was updated or restarted"])
    expect(child).toMatchObject({ subChatId: "sub", description: "the backend" })
    resetDrainForTests()
  })

  it("stays noted when its engine refused the account and no other engine could take it", async () => {
    fake.outcome = "failed"
    await runManagedSubagentToText(task, context)
    await vi.waitFor(() => expect(fake.noOtherEngine).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(names()).toEqual(["follow"])
  })
})
