import { beforeEach, describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({
  runs: new Map<string, any>(),
  byClient: new Map<string, any>(),
  refused: [] as string[],
  notices: [] as any[],
  hub: false,
  claudeFails: false,
  started: [] as string[],
}))

const REFUSAL = "Authentication required: Your current subscription does not have access to Kimi Code right now. Upgrade your plan to continue."

vi.mock("../../runs/registry", () => ({
  hashRunRequest: () => "hash",
  getRunRegistry: () => ({
    get: (id: string) => (id === "parent" ? { id: "parent", chatId: "chat", subChatId: "sub", status: "running" } : fake.runs.get(id) ?? null),
    getInput: () => null,
    findByClientMessageId: (_sub: string, cid: string) => fake.byClient.get(cid) ?? null,
    listChildren: () => [],
    activeForSubChat: () => null,
    cancelReasonOf: () => null,
    cancel: () => true,
    whenFinished: (id: string) => Promise.resolve(fake.runs.get(id)),
    attach: (id: string, _from: number, observer: any) => {
      const record = fake.runs.get(id)
      if (record.status === "completed") observer.next({ type: "event", event: { type: "text-delta", delta: `done on ${record.provider}` } })
      observer.complete()
      return { detach() {} }
    },
  }),
}))
// The real follow-up of background helpers, with its notes in memory; the Hub's notices are collected.
vi.mock("../../subagents/parent-wake", async (original) => {
  const real = await original<typeof import("../../subagents/parent-wake")>()
  const { getRunRegistry } = await import("../../runs/registry")
  const stored = new Map<string, string>()
  const wake = real.createParentWake({
    store: {
      setJson: (key, value) => { stored.set(key, JSON.stringify(value)) },
      remove: (key) => { stored.delete(key) },
      listPrefix: (prefix) => [...stored].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    },
    registry: getRunRegistry,
    handles: () => true,
    mayWake: () => true,
    lastText: () => "",
    draining: () => false,
    stopping: () => false,
    tell: (_subChatId, ended) => {
      if (!fake.hub) return false
      for (const item of ended) fake.notices.push(real.hubHelperNotice(item))
      return true
    },
    start: async () => "started",
    gatherMs: 5,
    retryMs: 5,
    startedAt: 0,
  })
  return { ...real, parentWake: async () => wake, withParentWake: (use: (value: typeof wake) => void) => use(wake) }
})
vi.mock("../../trpc/routers/subagents", () => ({
  startSubagentRun: (input: any) => {
    const failed = input.provider === "kimi" || (input.provider === "claude-code" && fake.claudeFails)
    const record = { id: input.runId, provider: input.provider, status: failed ? "failed" : "completed", errorText: failed ? REFUSAL : null }
    fake.runs.set(record.id, record)
    fake.byClient.set(input.clientMessageId, record)
    fake.started.push(input.provider)
    return { runId: record.id }
  },
}))
vi.mock("../../trpc", () => ({ createHeadlessContext: () => ({}) }))
vi.mock("../repository", () => ({ getProjectChat: () => null }))
vi.mock("../hub-link", () => ({
  hubChatOfSubChat: () => (fake.hub ? "hub" : null),
  hubNotices: { notify: (notice: any) => { fake.notices.push(notice) } },
}))
vi.mock("../../gora-agents/delegation", () => ({ resolveSubagentAgent: () => null, applyAgentDefaults: (named: unknown) => named }))
vi.mock("../../subagents/agent-types", () => ({ agentDefinition: async () => null, agentBrief: () => "" }))
vi.mock("../../subagents/routing-store", () => ({ projectIdOfChat: () => null }))
vi.mock("../../life/mcp-server", () => ({ isHubChat: () => false }))
vi.mock("../../usage-limits/runtime", () => ({ recordEngineAccessRefusal: (provider: string) => { fake.refused.push(provider) } }))

const { runManagedSubagentToText, setManagedSubagentResolverForTests, exploreNeedsCommandsError, engineRetryOf } = await import("../subagent-bridge")

const context = { parent: { runId: "parent", subChatId: "sub", chatId: "chat" }, provider: "claude-code", cwd: "/p", mode: "agent" as const }
const task = { subagent_type: "general-purpose", description: "study the repo", prompt: "read it", idempotencyKey: "k1" }

beforeEach(() => {
  fake.runs.clear(); fake.byClient.clear(); fake.refused = []; fake.notices = []; fake.hub = false; fake.claudeFails = false; fake.started = []
  // The routing leaves an engine out once it was marked refused, as the catalog does with a limited one.
  setManagedSubagentResolverForTests(async (input) => ({
    provider: input.explicit?.provider ?? (fake.refused.includes("kimi") ? "claude-code" : "kimi"), source: "profile", modelSource: "provider-default",
    catalog: { source: "runtime", stale: false },
  }) as any)
})

