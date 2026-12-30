/**
 * Durable run registry (lib/runs/registry.ts, migration 0039) against a real
 * profile database with a fake engine — never a provider. better-sqlite3 is
 * built for Electron's ABI, so run this file with Electron's Node:
 *
 *   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron node_modules/vitest/vitest.mjs \
 *     run src/main/lib/runs/__tests__/registry.test.ts
 */
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TRPCError } from "@trpc/server"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { UIMessageChunk } from "../../claude/types"
import type { RunEngineContext, RunOutcome, RunRegistry, RunRecord, RunViewerEvent, StartRunSpec } from "../registry"

type Db = typeof import("../../db")
type RegistryModule = typeof import("../registry")
type Messages = typeof import("../../workspace-intelligence/sub-chat-messages")

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** A promise the test resolves to let a gated fake engine continue. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

function collect() {
  const events: RunViewerEvent[] = []
  let completed = false
  return {
    events,
    get completed() {
      return completed
    },
    viewer: {
      next: (event: RunViewerEvent) => {
        events.push(event)
      },
      complete: () => {
        completed = true
      },
    },
    seqs: () => events.filter((e) => e.type === "event").map((e) => (e as { seq: number }).seq),
    types: () =>
      events.filter((e) => e.type === "event").map((e) => (e as { event: UIMessageChunk }).event.type),
  }
}

