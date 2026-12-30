import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { describe, expect, it, vi, beforeEach } from "vitest"
import { getExecuteByName } from "@mcpc-tech/acp-ai-provider"

const fakes = vi.hoisted(() => ({
  run: vi.fn(), catalog: vi.fn(), sdkServer: vi.fn(),
  runs: [] as any[], snapshots: new Map<string, any>(), cancel: vi.fn(),
}))
vi.mock("../project-orchestrator/subagent-bridge", () => ({ runManagedSubagentToText: fakes.run }))
vi.mock("./catalog", () => ({ getSubagentCatalog: fakes.catalog }))
vi.mock("../project-orchestrator/hub-link", () => ({ hubChatOfSubChat: (subChatId: string) => (subChatId === "hub-sub" ? "hub" : null) }))
// A fake run registry and activity registry for subagent_status / subagent_stop.
vi.mock("../runs/registry", () => ({
  getRunRegistry: () => ({
    listChildren: (parentRunId: string) => fakes.runs.filter((run) => run.parentRunId === parentRunId),
    listSubagentRuns: (chatIds: string[]) => fakes.runs.filter((run) => run.chatId && chatIds.includes(run.chatId)),
    get: (runId: string) => fakes.runs.find((run) => run.id === runId) ?? null,
    getInput: (runId: string) => ({ requestedSelection: { description: `Task ${runId}` } }),
    cancel: fakes.cancel,
  }),
}))
vi.mock("./activity-registry", () => ({ subagentActivityRegistry: { get: (runId: string) => fakes.snapshots.get(runId) } }))
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: (name: string, description: string, inputSchema: unknown, execute: unknown, extras?: unknown) => ({ name, description, inputSchema, execute, extras }),
  createSdkMcpServer: fakes.sdkServer,
}))

import {
  createManagedAcpTools,
  createManagedClaudeMcpServer,
  prepareManagedAcpTools,
  claudeTurnDisallowedTools,
  MANAGED_SUBAGENT_DISALLOWED_TOOLS,
  MANAGED_SUBAGENT_GUIDE,
  HUB_SUBAGENT_GUIDE,
  capabilityToolContent,
  MANAGED_SUBAGENT_MCP_SERVER_NAME,
  ULTRA_FANOUT_GUIDE,
} from "./managed-tools"
import { MAX_CHILDREN_PER_PARENT } from "./limits"
import { hubStopSignal } from "./hub-helpers"
import { TASK_TOOL_DESCRIPTION } from "../agent-mcp/builtin-servers"

const controller = new AbortController()
const context = {
  parent: { runId: "parent-run", chatId: "chat", subChatId: "subchat" },
  provider: "codex",
  model: "gpt/exact/high",
  cwd: "/fixture/project",
  mode: "agent" as const,
  signal: controller.signal,
}
const task = {
  subagent_type: "explore", description: "Inspect model routing", prompt: "Inspect only.",
  provider: "acp:custom", model: "vendor/model[fast]/high", idempotencyKey: "inspect-routing-1",
}

async function execute(tool: any, input: unknown, toolCallId = "Task") {
  return tool.execute(input, { toolCallId, messages: [] })
}

beforeEach(() => {
  vi.clearAllMocks()
  fakes.run.mockResolvedValue("child result")
  fakes.catalog.mockResolvedValue({ providers: [{ id: "acp:custom", models: [{ id: "vendor/model[fast]/high", name: "Exact" }] }] })
  fakes.sdkServer.mockImplementation((options) => options)
})

