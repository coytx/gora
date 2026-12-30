/**
 * The main chat stays reachable while its helpers work: the real runs router, registry, managed Task, parent-wake and
 * Hub notices on a temporary profile; only the engines are fake (no provider, no network).
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { HUB_NOTICE_PREFIX } from "../../../../shared/agent-origin"

vi.mock("../../claude/credentials", () => ({ getStoredClaudeOAuthToken: () => "fixture-token", hasStoredClaudeCredential: () => true }))
vi.mock("../../provider-availability", () => ({
  assertProviderAvailable: vi.fn(async () => {}),
  getProviderRuntimeSecrets: vi.fn(async () => ({ customModel: null })),
  ProviderUnavailableError: class ProviderUnavailableError extends Error {},
}))
vi.mock("../../models/turn-routing", () => ({
  routeHubTurn: async (start: unknown) => ({ start, route: { applied: false, source: "client", purpose: "hub" } }),
  routeLimitedChatTurn: async (start: unknown) => ({ start, movedFrom: null }),
  routeNoteFor: () => null,
}))

type Registry = typeof import("../../runs/registry")

describe("the main chat with helpers at work (fake engines)", () => {
  let profile: string
  let db: typeof import("../../db")
  let registryModule: Registry
  let engine: typeof import("../../runs/engine")
  let subagents: typeof import("../../trpc/routers/subagents")
  let runsRouter: typeof import("../../trpc/routers/runs")
  let trpc: typeof import("../../trpc")
  let tools: typeof import("../managed-tools")
  let bridge: typeof import("../../project-orchestrator/subagent-bridge")
  let held: typeof import("../../runs/held-messages")
  let hubLink: typeof import("../../project-orchestrator/hub-link")
  let hubId = ""
  let sub = ""
  let cwd = ""

  /** Every Hub turn the fake engine ran, by its prompt. */
  let turns: Array<{ runId: string; prompt: string }> = []
  let taskAnswers: string[] = []
  /** The model refuses report turns (a usage limit). */
  let failReports = false
  /** Helpers that wait to be let go, by the word in their prompt. */
  const gates = new Map<string, () => void>()
  const turnGates = new Map<string, () => void>()
  let serial = 0

  const abortedOr = (signal: AbortSignal, other: Promise<void>) => Promise.race([
    other,
    new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }) }),
  ])
  const registry = () => registryModule.getRunRegistry()
  const owner = () => runsRouter.runsRouter.createCaller(trpc.createLocalRendererContext({ getWindow: () => null, windowId: 1 }))
  const send = (prompt: string) => {
    serial += 1
    return owner().start({
      provider: "claude-code", clientMessageId: `ui-${serial}`,
      input: { subChatId: sub, chatId: hubId, runId: `turn-${serial}`, prompt, cwd, mode: "agent" },
    } as never)
  }
  const helpers = () => registry().listSubagentRuns([hubId], 50)
  const running = () => helpers().filter((run) => run.status === "running" || run.status === "accepted")
  const reports = () => turns.filter((turn) => turn.prompt.startsWith(HUB_NOTICE_PREFIX))
  const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 50 })
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  beforeAll(async () => {
    profile = mkdtempSync(join(tmpdir(), "gora-hub-free-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot: profile }))
    db = await import("../../db")
    db.initDatabase()
    registryModule = await import("../../runs/registry")
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {} }))
    engine = await import("../../runs/engine")
    trpc = await import("../../trpc")
    subagents = await import("../../trpc/routers/subagents")
    runsRouter = await import("../../trpc/routers/runs")
    tools = await import("../managed-tools")
    bridge = await import("../../project-orchestrator/subagent-bridge")
    held = await import("../../runs/held-messages")
    hubLink = await import("../../project-orchestrator/hub-link")
    const { chatsRouter } = await import("../../trpc/routers/chats")
    const hub = await chatsRouter.createCaller(trpc.createHeadlessContext("test")).ensureMain()
    hubId = hub.id
    sub = hub.canonicalSubChatId!
    cwd = hub.worktreePath!

    bridge.setManagedSubagentResolverForTests(async () => ({
      provider: "claude-code", source: "profile", modelSource: "provider-default", catalog: { source: "runtime", stale: false },
    }) as never)
    subagents.setSubagentProviderRunnerForTests(async (input: any, signal: AbortSignal, _ctx: unknown, mapped: (chunk: never) => void) => {
      const word = /helper:(\w+)/.exec(input.prompt)![1]!
      await abortedOr(signal, new Promise<void>((resolve) => gates.set(word, resolve)))
      if (!signal.aborted) mapped({ type: "text-delta", text: `result of ${word}` } as never)
    })
    // The fake main agent: «delegate:x» starts a helper with the managed Task (no wait argument), «hang» keeps the turn.
    engine.setEngineRunForTests("claude-code", async ({ input, run }: any) => {
      const prompt: string = input.prompt
      turns.push({ runId: run.runId, prompt })
      run.sink.emit({ type: "start" })
      if (failReports && prompt.startsWith(HUB_NOTICE_PREFIX)) throw new Error("usage limit reached")
      // «waiton:x» is the same Task with wait: true.
      const wait = /waiton:(\w+)/.exec(prompt)?.[1]
      const word = wait ?? /delegate:(\w+)/.exec(prompt)?.[1]
      if (word && !prompt.startsWith(HUB_NOTICE_PREFIX)) {
        const task = tools.createManagedAcpTools({
          parent: { runId: run.runId, subChatId: sub, chatId: hubId }, provider: "claude-code", cwd, mode: "agent", signal: run.signal,
        }).Task as any
        const answer = await task.execute({ subagent_type: "general-purpose", description: word, prompt: `helper:${word}`, idempotencyKey: word, ...(wait ? { wait: true } : {}) }, { toolCallId: "Task", messages: [] })
        taskAnswers.push(answer.content[0].text)
      }
      if (!prompt.startsWith(HUB_NOTICE_PREFIX) && prompt.includes("hang")) await abortedOr(run.signal, new Promise<void>((resolve) => turnGates.set(run.runId, resolve)))
      return { status: run.signal.aborted ? "cancelled" : "completed" }
    })
  }, 240_000)

  beforeEach(async () => {
    for (const open of gates.values()) open()
    for (const open of turnGates.values()) open()
    gates.clear(); turnGates.clear()
    turns = []; taskAnswers = []; failReports = false
  })

  afterAll(() => {
    engine?.setEngineRunForTests("claude-code", null)
    subagents?.setSubagentProviderRunnerForTests(null)
    bridge?.setManagedSubagentResolverForTests(null)
    registryModule?.setRunRegistry(null)
    db?.closeDatabase()
    if (profile) rmSync(profile, { recursive: true, force: true })
  })

  it("Task returns at once, the next message is answered, and the helper reports once", async () => {
    const first = await send("delegate:alpha")
    expect((await registry().whenFinished(first.runId)).status).toBe("completed")
    expect(JSON.parse(taskAnswers[0]!)).toMatchObject({ status: "running" })
    expect(running()).toHaveLength(1)

    const second = await send("and how are you?")
    expect((await registry().whenFinished(second.runId)).status).toBe("completed")
    expect(running()).toHaveLength(1)
    expect(reports()).toHaveLength(0)

    await until(() => expect(gates.has("alpha")).toBe(true))
    gates.get("alpha")!()
    await until(() => expect(reports()).toHaveLength(1))
    expect(reports()[0]!.prompt).toContain("result of alpha")
    await until(() => expect(hubLink.hubNotices.pending()).toEqual([]))
    await pause(5_000)
    expect(reports()).toHaveLength(1)
  }, 60_000)

  it("a typed message waits for the running turn and is written down meanwhile", async () => {
    const first = await send("hang")
    await until(() => expect(turnGates.has(first.runId)).toBe(true))
    const second = send("typed while busy")
    await until(() => expect(held.heldMessages().map((body) => body.clientMessageId)).toEqual([`ui-${serial}`]))
    expect(registry().get(first.runId)!.status).toBe("running")
    turnGates.get(first.runId)!()
    const started = await second
    expect((await registry().whenFinished(started.runId)).status).toBe("completed")
    expect((await registry().whenFinished(first.runId)).status).toBe("completed")
    expect(turns.map((turn) => turn.prompt)).toEqual(["hang", "typed while busy"])
    expect(held.heldMessages()).toEqual([])
  }, 60_000)

  it("a message written down before a restart runs once", async () => {
    held.holdMessage({
      provider: "claude-code", clientMessageId: "before-restart",
      input: { subChatId: sub, chatId: hubId, runId: "turn-restart", prompt: "typed before the update", cwd, mode: "agent" },
    } as never)
    expect(runsRouter.resumeHeldHubMessages()).toBe(1)
    await until(() => expect(turns.map((turn) => turn.prompt)).toEqual(["typed before the update"]))
    await until(() => expect(held.heldMessages()).toEqual([]))
    expect(runsRouter.resumeHeldHubMessages()).toBe(0)
  }, 60_000)

  it("Stop ends the turn and every helper, those of earlier turns too", async () => {
    const first = await send("delegate:beta")
    await registry().whenFinished(first.runId)
    const second = await send("delegate:gamma and hang")
    await until(() => expect(running()).toHaveLength(2))
    await until(() => expect(turnGates.has(second.runId)).toBe(true))
    expect(await owner().cancel({ runId: second.runId })).toEqual({ cancelled: true })
    await until(() => expect(running()).toHaveLength(0))
    expect(helpers().filter((run) => run.status === "cancelled")).toHaveLength(2)
    await pause(6_000)
    expect(reports()).toHaveLength(0)
  }, 60_000)

  it("the report of a helper asked in Telegram is marked to go back there", async () => {
    const first = await owner().start({
      provider: "claude-code", clientMessageId: "tg:1:7",
      input: { subChatId: sub, chatId: hubId, runId: "turn-tg", prompt: "delegate:zeta", cwd, mode: "agent" },
    } as never)
    await registry().whenFinished(first.runId)
    await until(() => expect(gates.has("zeta")).toBe(true))
    gates.get("zeta")!()
    await until(() => expect(reports()).toHaveLength(1))
    expect(registry().get(reports()[0]!.runId)!.clientMessageId.startsWith("hub-notice:tg:1/")).toBe(true)
    await until(() => expect(hubLink.hubNotices.pending()).toEqual([]))
  }, 60_000)

  it("«прервать и отправить» as older desktops do it (stop, then the message) leaves the helpers at work", async () => {
    const first = await send("delegate:delta and hang")
    await until(() => expect(turnGates.has(first.runId)).toBe(true))
    await until(() => expect(running()).toHaveLength(1))
    await owner().cancel({ runId: first.runId })
    const second = await send("no, answer this instead")
    expect((await registry().whenFinished(second.runId)).status).toBe("completed")
    await pause(1_500)
    expect(running()).toHaveLength(1)
    gates.get("delta")!()
    await until(() => expect(reports()).toHaveLength(1))
    expect(reports()[0]!.prompt).toContain("result of delta")
    await pause(5_000)
    expect(reports()).toHaveLength(1)
  }, 60_000)

  it("«send now» for a waiting message interrupts the turn and not the helpers", async () => {
    const first = await send("delegate:epsilon and hang")
    await until(() => expect(turnGates.has(first.runId)).toBe(true))
    await until(() => expect(running()).toHaveLength(1))
    const waiting = send("urgent")
    await until(async () => expect(await owner().ownerQueue({ subChatId: sub })).toHaveLength(1))
    await owner().sendQueuedNow({ subChatId: sub })
    await waiting
    expect((await registry().whenFinished(first.runId)).status).toBe("cancelled")
    await pause(1_500)
    expect(running()).toHaveLength(1)
    gates.get("epsilon")!()
    await until(() => expect(reports()).toHaveLength(1))
  }, 60_000)

  it("a report the model refused is owed: it goes after the owner's next answer, once, without a pile of failed turns", async () => {
    failReports = true
    const first = await send("delegate:eta")
    await registry().whenFinished(first.runId)
    await until(() => expect(gates.has("eta")).toBe(true))
    gates.get("eta")!()
    await until(() => expect(reports()).toHaveLength(1))
    expect((await registry().whenFinished(reports()[0]!.runId)).status).toBe("failed")
    await pause(1_000)
    expect(hubLink.hubNotices.pending()).toHaveLength(1)

    failReports = false
    const second = await send("are you back?")
    await registry().whenFinished(second.runId)
    await until(() => expect(reports()).toHaveLength(2))
    await until(() => expect(hubLink.hubNotices.pending()).toEqual([]))
    expect(reports()[1]!.prompt).toContain("result of eta")
    const stored = JSON.stringify(db.getSqlite().prepare("SELECT messages FROM sub_chats WHERE id = ?").get(sub))
    expect(stored).not.toContain("usage limit reached")
    await pause(4_000)
    expect(reports()).toHaveLength(2)
  }, 60_000)

  it("a waited-for helper does not hold the owner's next message: it goes on and reports once", async () => {
    const first = await send("waiton:theta")
    await until(() => expect(gates.has("theta")).toBe(true))
    const second = await send("are you there?")
    expect((await registry().whenFinished(second.runId)).status).toBe("completed")
    expect((await registry().whenFinished(first.runId)).status).toBe("completed")
    expect(JSON.parse(taskAnswers[0]!)).toMatchObject({ status: "running" })
    expect(taskAnswers[0]).toContain("report will come separately")
    expect(running()).toHaveLength(1)
    expect(reports()).toHaveLength(0)
    gates.get("theta")!()
    await until(() => expect(reports()).toHaveLength(1))
    expect(reports()[0]!.prompt).toContain("result of theta")
    await pause(5_000)
    expect(reports()).toHaveLength(1)
  }, 60_000)

  it("with nobody writing, wait: true brings the answer back in the same turn", async () => {
    const first = await send("waiton:iota")
    await until(() => expect(gates.has("iota")).toBe(true))
    await pause(500)
    expect(registry().get(first.runId)!.status).toBe("running")
    expect(taskAnswers).toHaveLength(0)
    gates.get("iota")!()
    await registry().whenFinished(first.runId)
    // The call answered with the helper's own result, not with «it goes on in the background».
    expect(taskAnswers).toHaveLength(1)
    expect(taskAnswers[0]).not.toContain("running")
    expect(running()).toHaveLength(0)
    await pause(5_000)
    expect(reports()).toHaveLength(0)
  }, 60_000)

  it("«прервать и отправить» that says so keeps the helpers, however late the message arrives", async () => {
    const first = await send("delegate:kappa and hang")
    await until(() => expect(turnGates.has(first.runId)).toBe(true))
    await until(() => expect(running()).toHaveLength(1))
    expect(await owner().cancel({ runId: first.runId, keepHelpers: true })).toEqual({ cancelled: true })
    await pause(2_500)
    expect(running()).toHaveLength(1)
    const second = await send("said after a slow network")
    expect((await registry().whenFinished(second.runId)).status).toBe("completed")
    gates.get("kappa")!()
    await until(() => expect(reports()).toHaveLength(1))
    expect(reports()[0]!.prompt).toContain("result of kappa")
  }, 60_000)

  it("a Stop that says so takes the helpers at once, and a message right after does not bring them back", async () => {
    const first = await send("delegate:lambda and hang")
    await until(() => expect(turnGates.has(first.runId)).toBe(true))
    await until(() => expect(running()).toHaveLength(1))
    await owner().cancel({ runId: first.runId, keepHelpers: false })
    const second = await send("something else")
    await registry().whenFinished(second.runId)
    await until(() => expect(running()).toHaveLength(0))
    await pause(4_000)
    expect(reports()).toHaveLength(0)
  }, 60_000)
})
