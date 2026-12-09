import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { RunViewerEvent } from "../runs/registry"

const fakes = vi.hoisted(() => ({
  requests: [] as Array<{ model: string; signal: AbortSignal; body: any }>,
  pending: [] as Array<() => void>,
  providerHook: null as null | (() => Promise<void> | void),
  scope: { revision: 0 },
  beforeRequest: null as null | (() => unknown), atRequest: [] as unknown[],
  available: true,
  bindings: [] as any[], tools: null as any,
  postTurns: [] as any[],
  failWith: null as null | { status: number; message: string },
}))
vi.mock("./context-size", () => ({ probeOpenAICompatibleContextSize: async () => null, probeModelContextSize: async () => null, isLocalBaseUrl: () => false }))
vi.mock("./config", () => ({ getOpenAICompatibleProvider: async (id: string) => {
  await fakes.providerHook?.()
  if (!fakes.available) throw new Error("Provider disabled")
  return { id, name: "Fixture", baseUrl: "https://fixture.invalid/v1", apiKey: "SYNTHETIC_PRIVATE_KEY", models: ["exact/model"], defaultModel: "exact/model", enabled: true }
} }))
vi.mock("../provider-credentials", () => ({ getProviderCredentialService: () => fakes.scope }))
vi.mock("../life/mcp-server", () => ({
  isHubChat: (id: string) => id === "hub",
  createLifeAcpTools: () => ({}),
}))
vi.mock("../life/hub-turn", () => ({
  prepareHubContextAsync: async () => ({ systemPrompt: "Fixture Hub", mode: { id: "fixture-mode" } }),
  prepareHubContext: () => ({ systemPrompt: "Fixture Hub", mode: { id: "fixture-mode" } }),
  extractAssistantText: (parts: any[]) => parts.filter(p => p.type === "text").map(p => p.text).join(""),
  runHubPostTurn: (input: any) => fakes.postTurns.push(input),
}))
vi.mock("../project-orchestrator/tools", () => ({ createProjectAcpTools: () => ({}) }))
vi.mock("../subagents/managed-tools", async original => {
  const actual = await original<typeof import("../subagents/managed-tools")>()
  return { ...actual, createManagedAcpTools: (context: any) => {
    fakes.bindings.push(context)
    fakes.tools = actual.createManagedAcpTools(context)
    return fakes.tools
  } }
})
vi.mock("./runtime", async original => {
  const actual = await original<typeof import("./runtime")>()
  return { ...actual, compatibleLanguageModel: (provider: any, model: string) => actual.compatibleLanguageModel(provider, model,
    async (_url, init) => {
      const signal = init!.signal as AbortSignal
      if (fakes.failWith) return new Response(JSON.stringify({ error: { message: fakes.failWith.message } }), { status: fakes.failWith.status, headers: { "content-type": "application/json" } })
      fakes.atRequest.push(fakes.beforeRequest?.())
      fakes.requests.push({ model, signal, body: JSON.parse(String(init!.body)) })
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        const encode = (delta: any, finish: string | null = null) => new TextEncoder().encode(`data: ${JSON.stringify({
          id: "fixture-completion", object: "chat.completion.chunk", created: 1, model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`)
        controller.enqueue(encode({ role: "assistant", content: "partial fixture answer" }))
        let ended = false
        const finish = () => {
          if (ended) return
          ended = true
          signal.removeEventListener("abort", abort)
          controller.enqueue(encode({}, "stop"))
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
          controller.close()
        }
        const abort = () => {
          if (ended) return
          ended = true
          controller.error(new DOMException("Fixture aborted", "AbortError"))
        }
        signal.addEventListener("abort", abort, { once: true })
        if (signal.aborted) abort()
        fakes.pending.push(finish)
      } }), { headers: { "content-type": "text/event-stream" } })
    }) }
})

type Db = typeof import("../db")
type Module = typeof import("./chat")
type RegistryModule = typeof import("../runs/registry")
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const documentContext = { requestId: "fixture-doc-request", spaceId: "space", entryId: null,
  title: "Fixture document", path: "", revision: null, markdown: "Ordinary document snapshot", selection: null }