describe("managed Task adapters", () => {
  it("forwards exact optional provider/model and parent ownership to one bridge", async () => {
    const tools = createManagedAcpTools(context)
    const result = await execute(tools.Task, task)
    // An ACP parent gets the child's runId at once unless the call asks to wait.
    expect(fakes.run).toHaveBeenCalledWith({ ...task, wait: false }, context)
    expect(result).toEqual({ content: [{ type: "text", text: "child result" }] })
    const claude = { ...context, provider: "claude-code" }
    await execute(createManagedAcpTools(claude).Task, task)
    await execute(createManagedAcpTools(claude).Task, { ...task, wait: false })
    // OpenAI-compatible tools have no 30 s cap: the parent waits, as on Claude.
    await execute(createManagedAcpTools({ ...context, provider: "openai:local" }).Task, task)
    expect(fakes.run.mock.calls.slice(1).map((call) => [call[0].wait, call[1].provider])).toEqual([[true, "claude-code"], [false, "claude-code"], [true, "openai:local"]])
  })

  it("leaves omitted selection to the shared resolver rather than inheriting here", async () => {
    const { provider, model, ...useDefaults } = task
    await execute(createManagedAcpTools(context).Task, useDefaults)
    expect(fakes.run).toHaveBeenCalledWith({ ...useDefaults, wait: false }, context)
    expect(fakes.run.mock.calls[0][0]).not.toHaveProperty("provider")
    expect(fakes.run.mock.calls[0][0]).not.toHaveProperty("model")
  })

  it.each([undefined, "", "x".repeat(201)])("rejects missing or invalid invocation key %s before any bridge side effect", async (key) => {
    const result = await execute(createManagedAcpTools(context).Task, { ...task, idempotencyKey: key })
    expect(result.isError).toBe(true)
    expect(fakes.run).not.toHaveBeenCalled()
  })

  it.each(["", "   ", "x".repeat(501)])("rejects invalid explicit model without changing to a provider default", async (model) => {
    const result = await execute(createManagedAcpTools(context).Task, { ...task, model })
    expect(result.isError).toBe(true)
    expect(fakes.run).not.toHaveBeenCalled()
  })

  it.each(["", "   "])("rejects an empty explicit provider without inheriting another engine", async (provider) => {
    const result = await execute(createManagedAcpTools(context).Task, { ...task, provider })
    expect(result.isError).toBe(true)
    expect(fakes.run).not.toHaveBeenCalled()
  })

  it("does not mistake this installed ACP proxy's tool name for a stable invocation", async () => {
    const require = createRequire(import.meta.url)
    const source = readFileSync(require.resolve("@mcpc-tech/acp-ai-provider"), "utf8")
    expect(source).toMatch(/toolCallId:\s*params\.name/)
    // initSession extracts execute functions before its first async boundary,
    // and the host then retains them on that provider's ToolProxy instance.
    expect(source).toMatch(/async initSession\(tools\)\s*\{\s*const acpTools2 = extractACPTools\(tools, false\);\s*await this\.ensureConnected/)
    expect(source).toMatch(/const execute = getExecuteByName\(t\.name\)/)
    expect(source).toMatch(/this\.toolProxyHost\.registerTool\(t\.name, t\)/)
    await execute(createManagedAcpTools(context).Task, task, "Task")
    expect(fakes.run.mock.calls[0][1]).not.toHaveProperty("toolCallId")
  })

  it("binds two simultaneous ACP providers before deferred SDK work can cross their parents", async () => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => { release = resolve })
    const fakeProvider = () => {
      let retained: ((...args: any[]) => unknown) | undefined
      return {
        languageModel: vi.fn(),
        initSession: vi.fn(async (_tools) => {
          // This is the installed extractACPTools ordering, using the real
          // installed acpTools execute registry (not a hand-built substitute).
          retained ??= getExecuteByName("Task") as typeof retained
          await wait
          return { sessionId: "fixture" }
        }),
        call: (input: unknown) => retained!(input, { toolCallId: "Task", messages: [] }),
      }
    }
    const first = fakeProvider(), second = fakeProvider()
    const secondContext = { ...context, parent: { ...context.parent, runId: "other-parent" }, provider: "cursor" }
    const one = prepareManagedAcpTools(first as any, context, {}, "wire/provider-model")
    const two = prepareManagedAcpTools(second as any, secondContext)
    release()
    await Promise.all([one, two])
    await first.call(task)
    await second.call({ ...task, idempotencyKey: "other-1" })
    expect(fakes.run.mock.calls.map((call) => call[1].parent.runId)).toEqual(["parent-run", "other-parent"])
    expect(first.languageModel).toHaveBeenCalledWith("wire/provider-model")
  })

  it("rebinds a resumed provider to its new parent while an admitted callback keeps its prior snapshot", async () => {
    let retained: ((...args: any[]) => unknown) | undefined
    const provider = {
      languageModel: vi.fn(),
      initSession: vi.fn(async () => {
        retained ??= getExecuteByName("Task") as typeof retained
        return { sessionId: "resumed" }
      }),
    }
    await prepareManagedAcpTools(provider as any, context)
    const prior = retained!(task, { toolCallId: "Task", messages: [] })
    const resumed = { ...context, parent: { ...context.parent, runId: "next-turn" }, model: "another/exact/model" }
    await prepareManagedAcpTools(provider as any, resumed)
    await prior
    await retained!({ ...task, idempotencyKey: "next-1" }, { toolCallId: "Task", messages: [] })
    expect(fakes.run.mock.calls.map((call) => [call[1].parent.runId, call[1].model])).toEqual([
      ["parent-run", "gpt/exact/high"], ["next-turn", "another/exact/model"],
    ])
  })

  it("does not initialize a provider for an already cancelled parent", async () => {
    const stopped = new AbortController()
    stopped.abort()
    const provider = { languageModel: vi.fn(), initSession: vi.fn() }
    await expect(prepareManagedAcpTools(provider as any, { ...context, signal: stopped.signal })).rejects.toThrow(/cancel/i)
    expect(provider.initSession).not.toHaveBeenCalled()
    expect(fakes.run).not.toHaveBeenCalled()
  })

  it("cancels an in-flight initialization immediately and cleans a late completion", async () => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const provider = { languageModel: vi.fn(), initSession: vi.fn(() => pending), cleanup: vi.fn() }
    const stopped = new AbortController()
    const preparing = prepareManagedAcpTools(provider as any, { ...context, signal: stopped.signal })
    stopped.abort()
    await expect(preparing).rejects.toThrow(/cancel/i)
    expect(provider.cleanup).toHaveBeenCalledTimes(1)
    finish()
    await pending
    await Promise.resolve()
    expect(provider.cleanup).toHaveBeenCalledTimes(2)
    expect(fakes.run).not.toHaveBeenCalled()
  })

  it("does not clean a cached provider after a newer turn has rebound it", async () => {
    let finishOld!: () => void
    const oldInitialization = new Promise<void>((resolve) => { finishOld = resolve })
    const provider = {
      languageModel: vi.fn(), cleanup: vi.fn(),
      initSession: vi.fn().mockImplementationOnce(() => oldInitialization).mockResolvedValue({ sessionId: "next" }),
    }
    const stopped = new AbortController()
    const oldPreparing = prepareManagedAcpTools(provider as any, { ...context, signal: stopped.signal })
    stopped.abort()
    await expect(oldPreparing).rejects.toThrow(/cancel/i)
    await prepareManagedAcpTools(provider as any, { ...context, parent: { ...context.parent, runId: "next-owner" } })
    finishOld()
    await oldInitialization
    await Promise.resolve()
    expect(provider.cleanup).toHaveBeenCalledTimes(1)
  })

  it("returns admission failure without a fallback provider", async () => {
    fakes.run.mockRejectedValue(new Error("Configured model is unavailable"))
    const result = await execute(createManagedAcpTools(context).Task, task)
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain("Configured model is unavailable")
    expect(fakes.run).toHaveBeenCalledTimes(1)
  })

  it("projects the shared catalog and cancellation signal without spawning", async () => {
    const result = await execute(createManagedAcpTools(context).subagent_catalog, { provider: "acp:custom" })
    expect(fakes.catalog).toHaveBeenCalledWith({ provider: "acp:custom", signal: controller.signal })
    // The catalog plus the owner's routing view (no rules set here: the words are empty, the best engines per kind are listed).
    const { routing, ...catalog } = JSON.parse(result.content[0].text)
    const plain = { providers: catalog.providers.map((entry: any) => ({ ...entry, models: entry.models.map(({ policy: _p, profile: _f, ...model }: any) => model) })) }
    expect(plain).toEqual(await fakes.catalog.mock.results[0].value)
    expect(routing).toMatchObject({ rules: [] })
    expect(fakes.run).not.toHaveBeenCalled()
  })

  it("exposes the same validated Task and catalog in the Claude SDK server", async () => {
    const server = await createManagedClaudeMcpServer(context) as any
    expect(server.name).toBe(MANAGED_SUBAGENT_MCP_SERVER_NAME)
    const childTool = server.tools.find((tool: any) => tool.name === "Task")
    expect(childTool.inputSchema.idempotencyKey.safeParse(undefined).success).toBe(false)
    await childTool.execute(task, { requestId: "unproven-sdk-request" })
    expect(fakes.run).toHaveBeenCalledWith({ ...task, wait: false }, context)
    const catalog = server.tools.find((tool: any) => tool.name === "subagent_catalog")
    await catalog.execute({})
    expect(fakes.catalog).toHaveBeenCalledWith({ signal: controller.signal })
    expect(MANAGED_SUBAGENT_DISALLOWED_TOOLS).toEqual(["Task", "Agent"])
    // A Workflow is not a project task and dies with the turn: project chat and task turns never get it.
    expect(claudeTurnDisallowedTools("orchestrator")).toEqual(["Task", "Agent", "Workflow"])
    expect(claudeTurnDisallowedTools(null)).toEqual(["Task", "Agent"])
    expect(MANAGED_SUBAGENT_GUIDE).toContain("idempotencyKey")
    expect(MANAGED_SUBAGENT_GUIDE).toContain("mcp__gora-subagents__Task")
    expect(MANAGED_SUBAGENT_GUIDE).toContain("subagent_status")
    expect(MANAGED_SUBAGENT_GUIDE).toContain("subagent_stop")
  })

  it("declares Task and its follow-up tools concurrency-safe so Claude Code runs several Task calls of one message together", async () => {
    // Without readOnlyHint Claude Code executes in-process MCP tool calls one after another: N Task calls cost N times one child.
    const server = await createManagedClaudeMcpServer(context) as any
    for (const name of ["Task", "subagent_catalog", "subagent_status", "subagent_stop"]) {
      expect(server.tools.find((tool: any) => tool.name === name).extras, name).toEqual({ annotations: { readOnlyHint: true } })
    }
    // Everything that acts on the owner's machine or private files keeps taking its turn.
    for (const name of ["private_file_task", "mac_command", "mac_request_access"]) {
      const found = server.tools.find((tool: any) => tool.name === name)
      if (found) expect(found.extras, name).toBeUndefined()
    }
  })

  it("tells the model to fan out in one message and states the child limit", () => {
    expect(MANAGED_SUBAGENT_GUIDE).toMatch(/Parallel by default: when the work has two or more independent parts, start them all in ONE message/)
    expect(MANAGED_SUBAGENT_GUIDE).toContain(`At most ${MAX_CHILDREN_PER_PARENT} children of one execution run at once`)
    expect(MANAGED_SUBAGENT_GUIDE).toMatch(/local model \(acp:local-…\) serves one request at a time/)
    expect(ULTRA_FANOUT_GUIDE).toContain("all calls in ONE message")
    expect(TASK_TOOL_DESCRIPTION).toMatch(/Call Task several times in ONE message to run independent subtasks at the same time/)
  })
})