describe("an explore Task that must fetch a remote repository", () => {
  const explore = { subagent_type: "explore", description: "d", prompt: "x" }
  it("is refused at once with the type to use instead", () => {
    for (const prompt of ["изучи https://github.com/acme/widget", "git clone git@github.com:acme/widget.git and read it", "see gitlab.com is not enough but https://gitlab.com/a/b is", "https://example.com/x/y.git"]) {
      const error = exploreNeedsCommandsError({ ...explore, prompt })
      expect(error, prompt).toContain('subagent_type "bash"')
      expect(error).toContain("read-only")
    }
  })
  it("passes local work, other types and plain mentions", () => {
    expect(exploreNeedsCommandsError({ ...explore, prompt: "find the router in src/main and list its procedures" })).toBeNull()
    expect(exploreNeedsCommandsError({ ...explore, prompt: "the project is hosted on github, nothing to fetch" })).toBeNull()
    expect(exploreNeedsCommandsError({ ...explore, subagent_type: "bash", prompt: "git clone https://github.com/acme/widget" })).toBeNull()
  })
  it("the Task tool and the guide say what explore cannot do", async () => {
    const { TASK_TOOL_DESCRIPTION } = await import("../../agent-mcp/builtin-servers")
    expect(TASK_TOOL_DESCRIPTION).toContain('"explore" type is read-only over files already on disk')
    expect(TASK_TOOL_DESCRIPTION).toContain("cannot git clone")
  })
  it("never starts a child", async () => {
    await expect(runManagedSubagentToText({ ...explore, prompt: "изучи https://github.com/acme/widget", idempotencyKey: "e1" }, context)).rejects.toThrow(/cannot git clone/)
    expect(fake.started).toEqual([])
  })
})

describe("an engine that refuses the account", () => {
  it("only an account refusal of a Task that named no engine is retried, once", () => {
    const failed = { provider: "kimi", status: "failed", errorText: REFUSAL }
    expect(engineRetryOf({ ...task }, failed)?.task.idempotencyKey).toBe("k1:engine-retry")
    expect(engineRetryOf({ ...task, provider: "kimi" }, failed)).toBeNull()
    expect(engineRetryOf({ ...task, idempotencyKey: "k1:engine-retry" }, failed)).toBeNull()
    expect(engineRetryOf({ ...task }, { ...failed, errorText: "tests failed" })).toBeNull()
    expect(engineRetryOf({ ...task }, { ...failed, status: "cancelled" })).toBeNull()
    expect(engineRetryOf({ ...task, idempotencyKey: "k".repeat(200) }, failed)?.task.idempotencyKey).toHaveLength(200)
  })

  it("a waiting Task marks the engine unavailable and runs again on the next one, with a note", async () => {
    const text = await runManagedSubagentToText(task, context)
    expect(fake.started).toEqual(["kimi", "claude-code"])
    expect(fake.refused).toEqual(["kimi"])
    expect(text).toMatch(/^\[kimi refused access \(Authentication required/)
    expect(text).toContain("retried once on the next usable engine")
    expect(text).toContain("done on claude-code")
  })

  it("fails at once, with both reasons, when the retry fails too", async () => {
    fake.claudeFails = true
    await expect(runManagedSubagentToText(task, context)).rejects.toThrow(/retried once.*The retry failed too: Authentication required/s)
    expect(fake.started).toEqual(["kimi", "claude-code"])
  })

  it("a Task that names its engine is not moved", async () => {
    await expect(runManagedSubagentToText({ ...task, provider: "kimi" }, context)).rejects.toThrow(/Authentication required/)
    expect(fake.started).toEqual(["kimi"])
    expect(fake.refused).toEqual([])
  })
})

describe("a background child of the Hub", () => {
  it("a refused one is retried on the next engine and the Hub hears the final outcome (success)", async () => {
    fake.hub = true
    const started = JSON.parse(await runManagedSubagentToText({ ...task, wait: false }, context))
    expect(started.status).toBe("running")
    await vi.waitFor(() => expect(fake.notices).toHaveLength(1))
    expect(fake.started).toEqual(["kimi", "claude-code"])
    expect(fake.notices[0]).toMatchObject({ status: "done", subChatId: "sub" })
    expect(fake.notices[0].text).toContain("kimi refused access")
    expect(fake.notices[0].text).toContain("finished")
  })

  it("a failing one wakes the Hub exactly like a finished one, with the reason", async () => {
    fake.hub = true; fake.claudeFails = true
    await runManagedSubagentToText({ ...task, provider: "claude-code", wait: false }, context)
    await vi.waitFor(() => expect(fake.notices).toHaveLength(1))
    expect(fake.notices[0]).toMatchObject({ status: "failed", subChatId: "sub" })
    expect(fake.notices[0].text).toContain("FAILED: Authentication required")
    expect(fake.started).toEqual(["claude-code"])
  })

  it("a child of a non-Hub chat wakes nobody here (project tasks wait for their helpers themselves)", async () => {
    await runManagedSubagentToText({ ...task, provider: "claude-code", wait: false }, context)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.notices).toEqual([])
  })
})
