/**
 * The shared engine pipeline (lib/runs/engine.ts) with fake adapters: dedupe
 * before any provider work, cancel paths, the hub post-turn for every engine,
 * persistence through `turn.saveAssistantMessage`, scope and lock rules.
 * better-sqlite3 is built for Electron's ABI, so run this file with Electron's Node:
 *
 *   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron node_modules/vitest/vitest.mjs \
 *     run src/main/lib/runs/__tests__/engine.test.ts
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import type { EngineAdapter, EngineTurn } from "../engine"
import type { RunOutcome } from "../registry"

const hooks = vi.hoisted(() => ({
  postTurns: [] as any[],
  published: [] as any[],
  checkpoints: [] as Array<{ cwd: string; checkpoint: string }>,
  hubContexts: 0,
}))
vi.mock("../../life/hub-turn", () => ({
  prepareHubContextAsync: async () => { hooks.hubContexts += 1; return { systemPrompt: "Fixture hub prompt", mode: { id: "fixture-mode", name: "Fixture" } } },
  prepareHubContext: () => ({ systemPrompt: "Fixture hub prompt", mode: { id: "fixture-mode", name: "Fixture" } }),
  extractAssistantText: (parts: any[]) => parts.filter((p) => p.type === "text").map((p) => p.text).join("\n"),
  runHubPostTurn: (input: unknown) => hooks.postTurns.push(input),
}))
vi.mock("../../workspace-intelligence/engine-runtime", async (original) => ({
  ...await original<typeof import("../../workspace-intelligence/engine-runtime")>(),
  resolveWorkspaceEngineContext: async () => "fixture workspace context",
  publishPersistedWorkspaceTurn: (input: unknown) => { hooks.published.push(input); return true },
}))
vi.mock("../../git/stash", () => ({ createRollbackStash: async (cwd: string, checkpoint: string) => { hooks.checkpoints.push({ cwd, checkpoint }) } }))

type Db = typeof import("../../db")
type EngineModule = typeof import("../engine")
type RegistryModule = typeof import("../registry")

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const until = async (predicate: () => boolean, label: string) => {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return
    await tick()
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe.skipIf(!process.versions.electron)("startEngineRun (fake adapters)", () => {
  let profileRoot: string
  let db: Db
  let engine: EngineModule
  let registryModule: RegistryModule
  const workspace = { chatId: "chat-ws", subChatId: "sub-ws", cwd: "/tmp/engine-project" }
  const hub = { chatId: "chat-hub", subChatId: "sub-hub" }
  const document = { chatId: "chat-doc", subChatId: "sub-doc" }
  const agentChat = { chatId: "chat-agent", subChatId: "sub-agent" }
  const documentContext = { requestId: "doc-request", spaceId: "space", entryId: null, title: "Doc", path: "", revision: null, markdown: "Snapshot", selection: null }

  const sqlite = () => db.getSqlite()
  const transcript = (subChatId: string) =>
    JSON.parse((sqlite().prepare("SELECT messages FROM sub_chats WHERE id = ?").get(subChatId) as { messages: string }).messages) as any[]
  const runRow = (runId: string) => sqlite().prepare("SELECT * FROM runs WHERE id = ?").get(runId) as Record<string, any>
  const subChatRow = (subChatId: string) => sqlite().prepare("SELECT session_id, stream_id FROM sub_chats WHERE id = ?").get(subChatId) as { session_id: string | null; stream_id: string | null }

  /** A minimal adapter: one provider, client cwd, a `run` the test supplies. */
  const fakeAdapter = (provider: string, overrides: Partial<EngineAdapter<any, any>> = {}): EngineAdapter<any, any> => ({
    id: `fake-${provider}`,
    inputSchema: engine.engineTurnInputSchema.extend({ cwd: z.string() }),
    providerOf: () => provider,
    ownsProvider: (candidate) => candidate === provider,
    cwdSource: "client",
    supportsLockedTurns: false,
    workspaceEngine: null,
    prepare: async () => ({ prepared: true }),
    run: async (turn: EngineTurn<any, any>): Promise<RunOutcome> => {
      turn.run.sink.emit({ type: "start" })
      return { status: "completed" }
    },
    ...overrides,
  })
  const answer = (text: string) => ({ id: crypto.randomUUID(), role: "assistant" as const, parts: [{ type: "text", text }] })

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-engine-pipeline-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    registryModule = await import("../registry")
    engine = await import("../engine")
    const now = new Date()
    const d = db.getDatabase()
    d.insert(db.projects).values({ id: "project-engine", name: "P", path: workspace.cwd, createdAt: now, updatedAt: now }).run()
    d.insert(db.contentSpaces).values({ id: "space", name: "Fixture space" }).run()
    d.insert(db.chats).values({ id: workspace.chatId, name: "W", projectId: "project-engine", createdAt: now, updatedAt: now }).run()
    d.insert(db.chats).values({ id: hub.chatId, name: "H", projectId: "project-engine", kind: "hub", worktreePath: join(profileRoot, "hub"), createdAt: now, updatedAt: now }).run()
    d.insert(db.chats).values({ id: document.chatId, name: "D", projectId: "project-engine", kind: "document", documentSpaceId: "space", worktreePath: join(profileRoot, "doc"), createdAt: now, updatedAt: now }).run()
    d.insert(db.chats).values({ id: agentChat.chatId, name: "Ag", projectId: "project-engine", kind: "agent", agentId: "agent-x", worktreePath: join(profileRoot, "agent"), createdAt: now, updatedAt: now }).run()
    d.insert(db.chats).values({ id: "chat-archived", name: "A", projectId: "project-engine", archivedAt: now, createdAt: now, updatedAt: now }).run()
    for (const [id, chatId] of [[workspace.subChatId, workspace.chatId], [hub.subChatId, hub.chatId], [document.subChatId, document.chatId], [agentChat.subChatId, agentChat.chatId], ["sub-archived", "chat-archived"]]) {
      d.insert(db.subChats).values({ id, name: id, chatId, messages: "[]", createdAt: now, updatedAt: now }).run()
    }
  })

  afterAll(() => {
    registryModule.setRunRegistry(null)
    db.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {} }))
    sqlite().prepare("UPDATE sub_chats SET messages = '[]', stream_id = NULL, session_id = NULL").run()
    sqlite().prepare("DELETE FROM runs").run()
    hooks.postTurns = []
    hooks.published = []
    hooks.checkpoints = []
    hooks.hubContexts = 0
  })

  it("dedupes by clientMessageId before preparing, and conflicts on a changed payload", async () => {
    const prepare = vi.fn(async () => ({}))
    const run = vi.fn(async ({ run }: EngineTurn<any, any>): Promise<RunOutcome> => { run.sink.emit({ type: "start" }); return { status: "completed" } })
    const adapter = fakeAdapter("fake", { prepare, run })
    const input = { ...workspace, prompt: "hello", mode: "agent", images: [{ base64Data: "AAAA", mediaType: "image/png" }] }
    const first = await engine.startEngineRun(adapter, input, { clientMessageId: "ui-1" })
    expect(first).toMatchObject({ status: "accepted", deduplicated: false })
    await registryModule.getRunRegistry().whenFinished(first.runId)
    const again = await engine.startEngineRun(adapter, input, { clientMessageId: "ui-1" })
    expect(again).toMatchObject({ runId: first.runId, status: "completed", deduplicated: true })
    await expect(engine.startEngineRun(adapter, { ...input, prompt: "changed" }, { clientMessageId: "ui-1" })).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(engine.startEngineRun(adapter, { ...input, images: [{ base64Data: "BBBB", mediaType: "image/png" }] }, { clientMessageId: "ui-1" })).rejects.toMatchObject({ code: "CONFLICT" })
    // The replay never consulted the provider again, and nothing was persisted twice.
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledTimes(1)
    const user = transcript(workspace.subChatId)
    expect(user).toHaveLength(1)
    expect(user[0]).toMatchObject({ id: "ui-1", role: "user", metadata: { provider: "fake" }, parts: [{ type: "text", text: "hello" }, { type: "data-image", data: { base64Data: "AAAA", mediaType: "image/png" } }] })
    const accepted = runRow(first.runId)
    expect(accepted.input_json).not.toContain("AAAA")
    expect(JSON.parse(accepted.input_json).input).toMatchObject({ cwd: workspace.cwd, images: [{ mediaType: "image/png", sha256: expect.any(String) }] })
  })

  it("a direct chat with a system agent is a plain chat of its own: scope.agent, its own folder, mentions read before the adapter", async () => {
    const seen: any[] = []
    const adapter = fakeAdapter("fake", {
      cwdSource: "chat",
      run: async (turn: EngineTurn<any, any>): Promise<RunOutcome> => {
        seen.push({ agent: turn.scope.agent, hub: turn.scope.hub, document: turn.scope.document, cwd: turn.scope.cwd, prompt: turn.input.prompt })
        turn.run.sink.emit({ type: "start" })
        return { status: "completed" }
      },
    })
    const started = await engine.startEngineRun(adapter, { ...agentChat, cwd: "/ignored", prompt: "Hello @[skill:unslop] @[sysagent:architect]" }, { clientMessageId: "agent-1" })
    await registryModule.getRunRegistry().whenFinished(started.runId)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ agent: true, hub: false, document: false, cwd: join(profileRoot, "agent") })
    expect(seen[0].prompt).not.toContain("@[")
    expect(seen[0].prompt).toContain("Use the skill: unslop.")
    // The transcript keeps the owner's words with their tokens (the chips), not the model's version.
    expect(transcript(agentChat.subChatId)[0].parts[0].text).toBe("Hello @[skill:unslop] @[sysagent:architect]")
    // The other chat kinds are not agent chats.
    const plain = await engine.startEngineRun(fakeAdapter("fake", { run: async (turn: EngineTurn<any, any>) => { seen.push({ agent: turn.scope.agent }); return { status: "completed" } } }), { ...workspace, prompt: "x" }, { clientMessageId: "agent-2" })
    await registryModule.getRunRegistry().whenFinished(plain.runId)
    expect(seen[1]).toEqual({ agent: false })
  })

  it("a failing prepare persists nothing; a thrown run fails the run with the adapter's description", async () => {
    const failing = fakeAdapter("fake", { prepare: async () => { throw new Error("provider offline") } })
    await expect(engine.startEngineRun(failing, { ...workspace, prompt: "x" }, { clientMessageId: "no-run" })).rejects.toThrow("provider offline")
    expect(sqlite().prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 })
    expect(transcript(workspace.subChatId)).toEqual([])

    const throwing = fakeAdapter("fake", {
      run: async () => { throw { code: 7, message: "raw" } },
      describeError: (error) => `described: ${(error as { message: string }).message}`,
    })
    const events: any[] = []
    const started = await engine.startEngineRun(throwing, { ...workspace, prompt: "x" }, { clientMessageId: "throws" })
    registryModule.getRunRegistry().attach(started.runId, 0, { next: (event) => { if (event.type === "event") events.push(event.event) }, complete: () => {} })
    const finished = await registryModule.getRunRegistry().whenFinished(started.runId)
    expect(finished).toMatchObject({ status: "failed", errorText: "described: raw" })
    expect(events.map((e) => e.type)).toEqual(["error", "finish"])
  })

  it("cancel aborts the engine (registry cancel, owner signal) and a newer turn supersedes within the family", async () => {
    const signals: AbortSignal[] = []
    const waiting = fakeAdapter("fake", {
      run: async ({ run }) => {
        signals.push(run.signal)
        run.sink.emit({ type: "start" })
        await new Promise<void>((resolve) => run.signal.addEventListener("abort", () => resolve(), { once: true }))
        return { status: "cancelled" }
      },
    })
    const registry = registryModule.getRunRegistry()
    const explicit = await engine.startEngineRun(waiting, { ...workspace, prompt: "one" }, { clientMessageId: "c-1" })
    await until(() => signals.length === 1, "first engine")
    expect(registry.cancel(explicit.runId, "Cancelled by user")).toBe(true)
    expect((await registry.whenFinished(explicit.runId))).toMatchObject({ status: "cancelled", errorText: "Cancelled by user" })

    const owner = new AbortController()
    const owned = await engine.startEngineRun(waiting, { ...workspace, prompt: "two" }, { clientMessageId: "c-2", signal: owner.signal })
    await until(() => signals.length === 2, "second engine")
    owner.abort()
    expect((await registry.whenFinished(owned.runId))).toMatchObject({ status: "cancelled", errorText: "Owner unsubscribed" })

    let superseded: boolean | null = null
    const older = await engine.startEngineRun(waiting, { ...workspace, prompt: "three" }, { clientMessageId: "c-3" })
    await until(() => signals.length === 3, "third engine")
    const newer = await engine.startEngineRun(fakeAdapter("fake", { run: async (turn) => { superseded = turn.supersedesActiveRun; return { status: "completed" } } }),
      { ...workspace, prompt: "four" }, { clientMessageId: "c-4" })
    expect((await registry.whenFinished(older.runId))).toMatchObject({ status: "cancelled", errorText: "Superseded by a newer message" })
    await registry.whenFinished(newer.runId)
    expect(superseded).toBe(true)
  })

  it.each(["claude-code", "codex", "kimi", "openai:fixture"])("runs the hub post-turn for a completed hub turn on %s, never for failed, document or workspace turns", async (provider) => {
    const adapter = fakeAdapter(provider, {
      cwdSource: "chat",
      run: async (turn) => {
        expect(turn.hub?.systemPrompt).toBe("Fixture hub prompt")
        const saved = await turn.saveAssistantMessage(answer(`answer from ${provider}`), { successful: true })
        expect(saved).toEqual({ persisted: true, interrupted: false })
        return { status: "completed" }
      },
    })
    const registry = registryModule.getRunRegistry()
    const completed = await engine.startEngineRun(adapter, { ...hub, prompt: "what's up", cwd: "/ignored" }, { clientMessageId: `hub-${provider}` })
    await registry.whenFinished(completed.runId)
    expect(hooks.postTurns).toEqual([{ turnId: expect.any(String), userMessage: "what's up", assistantText: `answer from ${provider}`, chatId: hub.chatId, modeId: "fixture-mode" }])
    expect(hooks.hubContexts).toBe(1)

    // A failed/aborted answer is saved but captured by no memory.
    const partial = fakeAdapter(provider, { cwdSource: "chat", run: async (turn) => { await turn.saveAssistantMessage(answer("partial"), { successful: false, aborted: true }); return { status: "cancelled" } } })
    await registry.whenFinished((await engine.startEngineRun(partial, { ...hub, prompt: "again", cwd: "/ignored" }, { clientMessageId: `hub-partial-${provider}` })).runId)
    expect(hooks.postTurns).toHaveLength(1)
    expect(transcript(hub.subChatId).filter((m) => m.role === "assistant").map((m) => m.parts[0].text)).toEqual([`answer from ${provider}`, "partial"])

    // Document chats carry no hub context and run no post-turn.
    const doc = fakeAdapter(provider, { cwdSource: "chat", run: async (turn) => {
      expect(turn.hub).toBeNull()
      expect(turn.documentPrompt).toContain("Fixture space")
      await turn.saveAssistantMessage(answer("doc answer"), { successful: true })
      return { status: "completed" }
    } })
    await registry.whenFinished((await engine.startEngineRun(doc, { ...document, prompt: "edit", cwd: "/ignored", documentContext }, { clientMessageId: `doc-${provider}` })).runId)
    expect(hooks.postTurns).toHaveLength(1)

    // Workspace chats neither.
    const ws = fakeAdapter(provider, { run: async (turn) => { expect(turn.hub).toBeNull(); await turn.saveAssistantMessage(answer("ws"), { successful: true }); return { status: "completed" } } })
    await registry.whenFinished((await engine.startEngineRun(ws, { ...workspace, prompt: "code", mode: "agent" }, { clientMessageId: `ws-${provider}` })).runId)
    expect(hooks.postTurns).toHaveLength(1)
  })

  it("persists the assistant message once, manages the session id, publishes the workspace turn and stashes the checkpoint", async () => {
    const adapter = fakeAdapter("fake", {
      workspaceEngine: "acp",
      run: async (turn) => {
        expect(turn.transcript().history).toEqual([])
        expect(turn.transcript().messages).toHaveLength(1)
        expect(await turn.workspaceContext()).toBe("fixture workspace context")
        const first = await turn.saveAssistantMessage(answer("first"), { successful: true, sessionId: "session-1", checkpoint: "uuid-1" })
        expect(first).toEqual({ persisted: true, interrupted: false })
        expect(subChatRow(workspace.subChatId).session_id).toBe("session-1")
        // Cleared by the save itself: finishing the run must not write the whole chat row again.
        expect(subChatRow(workspace.subChatId).stream_id).toBeNull()
        // An empty assistant message is never a bubble.
        const empty = await turn.saveAssistantMessage({ id: crypto.randomUUID(), role: "assistant", parts: [] }, { successful: true })
        expect(empty).toEqual({ persisted: false, interrupted: false })
        // null clears the session id; undefined leaves it alone.
        await turn.saveAssistantMessage(answer("second"), { successful: true })
        expect(subChatRow(workspace.subChatId).session_id).toBe("session-1")
        await turn.saveAssistantMessage(answer("third"), { successful: false, sessionId: null })
        expect(subChatRow(workspace.subChatId).session_id).toBeNull()
        return { status: "completed", providerSessionId: "session-1" }
      },
    })
    const registry = registryModule.getRunRegistry()
    const started = await engine.startEngineRun(adapter, { ...workspace, prompt: "persist", mode: "agent" }, { clientMessageId: "persist" })
    await registry.whenFinished(started.runId)
    expect(transcript(workspace.subChatId).map((m) => m.role)).toEqual(["user", "assistant", "assistant", "assistant"])
    expect(runRow(started.runId)).toMatchObject({ status: "completed", provider_session_id: "session-1" })
    expect(hooks.checkpoints).toEqual([{ cwd: workspace.cwd, checkpoint: "uuid-1" }])
    expect(hooks.published.map((p) => [p.engine, p.successful, p.assistantMessage.parts[0].text])).toEqual([["acp", true, "first"], ["acp", true, "second"], ["acp", false, "third"]])
  })

  it("a newer message interrupts the turn without losing its answer: saved before the newer message, marked interrupted, and the new turn builds on it", async () => {
    const order: string[] = []
    let lateSave: unknown = null
    const slow = fakeAdapter("fake", {
      run: async (turn) => {
        turn.run.sink.emit({ type: "start" })
        await new Promise<void>((resolve) => turn.run.signal.addEventListener("abort", () => resolve(), { once: true }))
        // The engine needs a moment to stop; the newer turn waits for it.
        await new Promise((resolve) => setTimeout(resolve, 30))
        lateSave = await turn.saveAssistantMessage(
          { ...answer("half an answer"), metadata: { provider: "fake", sessionId: "session-slow" } },
          { successful: false, aborted: true, sessionId: "session-slow" },
        )
        order.push("older saved")
        return { status: "cancelled" }
      },
    })
    const registry = registryModule.getRunRegistry()
    const older = await engine.startEngineRun(slow, { ...workspace, prompt: "slow" }, { clientMessageId: "slow" })
    await until(() => registry.get(older.runId)?.status === "running", "slow running")
    let seen: any[] = []
    const fast = fakeAdapter("fake", {
      run: async (turn) => {
        order.push("newer started")
        seen = turn.transcript().messages
        await turn.saveAssistantMessage(answer("the new answer"), { successful: true })
        return { status: "completed" }
      },
    })
    const newer = await engine.startEngineRun(fast, { ...workspace, prompt: "fast" }, { clientMessageId: "fast" })
    // Accepted at once (the user message is durable), executed after the interrupted turn settled.
    expect(transcript(workspace.subChatId).map((m) => m.parts[0].text)).toEqual(["slow", "fast"])
    await registry.whenFinished(newer.runId)
    expect(order).toEqual(["older saved", "newer started"])
    expect(lateSave).toEqual({ persisted: true, interrupted: false })
    expect(transcript(workspace.subChatId).map((m) => [m.role, m.parts[0].text, m.metadata?.interrupted ?? false])).toEqual([
      ["user", "slow", false], ["assistant", "half an answer", true], ["user", "fast", false], ["assistant", "the new answer", false],
    ])
    // The new turn saw the interrupted answer (and its session) in the transcript.
    expect(seen.map((m) => m.parts[0].text)).toEqual(["slow", "half an answer", "fast"])
    expect(subChatRow(workspace.subChatId).session_id).toBe("session-slow")
    expect((await registry.whenFinished(older.runId)).status).toBe("cancelled")
  })

  it("a stopped turn's partial answer is marked interrupted", async () => {
    const stopped = fakeAdapter("fake", {
      run: async (turn) => {
        await new Promise<void>((resolve) => turn.run.signal.addEventListener("abort", () => resolve(), { once: true }))
        await turn.saveAssistantMessage(answer("so far"), { successful: false, aborted: true })
        return { status: "cancelled" }
      },
    })
    const registry = registryModule.getRunRegistry()
    const run = await engine.startEngineRun(stopped, { ...workspace, prompt: "go" }, { clientMessageId: "stop-me" })
    await until(() => registry.get(run.runId)?.status === "running", "running")
    registry.cancel(run.runId, "Cancelled by user")
    await registry.whenFinished(run.runId)
    expect(transcript(workspace.subChatId).map((m) => [m.parts[0].text, m.metadata?.interrupted ?? false])).toEqual([["go", false], ["so far", true]])
  })

  it("an engine that never stops is closed by the registry with its answer rebuilt from the run's events", async () => {
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 30, stallTimeoutMs: 0 }))
    const registry = registryModule.getRunRegistry()
    let lateSave: unknown = null
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    const wedged = fakeAdapter("fake", {
      run: async (turn) => {
        const emit = (chunk: any) => turn.run.sink.emit(chunk)
        emit({ type: "start", messageId: "answer-1", messageMetadata: { provider: "fake", sessionId: "session-wedged" } })
        emit({ type: "start-step" })
        emit({ type: "text-start", id: "t0" })
        emit({ type: "text-delta", id: "t0", delta: "I am looking " })
        emit({ type: "text-delta", id: "t0", delta: "into it." })
        emit({ type: "text-end", id: "t0" })
        emit({ type: "tool-input-start", toolCallId: "call-1", toolName: "Bash" })
        emit({ type: "tool-input-available", toolCallId: "call-1", toolName: "Bash", input: { command: "ls" } })
        emit({ type: "tool-output-available", toolCallId: "call-1", output: "a.txt" })
        emit({ type: "tool-input-start", toolCallId: "call-2", toolName: "Bash" })
        emit({ type: "tool-input-available", toolCallId: "call-2", toolName: "Bash", input: { command: "sleep 600" } })
        emit({ type: "tool-input-start", toolCallId: "call-3", toolName: "Read" })
        // Ignores the abort (the agent process was lost): the pipeline must not lose the turn with it.
        await released
        lateSave = await turn.saveAssistantMessage(answer("too late"), { successful: false, aborted: true })
        return { status: "cancelled" }
      },
    })
    const older = await engine.startEngineRun(wedged, { ...workspace, prompt: "long work" }, { clientMessageId: "wedged" })
    await until(() => registry.get(older.runId)?.lastSeq! >= 9, "events")
    const newer = await engine.startEngineRun(fakeAdapter("fake", {
      run: async (turn) => { await turn.saveAssistantMessage(answer("on it"), { successful: true }); return { status: "completed" } },
    }), { ...workspace, prompt: "status?" }, { clientMessageId: "status" })
    expect((await registry.whenFinished(older.runId)).errorText).toContain("did not stop")
    await registry.whenFinished(newer.runId)
    const stored = transcript(workspace.subChatId)
    expect(stored.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"])
    expect(stored[1]).toMatchObject({
      id: "answer-1", role: "assistant", metadata: { provider: "fake", sessionId: "session-wedged", interrupted: true },
      parts: [
        { type: "step-start" },
        { type: "text", text: "I am looking into it." },
        { type: "tool-Bash", toolCallId: "call-1", state: "output-available", input: { command: "ls" }, output: "a.txt" },
        { type: "tool-Bash", toolCallId: "call-2", state: "input-available", input: { command: "sleep 600" } },
      ],
    })
    // A tool whose input never arrived is not part of the answer.
    expect(stored[1].parts).toHaveLength(4)
    // The engine waking up later adds nothing.
    release()
    await until(() => lateSave !== null, "late save")
    expect(lateSave).toEqual({ persisted: false, interrupted: false })
    expect(transcript(workspace.subChatId)).toHaveLength(4)
  })

  it("an engine that never produces an event is failed with an error that stays in the transcript, answering from that engine", async () => {
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 30, stallTimeoutMs: 0, firstOutputTimeoutMs: 80 }))
    const registry = registryModule.getRunRegistry()
    let stopped = false
    const silent = fakeAdapter("fake", {
      run: ({ run }) => new Promise<RunOutcome>((resolve) => {
        run.signal.addEventListener("abort", () => { stopped = true; resolve({ status: "cancelled" }) }, { once: true })
      }),
    })
    const started = await engine.startEngineRun(silent, { ...workspace, prompt: "привет" }, { clientMessageId: "silent-1" })
    const finished = await registry.whenFinished(started.runId)
    expect(stopped).toBe(true)
    expect(finished.status).toBe("failed")
    expect(finished.errorText).toContain("Модель не ответила за 1 секунду. Попробуйте ещё раз или выберите другую модель.")
    expect(runRow(started.runId).error_text).toBe(finished.errorText)
    // A reload shows the error under the owner's message, and the chat's engine stays the one that failed.
    const stored = transcript(workspace.subChatId)
    expect(stored.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(stored[0].metadata.provider).toBe("fake")
    expect(stored[1]).toMatchObject({ role: "assistant", metadata: { provider: "fake", resultSubtype: "error", runError: "no-first-output" }, parts: [{ type: "text", text: finished.errorText }] })
    expect(subChatRow(workspace.subChatId).stream_id).toBeNull()
  })

  it("a turn that ends with an error event and no answer is failed, and the error stays in the transcript after a reload", async () => {
    const refused = fakeAdapter("fake", {
      run: async (turn) => {
        turn.run.sink.emit({ type: "start" })
        turn.run.sink.emit({ type: "error", errorText: "Kimi: You've reached your monthly usage limit" })
        return { status: "completed", finishChunk: { type: "finish", finishReason: "error" } as never }
      },
    })
    const started = await engine.startEngineRun(refused, { ...workspace, prompt: "привет" }, { clientMessageId: "refused-1" })
    const finished = await registryModule.getRunRegistry().whenFinished(started.runId)
    expect(finished).toMatchObject({ status: "failed", errorText: "Kimi: You've reached your monthly usage limit" })
    expect(runRow(started.runId).status).toBe("failed")
    const stored = transcript(workspace.subChatId)
    expect(stored.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(stored[1]).toMatchObject({ metadata: { failedProvider: "fake", resultSubtype: "error", runError: "failed" }, parts: [{ type: "text", text: "Kimi: You've reached your monthly usage limit" }] })
  })

  it("a failed turn that already saved its answer does not get a second message", async () => {
    const partial = fakeAdapter("fake", {
      run: async (turn) => {
        await turn.saveAssistantMessage(answer("часть ответа"), { successful: false })
        turn.run.sink.emit({ type: "error", errorText: "stream broke" })
        return { status: "completed" }
      },
    })
    const started = await engine.startEngineRun(partial, { ...workspace, prompt: "привет" }, { clientMessageId: "partial-1" })
    expect((await registryModule.getRunRegistry().whenFinished(started.runId)).status).toBe("failed")
    const stored = transcript(workspace.subChatId)
    expect(stored.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(stored[1].parts[0].text).toBe("часть ответа")
  })

  it("an engine that only opens its stream (start envelope) and then says nothing is still failed", async () => {
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 30, stallTimeoutMs: 0, firstOutputTimeoutMs: 80 }))
    const registry = registryModule.getRunRegistry()
    const hollow = fakeAdapter("fake", {
      run: ({ run }) => new Promise<RunOutcome>((resolve) => {
        run.sink.emit({ type: "start" })
        run.sink.emit({ type: "start-step" })
        run.signal.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true })
      }),
    })
    const started = await engine.startEngineRun(hollow, { ...workspace, prompt: "привет" }, { clientMessageId: "hollow-1" })
    const finished = await registry.whenFinished(started.runId)
    expect(finished.status).toBe("failed")
    expect(finished.errorText).toContain("Модель не ответила")
  })

  it("an engine that answers in time leaves no error behind", async () => {
    registryModule.setRunRegistry(new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 30, stallTimeoutMs: 0, firstOutputTimeoutMs: 80 }))
    const registry = registryModule.getRunRegistry()
    const slow = fakeAdapter("fake", {
      run: async (turn) => {
        await new Promise((resolve) => setTimeout(resolve, 30))
        turn.run.sink.emit({ type: "start" })
        turn.run.sink.emit({ type: "text-start", id: "t1" })
        await new Promise((resolve) => setTimeout(resolve, 150))
        await turn.saveAssistantMessage(answer("готово"), { successful: true })
        return { status: "completed" }
      },
    })
    const started = await engine.startEngineRun(slow, { ...workspace, prompt: "привет" }, { clientMessageId: "slow-1" })
    expect((await registry.whenFinished(started.runId)).status).toBe("completed")
    const stored = transcript(workspace.subChatId)
    expect(stored.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(stored[1].parts[0].text).toBe("готово")
  })

  it("reuses an unanswered trailing user message only for the same text, attachments and engine", async () => {
    const adapter = fakeAdapter("fake")
    const other = fakeAdapter("other")
    const registry = registryModule.getRunRegistry()
    const seen: Array<string | undefined> = []
    const observe = (a: EngineAdapter<any, any>) => ({ ...a, run: async (turn: EngineTurn<any, any>) => { seen.push(turn.run.userMessage?.id); return { status: "completed" as const } } })
    const first = await engine.startEngineRun(observe(adapter), { ...workspace, prompt: "same" }, { clientMessageId: "m-1" })
    await registry.whenFinished(first.runId)
    // Same text, same engine: the bubble is reused.
    await registry.whenFinished((await engine.startEngineRun(observe(adapter), { ...workspace, prompt: "same" }, { clientMessageId: "m-2" })).runId)
    expect(transcript(workspace.subChatId)).toHaveLength(1)
    // Another engine: a new bubble with the new metadata.
    await registry.whenFinished((await engine.startEngineRun(observe(other), { ...workspace, prompt: "same" }, { clientMessageId: "m-3" })).runId)
    expect(transcript(workspace.subChatId).map((m) => m.metadata.provider)).toEqual(["fake", "other"])
    // A changed attachment: a new bubble.
    await registry.whenFinished((await engine.startEngineRun(observe(other), { ...workspace, prompt: "same", images: [{ base64Data: "QQ==", mediaType: "image/png" }] }, { clientMessageId: "m-4" })).runId)
    expect(transcript(workspace.subChatId)).toHaveLength(3)
    expect(seen).toEqual(["m-1", "m-1", "m-3", "m-4"])
  })

  it("refuses archived chats, foreign sub-chats and locked turns on engines that cannot be restricted", async () => {
    const adapter = fakeAdapter("fake")
    await expect(engine.startEngineRun(adapter, { chatId: "chat-archived", subChatId: "sub-archived", cwd: "/tmp/x", prompt: "x" }, { clientMessageId: "a" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
    await expect(engine.startEngineRun(adapter, { chatId: workspace.chatId, subChatId: hub.subChatId, cwd: "/tmp/x", prompt: "x" }, { clientMessageId: "b" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
    const locked = { locked: true, timeZone: "Europe/Moscow" }
    await expect(engine.startEngineRun(adapter, { ...hub, cwd: "/tmp/x", prompt: "x", deviceContext: locked }, { clientMessageId: "c" })).rejects.toThrow(/LOCKED_UNSUPPORTED/)
    const restrictable = fakeAdapter("fake", { supportsLockedTurns: true, cwdSource: "chat" })
    const started = await engine.startEngineRun(restrictable, { ...hub, cwd: "/tmp/x", prompt: "x", deviceContext: locked }, { clientMessageId: "d" })
    expect((await registryModule.getRunRegistry().whenFinished(started.runId)).status).toBe("completed")
    // A locked turn outside the hub is refused even for a restrictable engine.
    await expect(engine.startEngineRun(restrictable, { ...workspace, prompt: "x", deviceContext: locked }, { clientMessageId: "e" })).rejects.toThrow(/LOCKED_UNSUPPORTED/)
    expect(sqlite().prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 1 })
  })

  it("startChildRun records lineage under the parent's sub-chat without claiming it", async () => {
    const registry = registryModule.getRunRegistry()
    const parent = registry.start({ clientMessageId: "parent", runId: "parent", subChatId: workspace.subChatId, chatId: workspace.chatId, target: "workspace", provider: "fake", input: {}, userMessage: null,
      engine: async (run) => { await new Promise<void>((resolve) => run.signal.addEventListener("abort", () => resolve(), { once: true })); return { status: "cancelled" } } })
    const child = engine.startChildRun(
      { runId: "child", provider: "fake", prompt: "sub task", cwd: workspace.cwd, mode: "agent", images: [{ base64Data: "AAAA", mediaType: "image/png" }], selection: { provider: "fake" } },
      { subChatId: workspace.subChatId, chatId: workspace.chatId, parentRunId: parent.runId },
      async (run) => { run.sink.emit({ type: "text-delta", id: "t", delta: "ok" }); return { status: "completed" } },
    )
    expect((await registry.whenFinished(child.runId)).status).toBe("completed")
    expect(runRow(child.runId)).toMatchObject({ target: "subagent", parent_run_id: "parent", sub_chat_id: workspace.subChatId })
    expect(JSON.parse(runRow(child.runId).input_json).input).toMatchObject({ prompt: "sub task", selection: { provider: "fake" }, images: [{ sha256: expect.any(String) }] })
    expect(registry.activeForSubChat(workspace.subChatId)?.id).toBe("parent")
    expect(transcript(workspace.subChatId)).toEqual([])
    registry.cancel(parent.runId)
    await registry.whenFinished(parent.runId)
  })

  it("materializes attached documents into <cwd>/.gora-attachments and names them in the prompt for the engine and the stored message", async () => {
    const { mkdirSync, readFileSync } = await import("node:fs")
    const { getAssetStore } = await import("../../assets/service")
    const { storeComposerUpload } = await import("../../chat-files/composer-upload")
    mkdirSync(workspace.cwd, { recursive: true })
    const upload = storeComposerUpload(getAssetStore(), { name: "Договор.pdf", mime: "application/pdf", data: Buffer.from("%PDF-1.4") })
    let seen = ""
    const adapter = fakeAdapter("fake", { run: async (turn) => { seen = turn.input.prompt; turn.run.sink.emit({ type: "start" }); return { status: "completed" } } })
    const input = { ...workspace, prompt: "посмотри", mode: "agent", files: [{ assetId: upload.assetId, filename: "Договор.pdf", mediaType: "application/pdf", size: 8 }] }
    const started = await engine.startEngineRun(adapter, input, { clientMessageId: "att-1" })
    await registryModule.getRunRegistry().whenFinished(started.runId)
    const line = "[attached: .gora-attachments/Договор.pdf (application/pdf, 8 B)]"
    expect(seen).toBe(`посмотри\n\n${line}`)
    expect(readFileSync(join(workspace.cwd, ".gora-attachments", "Договор.pdf"), "utf8")).toBe("%PDF-1.4")
    const user = transcript(workspace.subChatId)
    expect(user[0].parts).toEqual([
      { type: "text", text: `посмотри\n\n${line}` },
      { type: "data-file", data: { assetId: upload.assetId, filename: "Договор.pdf", mediaType: "application/pdf", size: 8 } },
    ])
    // A retry of the same message reattaches without copying again; another file set is a different request.
    expect(await engine.startEngineRun(adapter, input, { clientMessageId: "att-1" })).toMatchObject({ deduplicated: true })
    await expect(engine.startEngineRun(adapter, { ...input, files: [] }, { clientMessageId: "att-1" })).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("leaves server paths in the final text alone when file links are disabled with GORA_CHAT_FILE_LINKS=0", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs")
    process.env.GORA_CHAT_FILE_LINKS = "0"
    mkdirSync(join(workspace.cwd, "docs"), { recursive: true })
    const doc = join(workspace.cwd, "docs", "off.md")
    writeFileSync(doc, "# off")
    const adapter = fakeAdapter("fake", { run: async (turn) => { await turn.saveAssistantMessage(answer(`Готово: ${doc}`), { successful: true }); return { status: "completed" } } })
    const started = await engine.startEngineRun(adapter, { ...workspace, prompt: "go", mode: "agent" }, { clientMessageId: "rw-off" })
    await registryModule.getRunRegistry().whenFinished(started.runId)
    const assistant = transcript(workspace.subChatId).find((m) => m.role === "assistant")
    expect(assistant.parts[0].text).toBe(`Готово: ${doc}`)
    expect(assistant.parts[0].goraOriginalPaths).toBeUndefined()
    delete process.env.GORA_CHAT_FILE_LINKS
  })

  it("rewrites server paths in the persisted final text into asset links by default and keeps the originals on the part", async () => {
    delete process.env.GORA_CHAT_FILE_LINKS
    const { mkdirSync, writeFileSync } = await import("node:fs")
    mkdirSync(join(workspace.cwd, "docs"), { recursive: true })
    const doc = join(workspace.cwd, "docs", "receipt.md")
    writeFileSync(doc, "# receipt")
    const adapter = fakeAdapter("fake", { run: async (turn) => { await turn.saveAssistantMessage(answer(`Готово: \`${doc}\` и ${join(workspace.cwd, "src", "x.ts")}`), { successful: true }); return { status: "completed" } } })
    const started = await engine.startEngineRun(adapter, { ...workspace, prompt: "go", mode: "agent" }, { clientMessageId: "rw-1" })
    await registryModule.getRunRegistry().whenFinished(started.runId)
    const assistant = transcript(workspace.subChatId).find((m) => m.role === "assistant")
    expect(assistant.parts[0].text).toMatch(/^Готово: \[receipt\.md\]\(gora-asset:\/\/[a-z0-9]+\) и .*\/src\/x\.ts$/)
    expect(assistant.parts[0].goraOriginalPaths).toEqual([doc])
    delete process.env.GORA_CHAT_FILE_LINKS
  })
})