describe("managed subagent status and stop", () => {
  it("reports and stops only this execution's own children, with unified statuses", async () => {
    const now = Date.now()
    const child = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
      id, parentRunId: "parent-run", status, acceptedAt: now - 61_000, startedAt: now - 60_000,
      finishedAt: null, errorText: null, uncertainty: null, ...extra,
    })
    fakes.runs = [
      child("stalled-child", "running"),
      child("done-child", "completed", { finishedAt: now - 30_000 }),
      child("stopped-child", "cancelled", { finishedAt: now - 50_000, errorText: "stall-timeout" }),
      child("grandchild", "accepted", { parentRunId: "stalled-child" }),
      child("foreign-child", "running", { parentRunId: "other-parent" }),
    ]
    fakes.snapshots = new Map<string, any>([
      ["stalled-child", { status: "stalled", currentTool: "Bash", events: [
        { type: "text-delta", text: "older" }, { type: "tool-start", toolName: "Bash" }, { type: "text-delta", text: `${"x".repeat(5_000)}latest` },
      ] }],
      ["done-child", { status: "succeeded", currentTool: "Read", events: [{ type: "text-delta", text: "final report" }, { type: "status", status: "succeeded" }] }],
    ])
    const tools = createManagedAcpTools(context) as any

    const { subagents } = JSON.parse((await execute(tools.subagent_status, {})).content[0].text)
    expect(subagents.map((run: any) => [run.runId, run.status, run.statusReason])).toEqual([
      ["stalled-child", "stalled", undefined], ["done-child", "succeeded", undefined], ["stopped-child", "stopped", "stall-timeout"],
    ])
    expect(subagents[0]).toMatchObject({ description: "Task stalled-child", elapsedSeconds: 60, currentTool: "Bash",
      children: [{ runId: "grandchild", status: "running" }] })
    expect(subagents[0].lastText).toHaveLength(4_000)
    expect(subagents[0].lastText.endsWith("latest")).toBe(true)
    expect(subagents[1]).toMatchObject({ elapsedSeconds: 30, lastText: "final report" })
    expect(subagents[1]).not.toHaveProperty("currentTool")

    // Another execution's child and a grandchild are neither visible nor stoppable.
    for (const runId of ["foreign-child", "grandchild"]) {
      expect((await execute(tools.subagent_status, { runId })).isError).toBe(true)
      expect((await execute(tools.subagent_stop, { runId })).isError).toBe(true)
    }
    expect(fakes.cancel).not.toHaveBeenCalled()

    fakes.cancel.mockReturnValueOnce(true).mockReturnValueOnce(false)
    expect(JSON.parse((await execute(tools.subagent_stop, { runId: "stalled-child" })).content[0].text)).toEqual({ runId: "stalled-child", stopped: true })
    expect(JSON.parse((await execute(tools.subagent_stop, { runId: "done-child" })).content[0].text)).toEqual({ runId: "done-child", stopped: false, status: "succeeded" })
    expect(fakes.cancel.mock.calls.map((call) => call[0])).toEqual(["stalled-child", "done-child"])

    // The Claude SDK server exposes the same handlers.
    const claude = await createManagedClaudeMcpServer(context) as any
    const status = claude.tools.find((tool: any) => tool.name === "subagent_status")
    expect(JSON.parse((await status.execute({ runId: "done-child" })).content[0].text).subagents.map((run: any) => run.runId)).toEqual(["done-child"])
    expect(claude.tools.some((tool: any) => tool.name === "subagent_stop")).toBe(true)
  })
})