// Real migrations, SQLite, Registry, AI SDK and managed-tool factory. Only the
// model network and unrelated Hub/project effects are synthetic boundaries.
describe.skipIf(!process.versions.electron)("durable compatible chat in a disposable profile", () => {
  let profileRoot: string
  let db: Db
  let chat: Module
  let runs: RegistryModule
  let registry: InstanceType<RegistryModule["RunRegistry"]>
  const input =(patch: Record<string, unknown> = {}) => ({ chatId: "workspace", subChatId: "sub-workspace", runId: crypto.randomUUID(),
    userMessageId: "user-fixed", providerId: "openai:fixture" as const, model: "exact/model", prompt: "Fixture prompt",
    cwd: "/renderer/untrusted", mode: "agent" as const, ...patch })
  const row = (id: string) => db.getSqlite().prepare("SELECT * FROM runs WHERE id = ?").get(id) as any
  const transcript = (sub = "sub-workspace") => JSON.parse((db.getSqlite().prepare("SELECT messages FROM sub_chats WHERE id = ?").get(sub) as any).messages) as any[]
  const start = (patch: Record<string, unknown> = {}, id = "user-fixed") => chat.startOpenAICompatibleRun(input(patch), { clientMessageId: id })
  const observe = (runId: string, onEvent?: (event: RunViewerEvent) => void) => {
    const events: RunViewerEvent[] = []
    let complete = false
    const attachment = registry.attach(runId, 0, { next: event => { events.push(event); onEvent?.(event) }, complete: () => { complete = true } })
    return { events, attachment, get complete() { return complete }, seqs: () => events.flatMap(e => e.type === "event" ? [e.seq] : []) }
  }
  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-compatible-durable-"))
    mkdirSync(join(profileRoot, "workspace"))
    mkdirSync(join(profileRoot, "documents-agent"))
    const { installRuntime } = await import("../../runtime")
    const { createTestRuntime } = await import("../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../db")
    db.initDatabase()
    runs = await import("../runs/registry")
    chat = await import("./chat")
    db.getDatabase().insert(db.projects).values({ id: "project", name: "Fixture", path: join(profileRoot, "workspace") }).run()
    db.getDatabase().insert(db.contentSpaces).values({ id: "space", name: "Fixture space" }).run()
    db.getDatabase().insert(db.contentSpaces).values({ id: "other-space", name: "Other fixture space" }).run()
    for (const kind of ["workspace", "hub", "document"] as const) {
      db.getDatabase().insert(db.chats).values({ id: kind, name: kind, projectId: "project", kind: kind === "workspace" ? "regular" : kind,
        worktreePath: kind === "workspace" ? join(profileRoot, "workspace") : join(profileRoot, "documents-agent"),
        ...(kind === "document" ? { documentSpaceId: "space" } : {}) }).run()
      db.getDatabase().insert(db.subChats).values({ id: `sub-${kind}`, chatId: kind, messages: "[]" }).run()
    }
  })
  beforeEach(() => {
    fakes.requests = []; fakes.pending = []; fakes.providerHook = null; fakes.available = true
    fakes.bindings = []; fakes.tools = null; fakes.postTurns = []; fakes.scope.revision = 0
    fakes.beforeRequest = null; fakes.atRequest = []; fakes.failWith = null
    db.getSqlite().exec("DELETE FROM runs; UPDATE sub_chats SET messages='[]', message_revision=0, stream_id=NULL; UPDATE chats SET archived_at=NULL, deleted_at=NULL; UPDATE chats SET document_space_id='space' WHERE id='document'; UPDATE content_spaces SET deleted_at=NULL")
    registry = new runs.RunRegistry({ log: () => {}, flushIntervalMs: 5 })
    runs.setRunRegistry(registry)
  })
  afterEach(async () => {
    registry.cancelAll("Fixture cleanup")
    fakes.pending.forEach(finish => finish())
    await Promise.all(registry.listActive().map(run => registry.whenFinished(run.id)))
    await tick()
    runs.setRunRegistry(null)
  })
  afterAll(() => { db.closeDatabase(); rmSync(profileRoot, { recursive: true, force: true }) })

  it("durably accepts the turn before the held provider request, and a viewer detaching leaves execution alive", async () => {
    fakes.beforeRequest = () => ({ row: db.getSqlite().prepare("SELECT status FROM runs WHERE client_message_id='user-fixed'").get(), userCount: transcript().filter(message => message.role === "user").length })
    const started = await start()
    const early = observe(started.runId)
    try {
      await vi.waitFor(() => expect(fakes.requests).toHaveLength(1))
      const accepted = db.getSqlite().prepare("SELECT * FROM runs WHERE client_message_id='user-fixed'").get() as any
      expect(accepted).toMatchObject({ id: started.runId, provider: "openai:fixture", status: "running" })
      expect(fakes.atRequest).toEqual([{ row: { status: "running" }, userCount: 1 }])
      expect(transcript().filter(message => message.role === "user")).toHaveLength(1)
      expect(transcript()[0].metadata).toEqual({ provider: "openai:fixture", model: "exact/model", createdAt: expect.any(Number) })
      early.attachment.detach()
      expect(fakes.requests[0]!.signal.aborted).toBe(false)
      let finalPersisted = false
      const view = observe(accepted.id, event => {
        if (event.type === "event" && event.event.type === "finish") finalPersisted = row(accepted.id).status === "completed" && transcript().some(message => message.role === "assistant")
      })
      fakes.pending[0]!()
      await registry.whenFinished(accepted.id)
      expect(view.complete).toBe(true)
      expect(finalPersisted).toBe(true)
      expect(row(accepted.id)).toMatchObject({ status: "completed", provider_session_id: null })
      expect(transcript().some(message => message.role === "assistant")).toBe(true)
    } finally { fakes.pending.forEach(finish => finish()) }
  })

  it("deduplicates lost acceptance ACKs without provider lookup, but conflicts on changed intent", async () => {
    const first = await start()
    await vi.waitFor(() => expect(fakes.requests).toHaveLength(1))
    fakes.available = false
    const duplicate = await start({ runId: "a-different-preferred-id" })
    expect(duplicate).toMatchObject({ runId: first.runId, deduplicated: true })
    await expect(start({ prompt: "Changed" })).rejects.toMatchObject({ code: "CONFLICT" })
    expect(fakes.requests).toHaveLength(1)
    expect(transcript().filter(message => message.role === "user")).toHaveLength(1)
  })

  it("replays contiguous output after viewer detach and saves authoritative partial output before cancelled finish", async () => {
    const started = await start()
    await vi.waitFor(() => expect(fakes.requests).toHaveLength(1))
    const before = observe(started.runId)
    before.attachment.detach()
    expect(fakes.requests[0]!.signal.aborted).toBe(false)
    const after = observe(started.runId)
    registry.cancel(started.runId, "Fixture explicit Stop")
    const ended = await registry.whenFinished(started.runId)
    expect(ended.status).toBe("cancelled")
    expect(fakes.requests[0]!.signal.aborted).toBe(true)
    expect(transcript().some(message => message.role === "assistant" && message.parts.some((part: any) => part.text === "partial fixture answer"))).toBe(true)
    const persisted = db.getSqlite().prepare("SELECT seq FROM run_events WHERE run_id=? ORDER BY seq").all(started.runId) as Array<{ seq: number }>
    expect(after.seqs()).toEqual(persisted.map(event => event.seq))
    expect(after.seqs()).toEqual(persisted.map((_, index) => index + 1))
    expect(after.complete).toBe(true)
  })

  it("keeps raw image/key bytes out of accepted input and binds doc context before any side effect", async () => {
    const image = Buffer.from("IMAGE_BASE64_CANARY").toString("base64")
    const started = await start({ images: [{ base64Data: image, mediaType: "image/png" }] })
    const accepted = row(started.runId)
    expect(accepted.input_json).not.toContain(image)
    expect(accepted.input_json).not.toContain("SYNTHETIC_PRIVATE_KEY")
    expect(JSON.parse(accepted.input_json).input.images[0]).toHaveProperty("sha256")
    const invalid = input({ chatId: "document", subChatId: "sub-document", documentContext: { ...documentContext, spaceId: "wrong-space" } })
    await expect(chat.startOpenAICompatibleRun(invalid, { clientMessageId: "invalid-doc" })).rejects.toThrow()
    expect(transcript("sub-document")).toEqual([])
    expect(db.getSqlite().prepare("SELECT 1 FROM runs WHERE client_message_id='invalid-doc'").get()).toBeUndefined()
    await expect(start({ images: [{ base64Data: "CHANGED", mediaType: "image/png" }] })).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("refuses a credential-scope change during async preparation before admitting any turn", async () => {
    fakes.providerHook = () => { fakes.scope.revision += 1 }
    await expect(start()).rejects.toThrow(/изменились/)
    expect(transcript()).toEqual([])
    expect(registry.listActive()).toEqual([])
    expect(fakes.requests).toEqual([])
    expect(db.getSqlite().prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 })
  })

  it.each(["conversation moved", "space deleted"] as const)("revalidates document binding after admission awaits and during execution: %s", async change => {
    let entered = false
    let proceed!: () => void
    fakes.providerHook = () => new Promise<void>(resolve => { entered = true; proceed = resolve })
    const patch = { chatId: "document", subChatId: "sub-document", documentContext }
    const mutate = () => change === "conversation moved"
      ? db.getSqlite().prepare("UPDATE chats SET document_space_id='other-space' WHERE id='document'").run()
      : db.getSqlite().prepare("UPDATE content_spaces SET deleted_at=1 WHERE id='space'").run()
    const admission = start(patch, "document-admission-race")
    await vi.waitFor(() => expect(entered).toBe(true))
    mutate()
    proceed()
    await expect(admission).rejects.toThrow()
    expect(transcript("sub-document")).toEqual([])
    expect(db.getSqlite().prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 })
    expect(fakes.requests).toEqual([])

    db.getSqlite().exec("UPDATE chats SET document_space_id='space' WHERE id='document'; UPDATE content_spaces SET deleted_at=NULL")
    fakes.providerHook = null
    const accepted = await start(patch, "document-execution-race")
    await vi.waitFor(() => expect(fakes.requests).toHaveLength(1))
    mutate()
    await expect(fakes.tools.subagent_catalog.execute({}, { toolCallId: "stale-space-tool", messages: [] })).rejects.toThrow()
    fakes.pending[0]!()
    expect((await registry.whenFinished(accepted.runId)).status).toBe("failed")
    expect(fakes.requests[0]!.signal.aborted).toBe(true)
    expect(transcript("sub-document").map(message => message.role)).toEqual(["user"])
    expect(fakes.postTurns).toEqual([])
  })


  it("a provider refusal (402 out of credit) leaves its message in the run row, not only in the event log", async () => {
    fakes.failWith = { status: 402, message: "This request needs more available credit. Estimated minimum available credit: $0.04; currently available: $0.02." }
    const accepted = await start()
    expect((await registry.whenFinished(accepted.runId)).status).toBe("failed")
    expect(row(accepted.runId).status).toBe("failed")
    expect(row(accepted.runId).error_text).toContain("needs more available credit")
  })

  it("does not reuse an unanswered user turn's old image when an explicit new attempt changes attachments", async () => {
    const { getRuntime } = await import("../../runtime")
    const stop = getRuntime().events.subscribe(event => {
      if (event.channel === "runs:changed" && (event.payload as any).status === "accepted") fakes.scope.revision += 1
    })
    const oldImage = Buffer.from("old-image").toString("base64")
    const newImage = Buffer.from("new-image").toString("base64")
    let failed: Awaited<ReturnType<typeof start>>
    try { failed = await start({ images: [{ base64Data: oldImage, mediaType: "image/png" }] }) }
    finally { stop() }
    expect((await registry.whenFinished(failed!.runId)).status).toBe("failed")
    expect(fakes.requests).toHaveLength(0)
    await start({ images: [{ base64Data: newImage, mediaType: "image/png" }] }, "explicit-new-image-attempt")
    await vi.waitFor(() => expect(fakes.requests).toHaveLength(1))
    expect(JSON.stringify(fakes.requests[0]!.body.messages.at(-1))).toContain(newImage)
    expect(JSON.stringify(fakes.requests[0]!.body.messages.at(-1))).not.toContain(oldImage)
  })

  it("retains current provider/model metadata when a new attempt replaces an unanswered turn", async () => {
    const { getRuntime } = await import("../../runtime")
    const stop = getRuntime().events.subscribe(event => {
      if (event.channel === "runs:changed" && (event.payload as any).status === "accepted") fakes.scope.revision += 1
    })
    let first: Awaited<ReturnType<typeof start>>
    try { first = await start() } finally { stop() }
    await registry.whenFinished(first!.runId)
    await start({ providerId: "openai:other", model: "another/exact" }, "changed-endpoint-attempt")
    expect(transcript().at(-1).metadata).toMatchObject({ provider: "openai:other", model: "another/exact" })
  })

  it("does not bypass runtime fencing through an idempotent accepted lookup", async () => {
    await start()
    registry.fence("Fixture lease lost")
    await expect(start()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
  })

  it.each(["mismatched subchat", "archived chat"])("refuses %s before admission or provider work", async condition => {
    if (condition === "archived chat") db.getSqlite().prepare("UPDATE chats SET archived_at=1 WHERE id='workspace'").run()
    await expect(start(condition === "mismatched subchat" ? { subChatId: "sub-hub" } : {})).rejects.toThrow()
    expect(transcript()).toEqual([])
    expect(fakes.requests).toEqual([])
    expect(db.getSqlite().prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 })
  })

  it("an owner that goes away while credential preparation is pending admits nothing", async () => {
    let proceed!: () => void
    let entered = false
    fakes.providerHook = () => new Promise<void>(resolve => { entered = true; proceed = resolve })
    const owner = new AbortController()
    const admission = chat.startOpenAICompatibleRun(input(), { clientMessageId: "owned-pending", signal: owner.signal })
    await vi.waitFor(() => expect(entered).toBe(true))
    owner.abort(); proceed()
    await expect(admission).rejects.toThrow()
    await tick()
    expect(fakes.requests).toEqual([])
    expect(db.getSqlite().prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 })
  })


  it("allows a compatible parent to choose supported/default coding children without promoting compatible coding children or private plaintext", async () => {
    const started = await start()
    await vi.waitFor(() => expect(fakes.tools).not.toBeNull())
    const { createManagedSubagentSelectionResolver } = await import("../subagents/selection")
    const { setManagedSubagentResolverForTests } = await import("../project-orchestrator/subagent-bridge")
    const subagents = await import("../trpc/routers/subagents")
    const children: any[] = []
    subagents.setSubagentProviderRunnerForTests(async (selected, _signal, _context, _mapped, raw) => {
      children.push(selected)
      raw?.({ type: "text-start", id: "child" }); raw?.({ type: "text-delta", id: "child", delta: "fixture child result" }); raw?.({ type: "text-end", id: "child" })
    })
    setManagedSubagentResolverForTests(createManagedSubagentSelectionResolver({
      defaults: () => ({ provider: "codex", model: "coding/exact", revision: 1, updatedAt: 1 }), profileKey: () => "local",
      catalog: async ({ provider }) => ({ providers: [{ id: provider!, label: provider!, codingSubagentSupported: provider === "codex", configured: true, available: true,
        detail: null, modelSource: provider === "codex" ? "runtime" : "unsupported", models: [{ id: "coding/exact", name: "Exact" }, { id: "coding/alternate", name: "Alternate" }],
        supportsProviderDefault: true, defaultModelId: "coding/exact", allowsCustomModel: false, stale: false }] }),
    }))
    try {
      const task = { subagent_type: "review", description: "Fixture", prompt: "Fixture only", idempotencyKey: "default-child" }
      const result = await fakes.tools.Task.execute(task, { toolCallId: "Task", messages: [] })
      expect(result).toMatchObject({ content: [{ text: "fixture child result" }] })
      expect(children).toHaveLength(1)
      expect(children[0]).toMatchObject({ provider: "codex", model: "coding/exact", cwd: join(profileRoot, "workspace"),
        managedParent: { chatId: "workspace", subChatId: "sub-workspace" } })
      expect(registry.listChildren(started.runId)).toHaveLength(1)
      const explicit = await fakes.tools.Task.execute({ ...task, idempotencyKey: "explicit-child", provider: "codex", model: "coding/alternate" }, { toolCallId: "Task", messages: [] })
      expect(explicit).toMatchObject({ content: [{ text: "fixture child result" }] })
      expect(children[1]).toMatchObject({ provider: "codex", model: "coding/alternate" })
      await fakes.tools.Task.execute(task, { toolCallId: "Task", messages: [] })
      expect(children).toHaveLength(2)
      const unsupported = await fakes.tools.Task.execute({ ...task, idempotencyKey: "unsupported-child", provider: "openai:fixture", model: "exact/model" }, { toolCallId: "Task", messages: [] })
      expect(unsupported.isError).toBe(true)
      expect(children).toHaveLength(2)
      const { privateDisclosureExecutionAdmitted } = await import("../runs/private-tool-results")
      expect(privateDisclosureExecutionAdmitted(started.runId, "openai:fixture")).toBe(false)
      const unavailable = await fakes.tools.private_file_task.execute({ idempotencyKey: "fixture-private", providerId: "codex", modelId: "coding/exact", instruction: "fixture" }, { toolCallId: "private", messages: [] })
      expect(JSON.parse(unavailable.content[0].text)).toEqual({ available: false, reason: "PRIVATE_EXECUTION_UNAVAILABLE" })
    } finally { setManagedSubagentResolverForTests(null); subagents.setSubagentProviderRunnerForTests(null) }
  })

  it.each(["hub", "document"] as const)("retains %s target, exact model metadata and authoritative managed parent binding", async kind => {
    const started = await start({ chatId: kind, subChatId: `sub-${kind}`, ...(kind === "document" ? { documentContext } : {}) })
    await vi.waitFor(() => expect(fakes.bindings).toHaveLength(1))
    const binding = fakes.bindings[0]
    expect(binding).toMatchObject({ parent: { runId: started.runId, chatId: kind, subChatId: `sub-${kind}` },
      provider: "openai:fixture", model: "exact/model", cwd: join(profileRoot, "documents-agent"), signal: expect.any(AbortSignal) })
    expect(Object.keys(fakes.tools)).toEqual(["mac_status", "mac_request_access", "mac_command", "mac_result", "mac_delegate", "vault_disclosure_request", "vault_disclosed_list", "vault_disclosed_read", "server_status", "heavy_slot", "verify", "private_file_task", "Task", "subagent_catalog", "subagent_recommend", "subagent_status", "subagent_stop", "subagent_send"])
    expect(row(started.runId).target).toBe(kind === "document" ? "document" : "hub")
    await vi.waitFor(() => expect(fakes.requests).toHaveLength(1))
    fakes.pending[0]!()
    await registry.whenFinished(started.runId)
    const answer = transcript(`sub-${kind}`).find(message => message.role === "assistant")
    expect(answer.metadata).toMatchObject({ model: "exact/model", provider: "openai:fixture", resultSubtype: "success" })
    expect(row(started.runId).provider_session_id).toBeNull()
    expect(fakes.postTurns).toHaveLength(kind === "hub" ? 1 : 0)
  })

  it("a project chat gets the short preview tool set and the preview section; a hub chat gets neither", async () => {
    const { configurePreviewBridge, createPreviewBridge } = await import("../../../server/preview-bridge")
    configurePreviewBridge(createPreviewBridge({
      transport: { exec: async () => ({ ok: true, data: {} }), available: () => true },
      projectOf: chatId => (chatId === "hub" ? null : { projectId: "p1" }), projectPorts: async () => [], runner: {} as never, shots: {} as never,
    }))
    try {
      const workspace = await start()
      await vi.waitFor(() => expect(fakes.requests).toHaveLength(1))
      const request = fakes.requests[0]!.body
      expect(request.messages[0].content).toContain("# Preview panel")
      expect(request.messages[0].content).not.toContain("preview_snapshot")
      const sent = (request.tools ?? []).map((entry: any) => entry.function.name).filter((name: string) => name.startsWith("preview_"))
      expect(sent.sort()).toEqual(["preview_click", "preview_console", "preview_open", "preview_screenshot", "preview_server"])
      fakes.pending[0]!()
      await registry.whenFinished(workspace.runId)
      const hub = await start({ chatId: "hub", subChatId: "sub-hub" }, "hub-preview")
      await vi.waitFor(() => expect(fakes.requests).toHaveLength(2))
      expect(JSON.stringify(fakes.requests[1]!.body)).not.toContain("Preview panel")
      expect(JSON.stringify(fakes.requests[1]!.body)).not.toContain("preview_open")
      fakes.pending[1]!()
      await registry.whenFinished(hub.runId)
    } finally { configurePreviewBridge(undefined) }
  })

  it("retains owner cancellation after acceptance, and shutdown aborts only compatible runs", async () => {
    const owner = new AbortController()
    const owned = await chat.startOpenAICompatibleRun(input(), { clientMessageId: "owned-accepted", signal: owner.signal })
    await vi.waitFor(() => expect(fakes.requests).toHaveLength(1))
    expect(fakes.requests[0]!.signal.aborted).toBe(false)
    owner.abort()
    expect((await registry.whenFinished(owned.runId)).status).toBe("cancelled")
    const other = registry.start({ clientMessageId: "other-provider", chatId: "hub", subChatId: "sub-hub", target: "hub", provider: "codex", input: {}, userMessage: null,
      engine: async run => { await new Promise<void>(resolve => run.signal.addEventListener("abort", () => resolve(), { once: true })); return { status: "cancelled" } } })
    await tick()
    const another = await start({}, "another-compatible")
    await vi.waitFor(() => expect(fakes.requests).toHaveLength(2))
    await chat.abortAllOpenAICompatibleRuns()
    expect((await registry.whenFinished(another.runId)).status).toBe("cancelled")
    expect(transcript().map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"])
    expect(transcript().at(-1).parts.some((part: any) => part.text === "partial fixture answer")).toBe(true)
    expect(registry.get(other.runId)?.status).toBe("running")
    registry.cancel(other.runId)
    await registry.whenFinished(other.runId)
  })

})