describe.skipIf(!process.versions.electron)("RunRegistry (durable runs, fake engine)", () => {
  let profileRoot: string
  let db: Db
  let registryModule: RegistryModule
  let messages: Messages
  let registry: RunRegistry
  let counter = 0
  const subChatId = "sub-chat-1"
  const chatId = "chat-1"

  const userMessage = (id: string, text: string) => ({ id, role: "user" as const, parts: [{ type: "text", text }] })

  const spec = (overrides: Partial<StartRunSpec> & { engine: StartRunSpec["engine"] }): StartRunSpec => {
    counter += 1
    const clientMessageId = overrides.clientMessageId ?? `msg-${counter}`
    return {
      clientMessageId,
      subChatId,
      chatId,
      target: "workspace",
      provider: "claude-code",
      input: { prompt: `prompt ${counter}`, cwd: "/tmp/project", mode: "agent" },
      userMessage: userMessage(clientMessageId, `prompt ${counter}`),
      ...overrides,
    }
  }

  const readRun = (runId: string) =>
    db.getSqlite().prepare("SELECT * FROM runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined
  const readEvents = (runId: string) =>
    (
      db.getSqlite().prepare("SELECT seq, type, payload FROM run_events WHERE run_id = ? ORDER BY seq").all(runId) as Array<{
        seq: number
        type: string
        payload: string
      }>
    ).map((row) => ({ seq: row.seq, type: row.type, chunk: JSON.parse(row.payload) as UIMessageChunk }))
  const readSubChat = () =>
    db.getSqlite().prepare("SELECT messages, stream_id FROM sub_chats WHERE id = ?").get(subChatId) as {
      messages: string
      stream_id: string | null
    }
  const transcript = () => JSON.parse(readSubChat().messages) as Array<{ id: string; role: string; parts: any[] }>

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-runs-registry-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    registryModule = await import("../registry")
    messages = await import("../../workspace-intelligence/sub-chat-messages")

    const now = new Date()
    db.getDatabase().insert(db.projects).values({ id: "project-1", name: "P", path: "/tmp/project", createdAt: now, updatedAt: now }).run()
    db.getDatabase().insert(db.chats).values({ id: chatId, name: "C", projectId: "project-1", createdAt: now, updatedAt: now }).run()
    db.getDatabase()
      .insert(db.subChats)
      .values({ id: subChatId, name: "S", chatId, messages: "[]", createdAt: now, updatedAt: now })
      .run()
  })

  afterAll(() => {
    db.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    registry = new registryModule.RunRegistry({ log: () => {} })
    db.getSqlite().prepare("UPDATE sub_chats SET messages = '[]', message_revision = 0, stream_id = NULL WHERE id = ?").run(subChatId)
    db.getSqlite().prepare("DELETE FROM runs").run()
  })

  it("records the provider-resolved model id beside the requested alias for audit", async () => {
    const g = gate()
    const run = registry.start({
      clientMessageId: "resolved-model", subChatId, chatId, target: "workspace", provider: "claude-code",
      input: { prompt: "p", model: "opus" }, userMessage: null,
      engine: async (context) => {
        context.recordResolvedModel?.("claude-opus-5-5")
        context.recordResolvedModel?.("claude-opus-5-5")
        await g.opened
        return { status: "completed" }
      },
    })
    expect(readRun(run.runId)?.resolved_model).toBeNull()
    await tick()
    expect(readRun(run.runId)?.resolved_model).toBe("claude-opus-5-5")
    expect(registry.get(run.runId)?.resolvedModel).toBe("claude-opus-5-5")
    g.open()
    const finished = await registry.whenFinished(run.runId)
    expect(finished).toMatchObject({ status: "completed", resolvedModel: "claude-opus-5-5" })
    expect(JSON.parse(String(readRun(run.runId)?.input_json)).input.model).toBe("opus")
    expect(readRun(run.runId)?.resolved_model).toBe("claude-opus-5-5")
  })

  it("records the provider session as soon as the engine knows it, and lists a sub-chat's sessions by user message", async () => {
    const g = gate()
    const run = registry.start({
      clientMessageId: "early-session", subChatId, chatId, target: "workspace", provider: "kimi",
      input: { prompt: "p" }, userMessage: userMessage("early-session", "p"),
      engine: async (context) => {
        context.recordProviderSessionId?.("session_today")
        await g.opened
        // Interrupted before any answer: the outcome names no session.
        return { status: "cancelled" }
      },
    })
    await tick()
    // Durable while the turn is still running.
    expect(readRun(run.runId)?.provider_session_id).toBe("session_today")
    expect(registry.get(run.runId)?.providerSessionId).toBe("session_today")
    g.open()
    expect(await registry.whenFinished(run.runId)).toMatchObject({ status: "cancelled", providerSessionId: "session_today" })
    expect(readRun(run.runId)?.provider_session_id).toBe("session_today")

    const other = registry.start({
      clientMessageId: "claude-turn", subChatId, chatId, target: "workspace", provider: "claude-code",
      input: { prompt: "q" }, userMessage: userMessage("claude-turn", "q"),
      engine: async () => ({ status: "completed", providerSessionId: "claude-session" }),
    })
    await registry.whenFinished(other.runId)
    expect([...registry.providerSessions(subChatId, "kimi")]).toEqual([["early-session", "session_today"]])
    expect([...registry.providerSessions(subChatId, "claude-code")]).toEqual([["claude-turn", "claude-session"]])
    expect(registry.providerSessions("another-sub-chat", "kimi").size).toBe(0)
  })

  it("notifies other viewers after durable acceptance and completion using metadata only", async () => {
    const { getRuntime } = await import("../../../runtime")
    const notices: unknown[] = []
    const stop = getRuntime().events.subscribe(event => {
      if (event.channel === "runs:changed") notices.push(event.payload)
    })
    const g = gate()
    try {
      const input: StartRunSpec = { clientMessageId: "external-viewer", subChatId, chatId, target: "workspace", provider: "codex", input: { prompt: "private probe text" }, userMessage: null, engine: async () => { await g.opened; return { status: "completed" } } }
      const run = registry.start(input)
      expect(readRun(run.runId)?.status).toBe("accepted")
      registry.start(input)
      expect(notices).toEqual([{
        runId: run.runId, subChatId, chatId, target: "workspace", status: "accepted", at: expect.any(Number),
      }])
      g.open()
      await registry.whenFinished(run.runId)
      // Every committed status is announced (task execution status needs
      // "running"): accepted → running → completed.
      expect(notices.map(notice => (notice as { status: string }).status)).toEqual(["accepted", "running", "completed"])
      expect(notices[2]).toEqual({ runId: run.runId, subChatId, chatId, target: "workspace", status: "completed", at: expect.any(Number) })
      expect(JSON.stringify(notices)).not.toContain("prompt")
    } finally { g.open(); stop() }
  })

  it("looks up an accepted invocation and reads an isolated immutable input snapshot", async () => {
    const g = gate()
    const started = registry.start({
      clientMessageId: "managed-invocation",
      subChatId, chatId, target: "subagent", provider: "codex",
      userMessage: null,
      input: { prompt: "child", selection: { provider: "codex", model: "exact/model/high" } },
      engine: async () => { await g.opened; return { status: "completed" } },
    })
    expect(registry.findByClientMessageId(subChatId, "managed-invocation")?.id).toBe(started.runId)
    expect(registry.findByClientMessageId("other-subchat", "managed-invocation")).toBeNull()
    const snapshot = registry.getInput(started.runId)!
    expect(snapshot.selection).toEqual({ provider: "codex", model: "exact/model/high" })
    ;(snapshot.selection as Record<string, unknown>).model = "mutated"
    expect(registry.getInput(started.runId)?.selection).toEqual({ provider: "codex", model: "exact/model/high" })
    expect(registry.getInput("missing")).toBeNull()
    g.open()
    await registry.whenFinished(started.runId)
  })

  it("persists the user message and the accepted run before the engine runs, then completes", async () => {
    const g = gate()
    const seenByEngine: { status: unknown; transcriptIds: string[]; userMessageId: string | null } = {
      status: null,
      transcriptIds: [],
      userMessageId: null,
    }
    const engine = vi.fn(async (run: RunEngineContext): Promise<RunOutcome> => {
      seenByEngine.status = readRun(run.runId)?.status
      seenByEngine.transcriptIds = transcript().map((m) => m.id)
      seenByEngine.userMessageId = run.userMessage?.id ?? null
      await g.opened
      run.sink.emit({ type: "text-start", id: "t1" })
      run.sink.emit({ type: "text-delta", id: "t1", delta: "hello" })
      run.sink.emit({ type: "text-end", id: "t1" })
      messages.appendSubChatMessages(db.getSqlite(), {
        subChatId,
        messages: [{ id: "assistant-1", role: "assistant", parts: [{ type: "text", text: "hello" }] }],
        streamId: null,
      })
      return { status: "completed", providerSessionId: "sess-1", finishChunk: { type: "finish", messageMetadata: { sessionId: "sess-1" } } }
    })

    const started = registry.start(spec({ clientMessageId: "m1", engine }))
    expect(started).toEqual({ runId: expect.any(String), status: "accepted", lastSeq: 0, deduplicated: false })

    // Durable acceptance, synchronously, before the engine was even invoked.
    expect(engine).not.toHaveBeenCalled()
    const row = readRun(started.runId)!
    expect(row.status).toBe("accepted")
    expect(row.client_message_id).toBe("m1")
    expect(row.owner_epoch).toBe(0)
    expect(JSON.parse(row.input_json as string)).toEqual({ runtimeKind: "test", input: { prompt: "prompt 1", cwd: "/tmp/project", mode: "agent" } })
    expect(transcript().map((m) => m.id)).toEqual(["m1"])
    expect(readSubChat().stream_id).toBe(started.runId)
    expect(registry.isActive(subChatId)).toBe(true)

    await tick()
    expect(engine).toHaveBeenCalledTimes(1)
    expect(seenByEngine).toEqual({ status: "running", transcriptIds: ["m1"], userMessageId: "m1" })

    const view = collect()
    registry.attach(started.runId, 0, view.viewer)
    expect(view.events[0]).toMatchObject({ type: "snapshot", run: { id: started.runId, status: "running" }, messageRevision: 1 })

    g.open()
    const finished = await registry.whenFinished(started.runId)
    expect(finished.status).toBe("completed")
    expect(finished.providerSessionId).toBe("sess-1")
    expect(readRun(started.runId)).toMatchObject({ status: "completed", provider_session_id: "sess-1", error_text: null })
    expect((readRun(started.runId)!.finished_at as number) > 0).toBe(true)
    expect(readSubChat().stream_id).toBeNull()
    expect(registry.isActive(subChatId)).toBe(false)

    expect(view.types()).toEqual(["text-start", "text-delta", "text-end", "finish"])
    expect(view.seqs()).toEqual([1, 2, 3, 4])
    expect(view.completed).toBe(true)
    const persisted = readEvents(started.runId)
    expect(persisted.map((e) => e.type)).toEqual(["text-start", "text-delta", "text-end", "finish"])
    expect(persisted[3].chunk).toEqual({ type: "finish", messageMetadata: { sessionId: "sess-1" } })
    expect(readRun(started.runId)!.last_seq).toBe(4)
  })

  it("message state and terminal status are persisted before the finish event is delivered", async () => {
    const engine = async (run: RunEngineContext): Promise<RunOutcome> => {
      run.sink.emit({ type: "text-start", id: "t" })
      messages.appendSubChatMessages(db.getSqlite(), {
        subChatId,
        messages: [{ id: "assistant-2", role: "assistant", parts: [{ type: "text", text: "done" }] }],
        streamId: null,
      })
      return { status: "completed" }
    }
    const started = registry.start(spec({ clientMessageId: "m-finish", engine }))
    let atFinish: { status: unknown; ids: string[]; streamId: string | null } | null = null
    registry.attach(started.runId, 0, {
      next: (event) => {
        if (event.type === "event" && event.event.type === "finish") {
          atFinish = { status: readRun(started.runId)?.status, ids: transcript().map((m) => m.id), streamId: readSubChat().stream_id }
        }
      },
      complete: () => {},
    })
    await registry.whenFinished(started.runId)
    expect(atFinish).toEqual({ status: "completed", ids: ["m-finish", "assistant-2"], streamId: null })
  })

  it("same client message id + same payload returns the same run; the engine runs once", async () => {
    const g = gate()
    const engine = vi.fn(async (): Promise<RunOutcome> => {
      await g.opened
      return { status: "completed" }
    })
    // The same submission three times: identical id, payload and user message.
    const submission = { clientMessageId: "dup", input: { prompt: "same", cwd: "/tmp/project", mode: "agent" }, userMessage: userMessage("dup", "same") }
    const first = registry.start(spec({ ...submission, engine }))
    await tick()
    const retryWhileRunning = registry.start(spec({ ...submission, engine }))
    expect(retryWhileRunning).toEqual({ runId: first.runId, status: "running", lastSeq: 0, deduplicated: true })
    g.open()
    await registry.whenFinished(first.runId)
    const retryAfterFinish = registry.start(spec({ ...submission, engine }))
    expect(retryAfterFinish).toEqual({ runId: first.runId, status: "completed", lastSeq: 1, deduplicated: true })

    expect(engine).toHaveBeenCalledTimes(1)
    expect(transcript().filter((m) => m.role === "user")).toHaveLength(1)
    expect(db.getSqlite().prepare("SELECT COUNT(*) AS c FROM runs").get()).toEqual({ c: 1 })
  })

  it("same client message id + changed payload is a CONFLICT", async () => {
    const engine = vi.fn(async (): Promise<RunOutcome> => ({ status: "completed" }))
    const first = registry.start(spec({ clientMessageId: "conflict", engine }))
    await registry.whenFinished(first.runId)
    let error: unknown
    try {
      registry.start(spec({ clientMessageId: "conflict", engine, input: { prompt: "something else", cwd: "/tmp/project", mode: "agent" } }))
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(TRPCError)
    expect((error as TRPCError).code).toBe("CONFLICT")
    expect(engine).toHaveBeenCalledTimes(1)
    expect(db.getSqlite().prepare("SELECT COUNT(*) AS c FROM runs").get()).toEqual({ c: 1 })
    expect(transcript().filter((m) => m.role === "user")).toHaveLength(1)
  })

  it("a resend of the transcript's trailing user message reuses it instead of appending a second one", async () => {
    db.getSqlite()
      .prepare("UPDATE sub_chats SET messages = ? WHERE id = ?")
      .run(JSON.stringify([userMessage("earlier", "retry me")]), subChatId)
    let seen: string | null = null
    const engine = async (run: RunEngineContext): Promise<RunOutcome> => {
      seen = run.userMessage?.id ?? null
      return { status: "completed" }
    }
    const started = registry.start(spec({ clientMessageId: "fresh-id", engine, userMessage: userMessage("fresh-id", "retry me") }))
    await registry.whenFinished(started.runId)
    expect(seen).toBe("earlier")
    expect(transcript().map((m) => m.id)).toEqual(["earlier"])
  })

  it("attach(afterSeq) replays exactly the missing events, then live ones, deduplicated by seq", async () => {
    const steps = [gate(), gate(), gate()]
    const emitted: string[] = []
    const engine = async (run: RunEngineContext): Promise<RunOutcome> => {
      const emit = (chunk: UIMessageChunk) => {
        emitted.push(chunk.type)
        run.sink.emit(chunk)
      }
      emit({ type: "start" })
      emit({ type: "tool-input-start", toolCallId: "c1", toolName: "Read" })
      await steps[0].opened
      emit({ type: "tool-input-available", toolCallId: "c1", toolName: "Read", input: { file_path: "a" } })
      await steps[1].opened
      emit({ type: "tool-output-available", toolCallId: "c1", output: "ok" })
      await steps[2].opened
      return { status: "completed" }
    }
    const started = registry.start(spec({ engine }))
    await tick()

    const early = collect()
    const earlyAttachment = registry.attach(started.runId, 0, early.viewer)
    expect(early.seqs()).toEqual([1, 2])
    earlyAttachment.detach()

    steps[0].open()
    await tick()
    expect(early.seqs()).toEqual([1, 2]) // detached: nothing more

    const late = collect()
    registry.attach(started.runId, 2, late.viewer)
    expect(late.events[0].type).toBe("snapshot")
    expect(late.seqs()).toEqual([3])
    expect(late.types()).toEqual(["tool-input-available"])

    steps[1].open()
    await tick()
    expect(late.seqs()).toEqual([3, 4])
    steps[2].open()
    await registry.whenFinished(started.runId)
    expect(late.seqs()).toEqual([3, 4, 5])
    expect(late.types()).toEqual(["tool-input-available", "tool-output-available", "finish"])
    expect(late.completed).toBe(true)

    // A viewer of a finished run gets the persisted tail and completes immediately.
    const after = collect()
    registry.attach(started.runId, 3, after.viewer)
    expect(after.seqs()).toEqual([4, 5])
    expect(after.completed).toBe(true)
    // A cursor ahead of the stream replays nothing but still completes.
    const ahead = collect()
    registry.attach(started.runId, 99, ahead.viewer)
    expect(ahead.seqs()).toEqual([])
    expect(ahead.completed).toBe(true)
  })

  it("attach on an unknown run is NOT_FOUND", () => {
    expect(() => registry.attach("nope", 0, collect().viewer)).toThrowError(TRPCError)
  })

  it("a viewer unsubscribing never aborts the engine", async () => {
    const g = gate()
    let signal: AbortSignal | null = null
    const engine = async (run: RunEngineContext): Promise<RunOutcome> => {
      signal = run.signal
      run.sink.emit({ type: "start" })
      await g.opened
      run.sink.emit({ type: "finish-step" })
      return { status: "completed" }
    }
    const started = registry.start(spec({ engine }))
    await tick()
    const view = collect()
    const attachment = registry.attach(started.runId, 0, view.viewer)
    expect(view.seqs()).toEqual([1])
    attachment.detach()
    await tick()
    expect(signal!.aborted).toBe(false)
    expect(registry.isActive(subChatId)).toBe(true)
    g.open()
    const finished = await registry.whenFinished(started.runId)
    expect(finished.status).toBe("completed")
    expect(view.completed).toBe(false) // detached viewers are not completed
    expect(readEvents(started.runId).map((e) => e.type)).toEqual(["start", "finish-step", "finish"])
  })

  it("fans out in durable sequence order when the first viewer cancels and the abort listener emits synchronously", async () => {
    let engineContext!: RunEngineContext
    const trace: string[] = []
    let terminalEmitAccepted: boolean | undefined
    const started = registry.start(spec({ engine: async (run) => {
      engineContext = run
      run.signal.addEventListener("abort", () => {
        run.sink.emit({ type: "error", errorText: "fixture abort cleanup" })
      }, { once: true })
      run.sink.emit({ type: "start" })
      return { status: run.signal.aborted ? "cancelled" : "completed" }
    } }))
    const first = collect()
    const second = collect()
    registry.attach(started.runId, 0, {
      next: event => {
        first.viewer.next(event)
        if (event.type !== "event") return
        trace.push(`first:${event.seq}`)
        if (event.seq === 1) registry.cancel(started.runId, "fixture first viewer")
        if (event.event.type === "finish") terminalEmitAccepted = engineContext.sink.emit({ type: "start-step" })
      }, complete: () => { trace.push("first:complete"); first.viewer.complete() },
    })
    registry.attach(started.runId, 0, {
      next: event => {
        second.viewer.next(event)
        if (event.type === "event") trace.push(`second:${event.seq}`)
      }, complete: () => { trace.push("second:complete"); second.viewer.complete() },
    })
    const finished = await registry.whenFinished(started.runId)
    expect(finished.status).toBe("cancelled")
    expect(readEvents(started.runId).map(event => event.seq)).toEqual([1, 2, 3])
    expect(first.seqs()).toEqual([1, 2, 3])
    expect(second.seqs()).toEqual([1, 2, 3])
    expect(first.completed).toBe(true)
    expect(second.completed).toBe(true)
    expect(terminalEmitAccepted).toBe(false)
    expect(trace).toEqual([
      "first:1", "second:1", "first:2", "second:2", "first:3", "second:3", "first:complete", "second:complete",
    ])
    const replay = collect()
    registry.attach(started.runId, 0, replay.viewer)
    expect(second.seqs()).toEqual(replay.seqs())
  })

  it("does not let a live abort event overtake the remaining rows while a viewer replays", async () => {
    const done = gate()
    let engineContext!: RunEngineContext
    const started = registry.start(spec({ engine: async run => {
      engineContext = run
      run.signal.addEventListener("abort", () => {
        run.sink.emit({ type: "error", errorText: "fixture abort during replay" })
      }, { once: true })
      run.sink.emit({ type: "start" })
      run.sink.emit({ type: "start-step" })
      await done.opened
      return { status: run.signal.aborted ? "cancelled" : "completed" }
    } }))
    await tick()
    const view = collect()
    registry.attach(started.runId, 0, {
      next: event => {
        view.viewer.next(event)
        if (event.type === "event" && event.seq === 1) registry.cancel(started.runId, "fixture replay cancellation")
        if (event.type === "event" && event.seq === 2) engineContext.sink.emit({ type: "start-step" })
        // This event arrives while the queued live tail drains. Admission
        // must remain behind that tail, rather than skipping its seq4.
        if (event.type === "event" && event.seq === 3) engineContext.sink.emit({ type: "text-end", id: "fixture" })
      }, complete: view.viewer.complete,
    })
    done.open()
    await registry.whenFinished(started.runId)
    expect(readEvents(started.runId).map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(view.seqs()).toEqual([1, 2, 3, 4, 5, 6])
    expect(view.completed).toBe(true)
  })

  it("cancel aborts the engine, which saves its partial parts; the run ends cancelled", async () => {
    const engine = async (run: RunEngineContext): Promise<RunOutcome> => {
      run.sink.emit({ type: "text-start", id: "t" })
      run.sink.emit({ type: "text-delta", id: "t", delta: "partial " })
      await new Promise<void>((resolve) => run.signal.addEventListener("abort", () => resolve(), { once: true }))
      // today's save-on-abort path
      messages.appendSubChatMessages(db.getSqlite(), {
        subChatId,
        messages: [{ id: "partial-assistant", role: "assistant", parts: [{ type: "text", text: "partial " }] }],
        streamId: null,
      })
      return { status: "cancelled" }
    }
    const started = registry.start(spec({ engine }))
    await tick()
    const view = collect()
    registry.attach(started.runId, 0, view.viewer)
    expect(registry.cancel(started.runId)).toBe(true)
    const finished = await registry.whenFinished(started.runId)
    expect(finished.status).toBe("cancelled")
    expect(readRun(started.runId)).toMatchObject({ status: "cancelled", error_text: "Cancelled" })
    expect(transcript().map((m) => m.id)).toEqual([expect.any(String), "partial-assistant"])
    expect(view.types()).toEqual(["text-start", "text-delta", "finish"])
    expect(view.completed).toBe(true)
    expect(registry.cancel(started.runId)).toBe(false) // already finished
    expect(registry.cancelActiveForSubChat(subChatId)).toBe(false)
  })

  it("a newer run for the same sub-chat supersedes the older one (today's semantics)", async () => {
    const gA = gate()
    const gB = gate()
    const ctxs: RunEngineContext[] = []
    const engineA = async (run: RunEngineContext): Promise<RunOutcome> => {
      ctxs.push(run)
      await Promise.race([gA.opened, new Promise<void>((resolve) => run.signal.addEventListener("abort", () => resolve(), { once: true }))])
      return { status: run.signal.aborted ? "cancelled" : "completed" }
    }
    const engineB = async (run: RunEngineContext): Promise<RunOutcome> => {
      ctxs.push(run)
      await gB.opened
      return { status: "completed" }
    }
    const a = registry.start(spec({ engine: engineA }))
    await tick()
    expect(ctxs[0].isAuthoritative()).toBe(true)

    const b = registry.start(spec({ engine: engineB }))
    expect(b.runId).not.toBe(a.runId)
    expect(ctxs[0].signal.aborted).toBe(true)
    expect(ctxs[0].isAuthoritative()).toBe(false)
    expect(registry.activeForSubChat(subChatId)?.id).toBe(b.runId)
    const finishedA = await registry.whenFinished(a.runId)
    expect(finishedA.status).toBe("cancelled")
    expect(finishedA.errorText).toBe("Superseded by a newer message")

    await tick()
    expect(ctxs[1].isAuthoritative()).toBe(true)
    expect(registry.isActive(subChatId)).toBe(true)
    // The superseded run's end did not release the newer run's slot or stream pointer.
    expect(readSubChat().stream_id).toBe(b.runId)
    expect(registry.listActive({ provider: "claude-code" }).map((r) => r.id)).toEqual([b.runId])
    gB.open()
    await registry.whenFinished(b.runId)
    expect(registry.isActive(subChatId)).toBe(false)
    expect(readSubChat().stream_id).toBeNull()
  })

  it("a stop marked for the run before is not carried into the next run on the sub-chat", async () => {
    const { hasCancelIntent, markCancelIntent } = await import("../cancel-intent")
    const first = registry.start(spec({ engine: async () => ({ status: "completed" }) }))
    await registry.whenFinished(first.runId)
    markCancelIntent(subChatId)
    expect(hasCancelIntent(subChatId)).toBe(true)
    const g = gate()
    const second = registry.start(spec({ engine: async () => { await g.opened; return { status: "completed" } } }))
    // A crash of this run within the window must not read as the stop that preceded it.
    expect(hasCancelIntent(subChatId)).toBe(false)
    g.open()
    await registry.whenFinished(second.runId)
  })

  it("cancelAll aborts every active run of a provider", async () => {
    const engine = async (run: RunEngineContext): Promise<RunOutcome> => {
      await new Promise<void>((resolve) => run.signal.addEventListener("abort", () => resolve(), { once: true }))
      return { status: "cancelled" }
    }
    const started = registry.start(spec({ engine }))
    await tick()
    expect(registry.hasActive("claude-code")).toBe(true)
    expect(registry.cancelAll("Runtime shutting down", "codex")).toBe(0)
    expect(registry.cancelAll("Runtime shutting down", "claude-code")).toBe(1)
    const finished = await registry.whenFinished(started.runId)
    expect(finished).toMatchObject({ status: "cancelled", errorText: "Runtime shutting down" })
    expect(registry.hasActive()).toBe(false)
  })

  it("an engine that throws ends the run failed with an error event", async () => {
    const engine = async (): Promise<RunOutcome> => {
      throw new Error("boom")
    }
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const started = registry.start(spec({ engine }))
      const view = collect()
      registry.attach(started.runId, 0, view.viewer)
      const finished = await registry.whenFinished(started.runId)
      expect(finished).toMatchObject({ status: "failed", errorText: "boom" })
      expect(view.types()).toEqual(["error", "finish"])
    } finally {
      errors.mockRestore()
    }
  })

  it.each(["append", "watermark"])("never delivers a timer-flushed event whose SQLite %s failed, even after storage recovers", async (failure) => {
    const sqlite = db.getSqlite()
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
    const timed = new registryModule.RunRegistry({ log: () => {}, flushIntervalMs: 10 })
    const proceed = gate()
    let cleanupRan = false
    let aborted = false
    const started = timed.start(spec({
      engine: async (run) => {
        try {
          run.sink.emit({ type: "text-start", id: "reject-once" })
          sqlite.exec(failure === "append"
            ? `CREATE TEMP TRIGGER reject_one_run_append BEFORE INSERT ON run_events
                WHEN NEW.run_id = '${run.runId}' AND NEW.type = 'text-delta'
                BEGIN SELECT RAISE(ABORT, 'injected append failure'); END`
            : `CREATE TEMP TRIGGER reject_one_run_append BEFORE UPDATE OF last_seq ON runs
                WHEN NEW.id = '${run.runId}' AND NEW.last_seq = 2
                BEGIN SELECT RAISE(ABORT, 'injected watermark failure'); END`)
          run.sink.emit({ type: "text-delta", id: "reject-once", delta: "must be durable before delivery" })
          await proceed.opened
          aborted = run.signal.aborted
          run.sink.emit({ type: "text-end", id: "reject-once" })
          return { status: "completed" }
        } finally { cleanupRan = true }
      },
    }))
    const view = collect()
    timed.attach(started.runId, 0, view.viewer)
    try {
      await vi.waitFor(() => expect(warnings).toHaveBeenCalled())
      // The failing transaction changes neither the durable watermark nor
      // the events. Removing this trigger simulates storage recovery.
      expect(readRun(started.runId)?.last_seq).toBe(1)
      sqlite.exec("DROP TRIGGER reject_one_run_append")
      proceed.open()
      const finished = await timed.whenFinished(started.runId)
      expect(view.seqs()).toEqual(readEvents(started.runId).map(event => event.seq))
      expect(view.types()).not.toContain("text-delta")
      expect(aborted).toBe(true)
      expect(cleanupRan).toBe(true)
      expect(finished.status).not.toBe("completed")
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS reject_one_run_append")
      proceed.open()
      warnings.mockRestore()
    }
  })

  it("does not publish completed status when the terminal event transaction fails", async () => {
    const sqlite = db.getSqlite()
    const Sqlite = (await import("better-sqlite3")).default
    const observer = new Sqlite(sqlite.name, { readonly: true })
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
    const started = registry.start(spec({
      engine: async (run) => {
        run.sink.emit({ type: "start" })
        // Reject a successful terminal event, but let a subsequent uncertain
        // terminal transaction succeed. This is a real SQLite rollback.
        sqlite.exec(`CREATE TEMP TRIGGER reject_completed_finish BEFORE INSERT ON run_events
          WHEN NEW.run_id = '${run.runId}' AND NEW.type = 'finish'
            AND (SELECT status FROM runs WHERE id = NEW.run_id) = 'completed'
          BEGIN SELECT RAISE(ABORT, 'injected terminal failure'); END`)
        return { status: "completed" }
      },
    }))
    const view = collect()
    const atDelivery: Array<{ seq: number; status: string; lastSeq: number }> = []
    registry.attach(started.runId, 0, {
      next: event => {
        view.viewer.next(event)
        if (event.type !== "event") return
        // An independent SQLite connection cannot see the writer's pending
        // transaction. Every delivered event and terminal status must already
        // be committed and visible here, including the uncertain retry.
        const row = observer.prepare("SELECT status, last_seq FROM runs WHERE id = ?").get(started.runId) as { status: string; last_seq: number }
        const durable = observer.prepare("SELECT 1 FROM run_events WHERE run_id = ? AND seq = ?").get(started.runId, event.seq)
        if (durable) atDelivery.push({ seq: event.seq, status: row.status, lastSeq: row.last_seq })
      }, complete: view.viewer.complete,
    })
    try {
      const finished = await registry.whenFinished(started.runId)
      expect(finished.status).toBe("uncertain")
      expect(readRun(started.runId)?.status).toBe("uncertain")
      expect(view.seqs()).toEqual(readEvents(started.runId).map(event => event.seq))
      expect(view.types()).toEqual(["start", "error", "finish"])
      expect(atDelivery).toEqual([
        { seq: 1, status: "running", lastSeq: 1 },
        { seq: 2, status: "uncertain", lastSeq: 3 },
        { seq: 3, status: "uncertain", lastSeq: 3 },
      ])
      expect(view.completed).toBe(true)
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS reject_completed_finish")
      observer.close()
      warnings.mockRestore()
    }
  })

  it("does not invoke the provider if persisting running status fails", async () => {
    const sqlite = db.getSqlite()
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
    const engine = vi.fn(async (): Promise<RunOutcome> => ({ status: "completed" }))
    sqlite.exec(`CREATE TEMP TRIGGER reject_running_status BEFORE UPDATE OF status ON runs
      WHEN NEW.status = 'running'
      BEGIN SELECT RAISE(ABORT, 'injected running update failure'); END`)
    try {
      const started = registry.start(spec({ engine }))
      const finished = await registry.whenFinished(started.runId)
      expect(engine).not.toHaveBeenCalled()
      expect(finished.status).not.toBe("completed")
      expect(readRun(started.runId)?.status).not.toBe("completed")
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS reject_running_status")
      warnings.mockRestore()
    }
  })

  it("cleans up after persistent storage failure and blocks new turns across registry restart until durable recovery", async () => {
    const { getRuntime } = await import("../../../runtime")
    const notices: Array<{ runId: string; status: string }> = []
    const stopNotices = getRuntime().events.subscribe(event => {
      if (event.channel === "runs:changed") notices.push(event.payload as { runId: string; status: string })
    })
    const sqlite = db.getSqlite()
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
    const timed = new registryModule.RunRegistry({ log: () => {}, flushIntervalMs: 10 })
    let cleanupRan = false
    let engineContext!: RunEngineContext
    const started = timed.start(spec({
      engine: async (run) => {
        engineContext = run
        try {
          // A simulated dispatched tool with no result forces conservative
          // uncertainty in the existing startup recovery as well.
          run.sink.emit({ type: "tool-input-available", toolCallId: "unresolved", toolName: "Bash", input: {} })
          sqlite.exec(`CREATE TEMP TRIGGER reject_all_run_appends BEFORE INSERT ON run_events
            WHEN NEW.run_id = '${run.runId}'
            BEGIN SELECT RAISE(ABORT, 'private SQL /fixture/path and CHUNK_CANARY'); END`)
          run.sink.emit({ type: "reasoning-delta", id: "never-durable", delta: "CHUNK_CANARY" })
          await new Promise<void>(resolve => run.signal.addEventListener("abort", () => resolve(), { once: true }))
          return { status: "completed" }
        } finally { cleanupRan = true }
      },
    }))
    const view = collect()
    timed.attach(started.runId, 0, view.viewer)
    try {
      const finished = await timed.whenFinished(started.runId)
      expect(finished).toMatchObject({ status: "uncertain", lastSeq: 1 })
      expect(JSON.stringify(finished)).not.toContain("CHUNK_CANARY")
      expect(JSON.stringify(finished)).not.toContain("/fixture/path")
      expect(JSON.stringify(warnings.mock.calls)).not.toContain("CHUNK_CANARY")
      expect(JSON.stringify(warnings.mock.calls)).not.toContain("/fixture/path")
      expect(cleanupRan).toBe(true)
      expect(engineContext.signal.aborted).toBe(true)
      expect(engineContext.sink.closed).toBe(true)
      expect(engineContext.sink.emit({ type: "start" })).toBe(false)
      expect(timed.listActive()).toEqual([])
      expect(timed.activeForSubChat(subChatId)).toBeNull()
      expect(view.types()).toEqual(["tool-input-available"])
      expect(view.seqs()).toEqual([1])
      expect(view.completed).toBe(true)
      expect(readEvents(started.runId).map(event => event.seq)).toEqual([1])
      expect(readRun(started.runId)).toMatchObject({ status: "running", last_seq: 1, finished_at: null })
      expect(readSubChat().stream_id).toBe(started.runId)
      // "running" committed before storage failed; no uncommitted terminal status is announced.
      expect(notices.filter(notice => notice.runId === started.runId).map(notice => notice.status)).toEqual(["accepted", "running"])
      sqlite.exec("DROP TRIGGER reject_all_run_appends")

      const restarted = new registryModule.RunRegistry({ log: () => {} })
      const nextEngine = vi.fn(async (): Promise<RunOutcome> => ({ status: "completed" }))
      const next = spec({ clientMessageId: "must-wait-for-recovery", engine: nextEngine })
      const before = { transcript: transcript(), events: readEvents(started.runId) }
      expect(() => restarted.start(next)).toThrowError(/requires durable recovery/)
      expect(nextEngine).not.toHaveBeenCalled()
      expect(transcript()).toEqual(before.transcript)
      expect(readEvents(started.runId)).toEqual(before.events)
      expect(sqlite.prepare("SELECT COUNT(*) AS c FROM runs").get()).toEqual({ c: 1 })

      const { recoverInterruptedRuns } = await import("../recovery")
      const recovery = recoverInterruptedRuns({ db: sqlite, epoch: 0, log: () => {} })
      expect(recovery).toMatchObject({ scanned: 1, uncertain: 1, failed: 0 })
      expect(readRun(started.runId)).toMatchObject({ status: "uncertain", last_seq: 3 })
      expect(readEvents(started.runId).map(event => event.seq)).toEqual([1, 2, 3])
      const accepted = restarted.start(next)
      await restarted.whenFinished(accepted.runId)
      expect(nextEngine).toHaveBeenCalledOnce()
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS reject_all_run_appends")
      stopNotices()
      warnings.mockRestore()
    }
  })

  it("keeps intentional no-database shutdown completion in memory without modifying durable state", async () => {
    let available = true
    const closing = new registryModule.RunRegistry({ log: () => {}, isDatabaseOpen: () => available })
    const done = gate()
    const started = closing.start(spec({ engine: async (run) => {
      run.sink.emit({ type: "start" })
      await done.opened
      return { status: "completed" }
    } }))
    await tick()
    const view = collect()
    closing.attach(started.runId, 0, view.viewer)
    available = false
    done.open()
    const finished = await closing.whenFinished(started.runId)
    expect(finished).toMatchObject({ status: "completed", lastSeq: 2 })
    expect(view.types()).toEqual(["start", "finish"])
    expect(view.completed).toBe(true)
    expect(readRun(started.runId)).toMatchObject({ status: "running", last_seq: 1 })
    expect(readEvents(started.runId).map(event => event.type)).toEqual(["start"])
    expect(readSubChat().stream_id).toBe(started.runId)
  })

  it("aborts a managed child through the existing Task bridge and settles both engines after a parent append failure", async () => {
    const sqlite = db.getSqlite()
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
    const timed = new registryModule.RunRegistry({ log: () => {}, flushIntervalMs: 10 })
    registryModule.setRunRegistry(timed)
    const { runManagedSubagentToText } = await import("../../project-orchestrator/subagent-bridge")
    const begin = gate()
    let parentContext!: RunEngineContext
    let parentCleaned = false
    let childCleaned = false
    const parent = timed.start(spec({ engine: async (run) => {
      parentContext = run
      try {
        run.sink.emit({ type: "start" })
        await begin.opened
        sqlite.exec(`CREATE TEMP TRIGGER reject_parent_append BEFORE INSERT ON run_events
          WHEN NEW.run_id = '${run.runId}' AND NEW.type = 'reasoning-delta'
          BEGIN SELECT RAISE(ABORT, 'injected parent append failure'); END`)
        run.sink.emit({ type: "reasoning-delta", id: "parent", delta: "not delivered" })
        await new Promise<void>(resolve => run.signal.addEventListener("abort", () => resolve(), { once: true }))
        return { status: "completed" }
      } finally { parentCleaned = true }
    } }))
    await tick()
    const task = { subagent_type: "review", description: "Fixture review", prompt: "Fixture only", idempotencyKey: "storage-abort-child" }
    const requested = { subagent_type: task.subagent_type, description: task.description, prompt: task.prompt,
      provider: null, model: null, cwd: "/tmp/project", mode: "agent", parentRunId: parent.runId }
    const child = timed.start(spec({ target: "subagent", parentRunId: parent.runId,
      clientMessageId: `task:${createHash("sha256").update(JSON.stringify([parent.runId, task.idempotencyKey])).digest("hex")}`,
      requestHash: registryModule.hashRunRequest(requested), userMessage: null,
      engine: async (run) => {
        try {
          await new Promise<void>(resolve => run.signal.addEventListener("abort", () => resolve(), { once: true }))
          return { status: run.signal.aborted ? "cancelled" : "completed" }
        } finally { childCleaned = true }
      },
    }))
    // Reattach the already admitted invocation, using the real bridge. It
    // must never invoke catalogue discovery or a real provider in this test.
    const managed = runManagedSubagentToText(task, {
      parent: { runId: parent.runId, chatId, subChatId }, provider: "claude-code",
      cwd: "/tmp/project", mode: "agent", signal: parentContext.signal,
    }).then(() => null, error => error)
    try {
      begin.open()
      const [parentFinished, childFinished, bridgeError] = await Promise.all([
        timed.whenFinished(parent.runId), timed.whenFinished(child.runId), managed,
      ])
      expect(parentFinished.status).toBe("uncertain")
      expect(childFinished.status).toBe("cancelled")
      expect(bridgeError).toBeInstanceOf(Error)
      expect(bridgeError.message).toMatch(/cancelled/)
      expect(parentCleaned).toBe(true)
      expect(childCleaned).toBe(true)
      expect(timed.listActive()).toEqual([])
      expect(readSubChat().stream_id).toBeNull()
      expect(readEvents(parent.runId).map(event => event.seq)).toEqual([1, 2, 3])
      expect(readRun(parent.runId)?.status).toBe("uncertain")
      expect(readRun(child.runId)?.status).toBe("cancelled")
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS reject_parent_append")
      begin.open()
      registryModule.setRunRegistry(null)
      warnings.mockRestore()
    }
  })

  it("coalesces consecutive text/reasoning deltas so run_events stays bounded", async () => {
    const bounded = new registryModule.RunRegistry({ log: () => {}, flushIntervalMs: 60_000, maxBufferBytes: 100 })
    const engine = async (run: RunEngineContext): Promise<RunOutcome> => {
      run.sink.emit({ type: "text-start", id: "t" })
      for (let i = 0; i < 1000; i += 1) run.sink.emit({ type: "text-delta", id: "t", delta: "x" })
      run.sink.emit({ type: "reasoning-delta", id: "r", delta: "think " })
      run.sink.emit({ type: "reasoning-delta", id: "r", delta: "more" })
      run.sink.emit({ type: "text-delta", id: "t2", delta: "tail" })
      run.sink.emit({ type: "text-end", id: "t2" })
      return { status: "completed" }
    }
    const started = bounded.start(spec({ engine }))
    const view = collect()
    bounded.attach(started.runId, 0, view.viewer)
    await bounded.whenFinished(started.runId)

    const events = readEvents(started.runId)
    const textDeltas = events.filter((e) => e.type === "text-delta" && (e.chunk as { id: string }).id === "t")
    expect(textDeltas).toHaveLength(11) // the first piece at once, then 999 bytes / 100-byte flush bound
    expect(textDeltas.map((e) => (e.chunk as { delta: string }).delta).join("")).toBe("x".repeat(1000))
    const reasoning = events.filter((e) => e.type === "reasoning-delta")
    expect(reasoning).toHaveLength(1)
    expect((reasoning[0].chunk as { delta: string }).delta).toBe("think more")
    expect(events.map((e) => e.type)).toEqual([
      "text-start",
      ...Array(11).fill("text-delta"),
      "reasoning-delta",
      "text-delta",
      "text-end",
      "finish",
    ])
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1))
    // Live viewers see exactly the persisted (coalesced) events.
    expect(view.seqs()).toEqual(events.map((e) => e.seq))
    expect(readRun(started.runId)!.last_seq).toBe(events.length)
  })

  it("flushes a buffered delta on the timer and before any non-delta chunk", async () => {
    vi.useFakeTimers()
    try {
      const timed = new registryModule.RunRegistry({ log: () => {}, flushIntervalMs: 250 })
      const g = gate()
      const engine = async (run: RunEngineContext): Promise<RunOutcome> => {
        run.sink.emit({ type: "text-delta", id: "t", delta: "a" })
        run.sink.emit({ type: "text-delta", id: "t", delta: "b" })
        run.sink.emit({ type: "text-delta", id: "t", delta: "b2" })
        await g.opened
        run.sink.emit({ type: "text-delta", id: "t", delta: "c" })
        run.sink.emit({ type: "text-end", id: "t" }) // forces the flush of "c"
        return { status: "completed" }
      }
      const started = timed.start(spec({ engine }))
      await vi.advanceTimersByTimeAsync(0)
      // The first piece of the answer does not wait for the timer.
      expect(readEvents(started.runId).map((e) => (e.chunk as { delta?: string }).delta)).toEqual(["a"])
      await vi.advanceTimersByTimeAsync(250)
      expect(readEvents(started.runId).map((e) => (e.chunk as { delta?: string }).delta)).toEqual(["a", "bb2"])
      g.open()
      await vi.advanceTimersByTimeAsync(0)
      const finished = await timed.whenFinished(started.runId)
      expect(finished.status).toBe("completed")
      expect(readEvents(started.runId).map((e) => e.type)).toEqual(["text-delta", "text-delta", "text-delta", "text-end", "finish"])
      expect(readEvents(started.runId).map((e) => (e.chunk as { delta?: string }).delta)).toEqual(["a", "bb2", "c", undefined, undefined])
    } finally {
      vi.useRealTimers()
    }
  })

  it("get() reads finished runs from the database and whenFinished resolves immediately for them", async () => {
    const engine = async (): Promise<RunOutcome> => ({ status: "completed" })
    const started = registry.start(spec({ engine }))
    await registry.whenFinished(started.runId)
    const fresh = new registryModule.RunRegistry({ log: () => {} })
    const record: RunRecord | null = fresh.get(started.runId)
    expect(record).toMatchObject({ id: started.runId, status: "completed", lastSeq: 1 })
    await expect(fresh.whenFinished(started.runId)).resolves.toMatchObject({ status: "completed" })
    expect(fresh.get("missing")).toBeNull()
    await expect(fresh.whenFinished("missing")).rejects.toBeInstanceOf(TRPCError)
  })

  it("refuses maintenance admission before persisting a user turn or launching its engine, then accepts after reopening", async () => {
    const sqlite = db.getSqlite()
    // Exact task-owned definitions from rollout/maintenance_gate.py. Keep this
    // regression self-contained so normal test runs do not depend on .unlazy.
    const guards = {
      gora_cloud_handoff_20261017_admission_insert: "CREATE TRIGGER gora_cloud_handoff_20261017_admission_insert BEFORE INSERT ON runs WHEN NEW.status IN ('accepted','running') BEGIN SELECT RAISE(ABORT, 'Gora maintenance: new runs temporarily refused'); END",
      gora_cloud_handoff_20261017_admission_update: "CREATE TRIGGER gora_cloud_handoff_20261017_admission_update BEFORE UPDATE OF status ON runs WHEN NEW.status IN ('accepted','running') BEGIN SELECT RAISE(ABORT, 'Gora maintenance: new runs temporarily refused'); END",
    }
    const readMessageState = () => sqlite.prepare(
      "SELECT messages, message_revision, stream_id, updated_at FROM sub_chats WHERE id = ?",
    ).get(subChatId)
    const before = readMessageState()
    const engine = vi.fn(async (): Promise<RunOutcome> => ({ status: "completed" }))
    const request: StartRunSpec = {
      runId: "maintenance-run",
      clientMessageId: "maintenance-user",
      subChatId,
      chatId,
      target: "workspace",
      provider: "codex",
      input: { prompt: "Bounded maintenance fixture", cwd: "/tmp/project" },
      userMessage: userMessage("maintenance-user", "Bounded maintenance fixture"),
      engine,
    }
    sqlite.transaction(() => {
      for (const sql of Object.values(guards)) sqlite.exec(sql)
    })()
    try {
      expect(() => registry.start(request)).toThrow("Gora maintenance: new runs temporarily refused")
      await tick()
      expect(engine).not.toHaveBeenCalled()
      expect(readRun("maintenance-run")).toBeUndefined()
      expect(sqlite.prepare("SELECT count(*) AS count FROM runs").get()).toEqual({ count: 0 })
      expect(sqlite.prepare("SELECT count(*) AS count FROM run_events").get()).toEqual({ count: 0 })
      expect(readMessageState()).toEqual(before)
      expect(registry.listActive()).toEqual([])
    } finally {
      sqlite.transaction(() => {
        for (const name of Object.keys(guards)) sqlite.exec(`DROP TRIGGER ${name}`)
      })()
    }
    const accepted = registry.start(request)
    expect(accepted).toMatchObject({ runId: "maintenance-run", status: "accepted", deduplicated: false })
    expect(transcript().map(message => message.id)).toEqual(["maintenance-user"])
    expect((await registry.whenFinished(accepted.runId)).status).toBe("completed")
    expect(engine).toHaveBeenCalledTimes(1)
  })

  it("closes a cancelled run itself when the engine ignores the abort", async () => {
    const stuck = new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 20, stallTimeoutMs: 0 })
    const never = new Promise<RunOutcome>(() => {})
    const run = stuck.start(spec({ engine: async () => never }))
    await tick()
    expect(stuck.cancel(run.runId, "Cancelled by user")).toBe(true)
    expect(stuck.listActive().map(r => r.id)).toContain(run.runId)
    const finished = await stuck.whenFinished(run.runId)
    expect(finished.status).toBe("cancelled")
    expect(finished.errorText).toContain("did not stop")
    expect(stuck.listActive()).toEqual([])
    expect(readRun(run.runId)?.status).toBe("cancelled")
    expect(readSubChat().stream_id).toBeNull()
  })

  it("lets the owner of the transcript save the partial answer before it closes a run whose engine ignores the abort", async () => {
    const stuck = new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 20, stallTimeoutMs: 0 })
    const never = new Promise<RunOutcome>(() => {})
    const order: string[] = []
    const viewer = collect()
    const run = stuck.start(spec({
      engine: async (context) => {
        context.sink.emit({ type: "text-delta", id: "t", delta: "partial" } as UIMessageChunk)
        return never
      },
      salvage: async () => {
        // The buffered delta is in run_events by now; the run is not closed yet.
        order.push(`events:${readEvents(run.runId).map((event) => event.type).join(",")}`)
        order.push(`status:${readRun(run.runId)?.status}`)
        await tick()
      },
    }))
    stuck.attach(run.runId, 0, viewer.viewer)
    await tick()
    stuck.cancel(run.runId, "Superseded by a newer message")
    const finished = await stuck.whenFinished(run.runId)
    expect(order).toEqual(["events:text-delta", "status:running"])
    expect(finished.status).toBe("cancelled")
    expect(viewer.types()).toEqual(["text-delta", "finish"])

    // A salvage that throws still closes the run; an engine that returns is never salvaged.
    const throwing = stuck.start(spec({ engine: async () => never, salvage: () => { throw new Error("no transcript") } }))
    await tick()
    stuck.cancel(throwing.runId)
    expect((await stuck.whenFinished(throwing.runId)).status).toBe("cancelled")
    const salvage = vi.fn()
    const polite = stuck.start(spec({
      engine: async (context) => {
        await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true }))
        return { status: "cancelled" }
      },
      salvage,
    }))
    await tick()
    stuck.cancel(polite.runId)
    await stuck.whenFinished(polite.runId)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(salvage).not.toHaveBeenCalled()
  })

  it("fail() ends a wedged run as failed even if the engine later reports cancellation", async () => {
    const reg = new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 1_000, stallTimeoutMs: 0 })
    const run = reg.start(spec({
      engine: async (context) => {
        await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true }))
        return { status: "cancelled" }
      },
    }))
    await tick()
    expect(reg.fail(run.runId, "Codex engine process exited (SIGTERM)")).toBe(true)
    const finished = await reg.whenFinished(run.runId)
    expect(finished.status).toBe("failed")
    expect(readRun(run.runId)?.status).toBe("failed")
  })

  it("cancel() marks the stop as requested before the engine is told, so a process that dies of it is a cancel", async () => {
    const { hasCancelIntent, clearCancelIntent } = await import("../cancel-intent")
    const reg = new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 1_000, stallTimeoutMs: 0 })
    let intentWhenAborted: boolean | null = null
    let subChatId = ""
    const run = reg.start(spec({
      engine: async (context) => {
        subChatId = context.subChatId
        await new Promise<void>(resolve => context.signal.addEventListener("abort", () => { intentWhenAborted = hasCancelIntent(context.subChatId); resolve() }, { once: true }))
        return { status: "cancelled" }
      },
    }))
    await tick()
    clearCancelIntent(subChatId)
    expect(hasCancelIntent(subChatId)).toBe(false)
    reg.cancel(run.runId, "Interrupted by a follow-up")
    expect((await reg.whenFinished(run.runId)).status).toBe("cancelled")
    expect(intentWhenAborted).toBe(true)
    clearCancelIntent(subChatId)
  })

  it("the stall watchdog fails a silent run but spares a parent whose child is active", async () => {
    let now = 1_000_000
    const reg = new registryModule.RunRegistry({
      log: () => {}, now: () => now, cancelGraceMs: 10, stallTimeoutMs: 60_000, watchdogIntervalMs: 3_600_000,
    })
    const never = () => new Promise<RunOutcome>(() => {})
    let childContext: RunEngineContext | null = null
    const parent = reg.start(spec({ engine: async () => never() }))
    await tick()
    const child = reg.start(spec({
      target: "subagent", parentRunId: parent.runId, userMessage: null,
      engine: async (context) => { childContext = context; return never() },
    }))
    const lonely = reg.start(spec({ target: "subagent", userMessage: null, engine: async () => never() }))
    await tick()
    now += 59_000
    childContext!.sink.emit({ type: "text-delta", id: "t", delta: "working" } as UIMessageChunk)
    now += 2_000
    expect(reg.sweepStalled()).toBe(1)
    const failed = await reg.whenFinished(lonely.runId)
    expect(failed.status).toBe("failed")
    expect(failed.errorText).toContain("Stalled")
    expect(reg.listActive().map(r => r.id).sort()).toEqual([parent.runId, child.runId].sort())
    now += 61_000
    expect(reg.sweepStalled()).toBe(2)
    await reg.whenFinished(parent.runId)
    await reg.whenFinished(child.runId)
    expect(reg.listActive()).toEqual([])
  })

  it("reports the latest event of a run or any of its active children (a parent waiting for its subagents is not silent)", async () => {
    let now = 1_000_000
    const reg = new registryModule.RunRegistry({
      log: () => {}, now: () => now, cancelGraceMs: 10, stallTimeoutMs: 0, watchdogIntervalMs: 3_600_000,
    })
    const never = () => new Promise<RunOutcome>(() => {})
    const parent = reg.start(spec({ engine: async () => never() }))
    await tick()
    expect(reg.latestActivityForSubChat("unknown-sub-chat")).toBeNull()
    const started = reg.latestActivityForSubChat(subChatId)!
    expect(started).toBeGreaterThan(0)
    let childContext: RunEngineContext | null = null
    reg.start(spec({
      target: "subagent", parentRunId: parent.runId, userMessage: null,
      engine: async (context) => { childContext = context; return never() },
    }))
    await tick()
    now += 8 * 60_000
    childContext!.sink.emit({ type: "text-delta", id: "t", delta: "child output" } as UIMessageChunk)
    // The parent itself has been silent for 8 minutes; the child spoke just now.
    expect(reg.latestActivityForSubChat(subChatId)).toBe(now)
    now += 5 * 60_000
    expect(reg.latestActivityForSubChat(subChatId)).toBe(now - 5 * 60_000)
  })

  it("the stall watchdog spares a run that waits for the owner's answer or has a background task running", async () => {
    let now = 1_000_000
    const reg = new registryModule.RunRegistry({
      log: () => {}, now: () => now, cancelGraceMs: 10, stallTimeoutMs: 60 * 60_000, watchdogIntervalMs: 24 * 3_600_000,
    })
    let context: RunEngineContext | null = null
    const run = reg.start(spec({ engine: async (c) => { context = c; return new Promise<RunOutcome>(() => {}) } }))
    await tick()
    const emit = (chunk: Record<string, unknown>) => context!.sink.emit(chunk as unknown as UIMessageChunk)

    // A question to the owner may wait for hours (Settings: 6 h, 24 h or no limit).
    emit({ type: "ask-user-question", toolUseId: "q1", questions: [] })
    now += 6 * 60 * 60_000
    expect(reg.isWaitingInSilence(subChatId)).toBe(true)
    expect(reg.sweepStalled()).toBe(0)

    // Answered; now a background shell runs and the turn is silent again.
    emit({ type: "ask-user-question-result", toolUseId: "q1", result: { answers: {} } })
    emit({ type: "tool-input-available", toolCallId: "bgtask-b1", toolName: "BackgroundTask", input: { taskId: "b1" } })
    now += 5 * 60 * 60_000
    expect(reg.sweepStalled()).toBe(0)
    expect(reg.listActive().map(r => r.id)).toEqual([run.runId])

    // The shell reported its end: from here on silence is a stall again.
    emit({ type: "tool-output-available", toolCallId: "bgtask-b1", output: { status: "completed" } })
    expect(reg.isWaitingInSilence(subChatId)).toBe(false)
    now += 59 * 60_000
    expect(reg.sweepStalled()).toBe(0)
    now += 2 * 60_000
    expect(reg.sweepStalled()).toBe(1)
    expect((await reg.whenFinished(run.runId)).status).toBe("failed")
  })

  it("onlyIfIdle: a system-started run never takes the chat from an active run", async () => {
    const reg = new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 10, stallTimeoutMs: 0 })
    let ownerAborted = false
    const owner = reg.start(spec({
      clientMessageId: "owner",
      engine: (context) => new Promise<RunOutcome>((resolve) => context.signal.addEventListener("abort", () => { ownerAborted = true; resolve({ status: "cancelled" }) })),
    }))
    await tick()
    const system = () => reg.start(spec({ clientMessageId: "system", userMessage: null, onlyIfIdle: true, engine: async () => ({ status: "completed" }) }))
    expect(system).toThrow(registryModule.SubChatBusyError)
    expect(ownerAborted).toBe(false)
    expect(reg.activeForSubChat(subChatId)?.id).toBe(owner.runId)
    // Idle: it starts as any run.
    reg.cancel(owner.runId, "done")
    await reg.whenFinished(owner.runId)
    const started = system()
    expect(started.deduplicated).toBe(false)
    await reg.whenFinished(started.runId)
  })

  it("a background task excuses silence only for a bounded time; an open question never expires here", async () => {
    let now = 1_000_000
    const HOUR = 60 * 60_000
    const reg = new registryModule.RunRegistry({
      log: () => {}, now: () => now, cancelGraceMs: 10, stallTimeoutMs: HOUR, backgroundWaitMaxMs: 6 * HOUR, watchdogIntervalMs: 24 * HOUR,
    })
    let context: RunEngineContext | null = null
    const run = reg.start(spec({ engine: async (c) => { context = c; return new Promise<RunOutcome>(() => {}) } }))
    await tick()
    const emit = (chunk: Record<string, unknown>) => context!.sink.emit(chunk as unknown as UIMessageChunk)

    // The CLI hangs while a dev server lives: after the cap the run is failed, not held for ever.
    emit({ type: "tool-input-available", toolCallId: "bgtask-dev", toolName: "BackgroundTask", input: { taskId: "dev" } })
    now += 6 * HOUR - 1
    expect(reg.sweepStalled()).toBe(0)
    now += 2
    expect(reg.sweepStalled()).toBe(1)
    expect((await reg.whenFinished(run.runId)).status).toBe("failed")

    // An open question next to a background task is the owner's wait: no cap.
    const asked = reg.start(spec({ clientMessageId: "asked", engine: async (c) => { context = c; return new Promise<RunOutcome>(() => {}) } }))
    await tick()
    emit({ type: "tool-input-available", toolCallId: "bgtask-dev2", toolName: "BackgroundTask", input: { taskId: "dev2" } })
    emit({ type: "ask-user-question", toolUseId: "q9", questions: [] })
    now += 48 * HOUR
    expect(reg.sweepStalled()).toBe(0)
    reg.cancel(asked.runId, "done")
  })

  it("a forced failure stores its reason in error_text when the aborted engine reports none", async () => {
    const reg = new registryModule.RunRegistry({ log: () => {}, cancelGraceMs: 1_000, stallTimeoutMs: 0 })
    // What the Claude adapter returns once its stream was aborted: a cancellation without an error text.
    const aborted = (outcome: RunOutcome) => async (context: RunEngineContext) => {
      await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true }))
      return outcome
    }
    const silent = reg.start(spec({ engine: aborted({ status: "cancelled" }) }))
    await tick()
    reg.fail(silent.runId, "Stalled: no engine activity for 60 min")
    expect(await reg.whenFinished(silent.runId)).toMatchObject({ status: "failed", errorText: "Stalled: no engine activity for 60 min" })
    expect(readRun(silent.runId)).toMatchObject({ status: "failed", error_text: "Stalled: no engine activity for 60 min" })

    // An engine that does explain itself keeps its text after the reason.
    const explained = reg.start(spec({ engine: aborted({ status: "failed", errorText: "stream closed" }) }))
    await tick()
    reg.fail(explained.runId, "Codex engine process exited (SIGTERM)")
    expect((await reg.whenFinished(explained.runId)).errorText).toBe("Codex engine process exited (SIGTERM): stream closed")

    // A plain cancellation is unchanged.
    const cancelled = reg.start(spec({ engine: aborted({ status: "cancelled" }) }))
    await tick()
    reg.cancel(cancelled.runId, "Cancelled by user")
    expect(await reg.whenFinished(cancelled.runId)).toMatchObject({ status: "cancelled", errorText: "Cancelled by user" })
  })

  describe("a turn that reported an engine error did not succeed (rt #2)", () => {
    const errorThenEnd = (chunks: Array<Record<string, unknown>>, outcome: RunOutcome = { status: "completed" }) =>
      async (context: RunEngineContext): Promise<RunOutcome> => {
        for (const chunk of chunks) context.sink.emit(chunk as unknown as UIMessageChunk)
        return outcome
      }

    it("a project task run with an error event is failed, with the error as its text", async () => {
      const run = registry.start(spec({ target: "project-task", engine: errorThenEnd([{ type: "error", errorText: "Kimi returned no answer" }]) }))
      const finished = await registry.whenFinished(run.runId)
      expect(finished).toMatchObject({ status: "failed", errorText: "Kimi returned no answer" })
      expect(readRun(run.runId)).toMatchObject({ status: "failed", error_text: "Kimi returned no answer" })
    })

    it("a finish with finishReason error is a failure too, even without an error event", async () => {
      const run = registry.start(spec({
        target: "project-task",
        engine: errorThenEnd([], { status: "completed", finishChunk: { type: "finish", finishReason: "error" } as unknown as UIMessageChunk }),
      }))
      expect(await registry.whenFinished(run.runId)).toMatchObject({ status: "failed", errorText: "Engine error" })
    })

    it("an error followed by real work is a run that recovered, not a failure", async () => {
      const run = registry.start(spec({
        target: "project-task",
        engine: errorThenEnd([{ type: "error", errorText: "overloaded, retrying" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "continuing" }, { type: "text-end", id: "t" }]),
      }))
      expect((await registry.whenFinished(run.runId)).status).toBe("completed")
    })

    it("a clean run stays completed; a chat or hub turn with an error event is failed too, a subagent's own error is not reclassified", async () => {
      const clean = registry.start(spec({ target: "project-task", engine: errorThenEnd([{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "ok" }, { type: "text-end", id: "t" }]) }))
      expect((await registry.whenFinished(clean.runId)).status).toBe("completed")
      const chat = registry.start(spec({ engine: errorThenEnd([{ type: "error", errorText: "shown in the chat" }]) }))
      expect(await registry.whenFinished(chat.runId)).toMatchObject({ status: "failed", errorText: "shown in the chat" })
      const hub = registry.start(spec({ target: "hub", engine: errorThenEnd([{ type: "error", errorText: "no answer" }], { status: "completed", finishChunk: { type: "finish", finishReason: "error" } as unknown as UIMessageChunk }) }))
      expect(await registry.whenFinished(hub.runId)).toMatchObject({ status: "failed", errorText: "no answer" })
      const child = registry.start(spec({ target: "subagent", userMessage: null, engine: errorThenEnd([{ type: "error", errorText: "child said" }]) }))
      expect((await registry.whenFinished(child.runId)).status).toBe("completed")
    })

    it("onFailed gets the error of a failed run and only of a failed run", async () => {
      const seen: string[] = []
      const failed = registry.start(spec({ onFailed: (text) => seen.push(text), engine: errorThenEnd([{ type: "error", errorText: "Kimi: monthly limit" }]) }))
      await registry.whenFinished(failed.runId)
      expect(seen).toEqual(["Kimi: monthly limit"])
      const fine = registry.start(spec({ onFailed: (text) => seen.push(text), engine: errorThenEnd([{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "ok" }, { type: "text-end", id: "t" }]) }))
      await registry.whenFinished(fine.runId)
      expect(seen).toHaveLength(1)
    })
  })

  it("knows how long a tool call has been in flight, so a long command is not taken for a hung run", async () => {
    const g = gate()
    const run = registry.start(spec({
      engine: async (context) => {
        context.sink.emit({ type: "tool-input-available", toolCallId: "call-1", toolName: "Bash", input: { command: "npm test" } } as unknown as UIMessageChunk)
        await g.opened
        context.sink.emit({ type: "tool-output-available", toolCallId: "call-1", output: "ok" } as unknown as UIMessageChunk)
        return { status: "completed" }
      },
    }))
    await tick()
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(registry.oldestLiveToolCallAge(subChatId)).toBeGreaterThanOrEqual(10)
    g.open()
    await registry.whenFinished(run.runId)
    expect(registry.oldestLiveToolCallAge(subChatId)).toBeNull()
  })

  it("tells a call that outlived the grace of its own tool (a screenshot is not a build)", async () => {
    const g = gate()
    const run = registry.start(spec({
      engine: async (context) => {
        context.sink.emit({ type: "tool-input-available", toolCallId: "call-shot", toolName: "mcp__gora__screenshot", input: {} } as unknown as UIMessageChunk)
        context.sink.emit({ type: "tool-input-available", toolCallId: "call-bash", toolName: "Bash", input: { command: "npm test" } } as unknown as UIMessageChunk)
        await g.opened
        return { status: "completed" }
      },
    }))
    await tick()
    await new Promise((resolve) => setTimeout(resolve, 15))
    const graceFor = (name: string | undefined) => (name?.endsWith("screenshot") ? 5 : 60_000)
    expect(registry.liveToolCallOverdue(subChatId, graceFor)).toBe(true)
    expect(registry.liveToolCallOverdueForRuns([run.runId], graceFor)).toBe(true)
    expect(registry.liveToolCallOverdue(subChatId, () => 60_000)).toBe(false)
    g.open()
    await registry.whenFinished(run.runId)
    expect(registry.liveToolCallOverdue(subChatId, () => 0)).toBe(false)
  })

  it("stamps a device_action tool call with its run and action id (the phone binds to the run), live and persisted", async () => {
    const delivered: UIMessageChunk[] = []
    let runIdSeen = ""
    const started = registry.start(spec({
      clientMessageId: "m-device-action",
      engine: async (run) => {
        runIdSeen = run.runId
        run.sink.emit({ type: "tool-input-start", toolCallId: "tc-1", toolName: "mcp__gora-life__device_action" } as UIMessageChunk)
        run.sink.emit({ type: "tool-input-available", toolCallId: "tc-1", toolName: "mcp__gora-life__device_action", input: { action: "alarms.list" } } as UIMessageChunk)
        run.sink.emit({ type: "tool-input-available", toolCallId: "tc-2", toolName: "reminders", input: {} } as UIMessageChunk)
        return { status: "completed", finishChunk: { type: "finish" } }
      },
    }))
    const viewer = collect()
    registry.attach(started.runId, 0, viewer.viewer)
    await registry.whenFinished(started.runId)
    delivered.push(...viewer.events.filter((e) => e.type === "event").map((e) => (e as { event: UIMessageChunk }).event))
    const { deviceActionId } = await import("../../device/device-action-wire")
    const expected = { v: 1, runId: runIdSeen, toolCallId: "tc-1", actionId: deviceActionId(runIdSeen, "tc-1") }
    const custom = (chunk: any) => chunk?.providerMetadata?.custom
    const live = delivered.filter((c: any) => c.type === "tool-input-available")
    expect(custom(live[0])).toEqual({ deviceAction: expected })
    expect(custom(live[1])).toBeUndefined()
    const stored = readEvents(started.runId).map((e) => e.chunk).filter((c: any) => c.type === "tool-input-available")
    expect(custom(stored[0])).toEqual({ deviceAction: expected })
    expect(custom(stored[1])).toBeUndefined()
    const { getDeviceRequestBroker } = await import("../../device/device-requests")
    expect(getDeviceRequestBroker().issuedRun("tc-1")).toBe(runIdSeen)
    expect(getDeviceRequestBroker().issuedRun("tc-2")).toBeNull()
  })
  it("stops a run that persists more than the per-run output limit, and cuts an oversized tool output in the stored copy", async () => {
    process.env.GORA_RUN_MAX_EVENT_BYTES = String(300_000)
    try {
      const big = "x".repeat(2 * 1024 * 1024)
      const seen: UIMessageChunk[] = []
      const attached = collect()
      let aborted = false
      const run = registry.start(spec({
        engine: async (context) => {
          context.signal.addEventListener("abort", () => { aborted = true })
          context.sink.emit({ type: "tool-input-available", toolCallId: "call-big", toolName: "Read", input: { file_path: "/big" } } as unknown as UIMessageChunk)
          context.sink.emit({ type: "tool-output-available", toolCallId: "call-big", output: big } as unknown as UIMessageChunk)
          for (let index = 0; index < 400 && !context.signal.aborted; index++) {
            context.sink.emit({ type: "text-delta", id: `t${index}`, delta: "y".repeat(2000) })
            context.sink.emit({ type: "text-end", id: `t${index}` })
            await tick()
          }
          return { status: context.signal.aborted ? "cancelled" : "completed" }
        },
      }))
      registry.attach(run.runId, 0, { ...attached.viewer, next: (event) => { attached.viewer.next(event); if (event.type === "event") seen.push(event.event) } })
      const finished = await registry.whenFinished(run.runId)
      expect(aborted).toBe(true)
      expect(finished.status).toBe("failed")
      expect(String(readRun(run.runId)?.error_text)).toContain("more output than one run may keep")
      // The attached viewer got the whole output; the stored copy is cut (and says so).
      expect((seen.find((chunk) => chunk.type === "tool-output-available") as any).output).toHaveLength(big.length)
      const stored = readEvents(run.runId).find((event) => event.type === "tool-output-available")!.chunk as any
      expect(String(stored.output)).toMatch(/обрезано \d+ КБ/)
      expect(String(stored.output).length).toBeLessThan(40_000)
      const bytes = (db.getSqlite().prepare("SELECT sum(length(payload)) AS n FROM run_events WHERE run_id = ?").get(run.runId) as { n: number }).n
      expect(bytes).toBeLessThan(900_000)
    } finally { delete process.env.GORA_RUN_MAX_EVENT_BYTES }
  })

})