describe("chat-scoped subagent control", () => {
  const now = Date.now()
  const child = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
    id, chatId: "chat", parentRunId: "an-earlier-turn", provider: "claude-code", status, createdAt: now - 120_000, acceptedAt: now - 61_000, startedAt: now - 60_000,
    finishedAt: null, errorText: null, uncertainty: null, ...extra,
  })
  const setup = () => {
    fakes.runs = [
      child("from-earlier-turn", "running"),
      child("api-child", "running", { provider: "openai:fixture" }),
      child("acp-child", "running", { provider: "codex" }),
      child("long-done", "completed", { finishedAt: now - 3 * 3_600_000 }),
      child("other-chat-child", "running", { chatId: "another-chat", parentRunId: "x" }),
    ]
    fakes.snapshots = new Map()
    fakes.cancel.mockReset()
    fakes.cancel.mockReturnValue(true)
    return createManagedAcpTools(context) as any
  }
  const text = async (tool: any, input: unknown) => JSON.parse((await execute(tool, input)).content[0].text)

  it("subagent_status lists the running children of the whole chat, whichever turn started them, and hides old and foreign ones", async () => {
    const tools = setup()
    const { subagents } = await text(tools.subagent_status, {})
    expect(subagents.map((run: any) => run.runId)).toEqual(["from-earlier-turn", "api-child", "acp-child"])
    expect((await execute(tools.subagent_status, { runId: "other-chat-child" })).isError).toBe(true)
    expect((await execute(tools.subagent_status, { runId: "long-done" })).isError).toBeFalsy()
  })

  it("subagent_stop all stops every running child of the chat and nothing of another chat", async () => {
    const tools = setup()
    const result = await text(tools.subagent_stop, { all: true })
    expect(result).toEqual({ stopped: ["from-earlier-turn", "api-child", "acp-child"], count: 3 })
    expect(fakes.cancel.mock.calls.map((call) => call[0])).toEqual(["from-earlier-turn", "api-child", "acp-child"])
    expect((await execute(tools.subagent_stop, {})).isError).toBe(true)
    expect((await execute(tools.subagent_stop, { runId: "other-chat-child" })).isError).toBe(true)
  })

  it("subagent_send queues a message for a Claude or API-agent child, and refuses an engine it cannot reach, an ended or a foreign child", async () => {
    const tools = setup()
    const { takeChildMessages } = await import("./child-mailbox")
    expect(await text(tools.subagent_send, { runId: "from-earlier-turn", text: "use the v2 endpoint" })).toMatchObject({ queued: true, deliveredAt: "its next tool call" })
    expect(await text(tools.subagent_send, { runId: "api-child", text: "skip the tests" })).toMatchObject({ queued: true })
    expect(takeChildMessages("from-earlier-turn")).toEqual(["use the v2 endpoint"])
    expect(takeChildMessages("api-child")).toEqual(["skip the tests"])
    for (const runId of ["acp-child", "long-done", "other-chat-child"]) {
      expect((await execute(tools.subagent_send, { runId, text: "hello" })).isError).toBe(true)
    }
  })
})

describe('common trusted runtime capability adapters',()=>{
  it('exposes the identical bounded capability tool names through AI SDK and Claude',async()=>{
    const acp=createManagedAcpTools(context),claude=await createManagedClaudeMcpServer(context) as any
    const names=['mac_status','mac_request_access','mac_command','mac_result','mac_delegate','vault_disclosure_request','vault_disclosed_list','vault_disclosed_read']
    for(const name of names){expect(acp).toHaveProperty(name);expect(claude.tools.some((t:any)=>t.name===name)).toBe(true)}
    const result=await execute((acp as any).mac_status,{})
    expect(JSON.parse(result.content[0].text)).toEqual({available:false,reason:'SERVER_CAPABILITY_TOOLS_DISABLED'})
    const forged=await execute((acp as any).mac_command,{grantId:'g',scope:'terminal',op:'terminal.run',args:{command:'true'},runId:'forged'})
    expect(forged.isError).toBe(true)
  })
  it('sends Mac screenshots as image blocks to Claude/ACP and as a text note to OpenAI-compatible models',()=>{
    const result={outcome:'success',data:{width:2,height:2},images:[{type:'image',data:'AAAA',mimeType:'image/jpeg'}]}
    const acp=capabilityToolContent(result,'codex') as any
    expect(acp.content).toEqual([{type:'text',text:JSON.stringify({outcome:'success',data:{width:2,height:2}})},{type:'image',data:'AAAA',mimeType:'image/jpeg'}])
    const compatible=capabilityToolContent(result,'openai:local') as any
    expect(compatible.content).toHaveLength(1)
    expect(compatible.content[0].text).not.toContain('AAAA')
    expect(JSON.parse(compatible.content[0].text).imageOmitted).toBeTruthy()
    expect((capabilityToolContent({images:[{type:'image',data:'x',mimeType:'text/html'}]},'codex') as any).content).toHaveLength(1)
  })
  it('the guide explains the Mac order of work and the shell/sudo rules',()=>{
    for(const part of ['mac_status','mac_result','/bin/zsh','sudo','ui.inspect']) expect(MANAGED_SUBAGENT_GUIDE).toContain(part)
  })
})

describe("describeWithRequiredArguments", () => {
  it("names the required arguments (not the optional ones) in the description the model reads", async () => {
    const { z } = await import("zod")
    const { describeWithRequiredArguments, createManagedAcpTools } = await import("./managed-tools")
    const schema = z.object({ grantId: z.string(), command: z.object({ op: z.string() }), scope: z.string().optional() }).strict()
    expect(describeWithRequiredArguments("Run it.", schema)).toBe("Run it. Required arguments: grantId, command; a call without them is rejected.")
    expect(describeWithRequiredArguments("List.", z.object({ a: z.string().optional() }))).toBe("List.")
    expect(describeWithRequiredArguments("Plain.", undefined)).toBe("Plain.")
    const tools = createManagedAcpTools({ parent: { runId: "r", subChatId: "s", chatId: "c" }, provider: "kimi", cwd: "/tmp" }) as Record<string, { description: string }>
    expect(tools.mac_command!.description).toContain("Required arguments: grantId, command;")
    expect(tools.mac_status!.description).not.toContain("Required arguments")
  })
})


describe("Task in the main chat (Hub)", () => {
  const hub = (provider: string, runId = "hub-run") => ({ ...context, provider, parent: { runId, chatId: "hub", subChatId: "hub-sub" } })
  const waits = () => fakes.run.mock.calls.map((call) => call[0].wait)

  it("does not wait by default on Claude and OpenAI-compatible engines; an explicit wait stays", async () => {
    fakes.runs.length = 0
    await execute(createManagedAcpTools(hub("claude-code")).Task, task)
    await execute(createManagedAcpTools(hub("openai:local")).Task, task)
    await execute(createManagedAcpTools(hub("claude-code")).Task, { ...task, wait: true })
    expect(waits()).toEqual([false, false, true])
  })

  it("a child that starts children of its own, a spoken turn and a project chat wait as before", async () => {
    fakes.runs.length = 0
    fakes.runs.push({ id: "helper-run", target: "subagent", parentRunId: "hub-run" })
    await execute(createManagedAcpTools(hub("claude-code", "helper-run")).Task, task)
    await execute(createManagedAcpTools({ ...hub("openai:local"), spoken: true }).Task, task)
    await execute(createManagedAcpTools({ ...context, provider: "claude-code" }).Task, task)
    expect(waits()).toEqual([true, true, true])
    fakes.runs.length = 0
  })

  it("subagent_stop all drops the queued helpers of the main chat in a spoken turn too", async () => {
    fakes.runs.length = 0
    const queued = hubStopSignal("hub-sub")
    await execute(createManagedAcpTools({ ...hub("openai:local"), spoken: true }).subagent_stop, { all: true })
    expect(queued.aborted).toBe(true)
  })

  it("the tool says so there, and only there", async () => {
    fakes.runs.length = 0
    const claudeTask = async (ctx: ReturnType<typeof hub>) => ((await createManagedClaudeMcpServer(ctx)) as any).tools.find((tool: any) => tool.name === "Task")
    const inHub = await claudeTask(hub("claude-code"))
    expect(inHub.description).toContain("In this main chat Task returns {runId, status} at once")
    expect(inHub.inputSchema.wait.description).toContain("the default in this main chat")
    expect((createManagedAcpTools(hub("openai:local")).Task as any).description).toBe(inHub.description)
    expect((await claudeTask(context as never)).description).toBe(TASK_TOOL_DESCRIPTION)
    expect(HUB_SUBAGENT_GUIDE).toContain("In this main chat Task returns")
    expect(HUB_SUBAGENT_GUIDE).not.toContain("Task waits for the child's final text")
    expect(MANAGED_SUBAGENT_GUIDE).toContain("Task waits for the child's final text")
  })
})
