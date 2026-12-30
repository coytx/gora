/**
 * The run event log owned by another process (lib/runs/event-log-remote.ts) against the profile database one: same reads,
 * and what happens between the two files when something fails. The process is faked (fake-events-client.ts).
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { UIMessageChunk } from "../../claude/types"
import type { RunEngineContext, RunOutcome, RunRegistry, RunViewerEvent } from "../registry"
import { buildFixtures, type FixtureRun } from "./event-fixtures"
import { createFakeEventsClient } from "./fake-events-client"

type Db = typeof import("../../db")

const T0 = 1_800_000_000_000
const chatId = "chat-1"
const subChatId = "sub-chat-1"

describe.skipIf(!process.versions.electron)("run event log in its own process", () => {
  let profileRoot: string
  let db: Db
  let events: typeof import("../event-log")
  let remoteModule: typeof import("../event-log-remote")
  let registryModule: typeof import("../registry")
  let recovery: typeof import("../recovery")
  let fake: ReturnType<typeof createFakeEventsClient>
  let remote: import("../event-log-remote").RemoteRunEventLog
  let counter = 0

  const sqlite = () => db.getSqlite()
  const readRun = (runId: string) => sqlite().prepare("SELECT * FROM runs WHERE id = ?").get(runId) as Record<string, any>
  const oldRows = (runId: string) => sqlite().prepare("SELECT seq FROM run_events WHERE run_id = ?").all(runId)
  const chunks = (runId: string) => fake.rows(runId).map((row) => ({ seq: row.seq, type: row.type }))

  const install = () => {
    remote = remoteModule.createRemoteRunEventLog({ client: fake.client, path: "/data/events.db", retryDelaysMs: [1, 1, 1], log: () => {} })
    events.setRunEventLog(remote.forDatabase)
  }

  function insertRun(input: { id?: string; status: string; lastSeq?: number; finishedAt?: number | null; errorText?: string | null; old?: UIMessageChunk[]; provider?: string }) {
    counter += 1
    const id = input.id ?? `run-${counter}`
    sqlite()
      .prepare(
        `INSERT INTO runs (id, client_message_id, request_hash, sub_chat_id, chat_id, target, provider, status, owner_epoch,
           last_seq, error_text, input_json, accepted_at, finished_at, created_at, updated_at)
         VALUES (?, ?, 'h', ?, ?, 'workspace', ?, ?, 0, ?, ?, '{}', ?, ?, ?, ?)`,
      )
      .run(id, `msg-${counter}`, subChatId, chatId, input.provider ?? "claude-code", input.status, input.lastSeq ?? 0, input.errorText ?? null,
        T0, input.finishedAt ?? null, Date.now(), T0)
    const insert = sqlite().prepare("INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
    input.old?.forEach((chunk, i) => insert.run(id, i + 1, chunk.type, JSON.stringify(chunk), T0 + i))
    return id
  }

  const log = () => events.runEventLog(sqlite())
  async function put(run: FixtureRun, from = 0, to = run.events.length) {
    const target = log()
    target.write((append) => run.events.slice(from, to).forEach(append))
    await target.flushed()
  }

  async function readEverything(run: FixtureRun, children: string[]) {
    const { loadRunLiveSteps } = await import("../../project-orchestrator/live-steps")
    const { loadAnswerFromRunEvents } = await import("../interrupted-turn")
    const { findDanglingToolCalls } = await import("../recovery")
    const current = log()
    const replay: unknown[] = []
    for (let after = 0; ;) {
      const page = await current.replayPage(run.id, after, 500)
      replay.push(...page.rows.map((row) => ({ ...row })))
      if (!page.more) break
      after = page.rows.at(-1)!.seq
    }
    const tools = await current.toolEvents(run.id)
    const answer = await loadAnswerFromRunEvents(sqlite(), run.id)
    const usage = (await current.usageReader([run.id]))(run.id)
    return {
      replay,
      payloads: [...(await current.payloads(run.id))],
      dangling: findDanglingToolCalls(tools.events),
      maxSeq: tools.maxSeq,
      step: current.toolStepReader()!(run.id),
      live: await loadRunLiveSteps(sqlite(), run.id, children),
      answer: answer && { parts: answer.parts, metadata: answer.metadata },
      usage,
    }
  }

  /** What the profile database log reads for these fixtures. */
  async function readShared(runs: FixtureRun[]) {
    events.setRunEventLog(null)
    const read = new Map<string, Awaited<ReturnType<typeof readEverything>>>()
    for (const run of runs) await put(run)
    for (const run of runs) read.set(run.id, await readEverything(run, runs.filter((r) => r.parent === run.id).map((r) => r.id)))
    sqlite().prepare("DELETE FROM run_events").run()
    install()
    return read
  }

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-runs-remote-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    events = await import("../event-log")
    remoteModule = await import("../event-log-remote")
    registryModule = await import("../registry")
    recovery = await import("../recovery")
    const now = new Date()
    db.getDatabase().insert(db.projects).values({ id: "project-1", name: "P", path: "/tmp/project", createdAt: now, updatedAt: now }).run()
    db.getDatabase().insert(db.chats).values({ id: chatId, name: "C", projectId: "project-1", createdAt: now, updatedAt: now }).run()
    db.getDatabase().insert(db.subChats).values({ id: subChatId, name: "S", chatId, messages: "[]", createdAt: now, updatedAt: now }).run()
  })

  afterAll(() => {
    db.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    sqlite().prepare("DELETE FROM runs").run()
    sqlite().prepare("UPDATE sub_chats SET stream_id = NULL, messages = '[]'").run()
    fake = createFakeEventsClient()
    install()
  })

  afterEach(() => {
    remote.stop()
    events.setRunEventLog(null)
    fake.close()
  })

  it("every read gives what the profile database gives for the same events, warm and after a restart", async () => {
    const runs = buildFixtures()
    for (const run of runs) insertRun({ id: run.id, status: "running", provider: run.id })
    const shared = await readShared(runs)
    for (const run of runs) await put(run)
    const compare = async () => {
      for (const run of runs) {
        const read = await readEverything(run, runs.filter((r) => r.parent === run.id).map((r) => r.id))
        const expected = shared.get(run.id)!
        // A run without a `start` gets a random message id; it is not compared.
        expect(read, run.id).toEqual(expected)
      }
    }
    await compare()
    // A new process: the newest tool steps come from the log, not from what this one wrote.
    remote.stop()
    install()
    await log().prepare(Date.now())
    await compare()
    expect(fake.rows(runs[0]!.id).length).toBe(runs[0]!.events.length)
    expect(oldRows(runs[0]!.id)).toEqual([])
  })

  it("joins the old rows of the profile database with the new ones", async () => {
    const runs = buildFixtures().filter((run) => ["run-long", "run-plain", "run-dangling"].includes(run.id))
    for (const run of runs) insertRun({ id: run.id, status: "running", provider: run.id })
    const shared = await readShared(runs)
    for (const run of runs) {
      const half = run.events.length >> 1
      const insert = sqlite().prepare("INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      for (const event of run.events.slice(0, half)) insert.run(run.id, event.seq, event.type, event.payload, event.at)
      await put(run, half)
    }
    remote.stop()
    install()
    await log().prepare(Date.now())
    for (const run of runs) {
      const read = await readEverything(run, [])
      const expected = shared.get(run.id)!
      expect(read.replay, run.id).toEqual(expected.replay)
      expect(read.dangling).toEqual(expected.dangling)
      expect(read.maxSeq).toBe(expected.maxSeq)
      expect(read.step).toEqual(expected.step)
      expect(read.usage).toEqual(expected.usage)
      expect(read.live.eventCount).toBe(expected.live.eventCount)
      expect(read.live.lastEventAt).toBe(expected.live.lastEventAt)
      expect(read.live.textTail).toBe(expected.live.textTail)
    }
  })

  // ── the registry ──────────────────────────────────────────────────────────

  function collect() {
    const seen: RunViewerEvent[] = []
    let completed = false
    return {
      viewer: { next: (event: RunViewerEvent) => { seen.push(event) }, complete: () => { completed = true } },
      get completed() { return completed },
      events: () => seen.flatMap((e) => (e.type === "event" ? [e] : [])),
      types: () => seen.flatMap((e) => (e.type === "event" ? [e.event.type] : [])),
    }
  }

  const start = (registry: RunRegistry, engine: (run: RunEngineContext) => Promise<RunOutcome>) =>
    registry.start({
      clientMessageId: `m-${++counter}`, subChatId, chatId, target: "workspace", provider: "claude-code",
      input: { prompt: "p" }, userMessage: null, engine,
    })

  const say = async (run: RunEngineContext): Promise<RunOutcome> => {
    run.sink.emit({ type: "start" })
    run.sink.emit({ type: "tool-input-available", toolCallId: "a", toolName: "Bash", input: { command: "ls" } })
    run.sink.emit({ type: "tool-output-available", toolCallId: "a", output: "ok" })
    run.sink.emit({ type: "text-delta", id: "t", delta: "done" })
    return { status: "completed" }
  }

  it("a run is stored in the log, replayed from it, and completes only once stored", async () => {
    const registry = new registryModule.RunRegistry({ log: () => {} })
    let release!: () => void
    fake.state.gate = new Promise<void>((resolve) => { release = resolve })
    const live = collect()
    const started = start(registry, say)
    registry.attach(started.runId, 0, live.viewer)
    await new Promise((resolve) => setTimeout(resolve, 30))
    // Delivered to the live viewer, not yet stored: the run is not called completed.
    expect(live.types()).toContain("text-delta")
    expect(readRun(started.runId).status).toBe("running")
    release()
    fake.state.gate = null
    const record = await registry.whenFinished(started.runId)
    expect(record.status).toBe("completed")
    await log().flushed()
    expect(chunks(started.runId).map((c) => c.type)).toEqual(["start", "tool-input-available", "tool-output-available", "text-delta", "finish"])
    expect(readRun(started.runId).last_seq).toBe(5)
    expect(oldRows(started.runId)).toEqual([])
    await vi.waitFor(() => expect(live.completed).toBe(true))
    expect(live.events().map((e) => e.seq)).toEqual([1, 2, 3, 4, 5])
    const late = collect()
    registry.attach(started.runId, 2, late.viewer)
    await vi.waitFor(() => expect(late.completed).toBe(true))
    expect(late.events().map((e) => e.seq)).toEqual([3, 4, 5])
  })

  it("a batch is sent again after failures and a restart of the process, and stored once", async () => {
    const registry = new registryModule.RunRegistry({ log: () => {} })
    fake.state.failAppends = 2
    const started = start(registry, say)
    expect((await registry.whenFinished(started.runId)).status).toBe("completed")
    await log().flushed()
    fake.restart()
    const again = start(registry, say)
    expect((await registry.whenFinished(again.runId)).status).toBe("completed")
    await log().flushed()
    expect(fake.rows(started.runId)).toHaveLength(5)
    expect(fake.rows(again.runId)).toHaveLength(5)
  })

  it("a run whose events cannot be stored ends uncertain, never completed", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const registry = new registryModule.RunRegistry({ log: () => {} })
      fake.state.failAppends = Infinity
      const started = start(registry, say)
      const record = await registry.whenFinished(started.runId)
      expect(record.status).toBe("uncertain")
      expect(readRun(started.runId).status).toBe("uncertain")
      await log().flushed()
      expect(fake.rows(started.runId)).toEqual([])
    } finally {
      fake.state.failAppends = 0
      warnings.mockRestore()
    }
  })

  it("a process that never answers cannot hold a run open", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      remote.stop()
      const silent = { call: () => new Promise<never>(() => {}) }
      remote = remoteModule.createRemoteRunEventLog({ client: silent, path: "/data/events.db", retryDelaysMs: [1], callTimeoutMs: 20, log: () => {} })
      events.setRunEventLog(remote.forDatabase)
      const registry = new registryModule.RunRegistry({ log: () => {} })
      const started = start(registry, say)
      expect((await registry.whenFinished(started.runId)).status).toBe("uncertain")
    } finally {
      warnings.mockRestore()
    }
  })

  it("an attach replay that the process refuses reaches the viewer's error", async () => {
    const id = insertRun({ status: "completed", lastSeq: 3, finishedAt: Date.now() })
    const registry = new registryModule.RunRegistry({ log: () => {} })
    const failing = { ...fake.client, call: async (method: string, params: unknown, body?: Buffer) => {
      if (method === "events.replay") throw new Error("gone")
      return fake.client.call(method, params, body)
    } }
    remote.stop()
    remote = remoteModule.createRemoteRunEventLog({ client: failing, path: "/data/events.db", log: () => {} })
    events.setRunEventLog(remote.forDatabase)
    const errors: unknown[] = []
    registry.attach(id, 0, { next: () => {}, complete: () => {}, error: (error) => errors.push(error) })
    await vi.waitFor(() => expect(errors).toHaveLength(1))
  })

  // ── between the two files ─────────────────────────────────────────────────

  it("a run finished in the profile database whose terminal events were lost gets them at start", async () => {
    const now = Date.now()
    const finished = insertRun({ status: "completed", lastSeq: 2, finishedAt: now })
    const cut = insertRun({ status: "uncertain", lastSeq: 3, finishedAt: now, errorText: "storage failed" })
    const fine = insertRun({ status: "completed", lastSeq: 1, finishedAt: now, old: [{ type: "finish" }] })
    const old = insertRun({ status: "completed", lastSeq: 9, finishedAt: now - 30 * 86_400_000 })
    log().write((append) => append({ runId: finished, seq: 1, type: "start", payload: '{"type":"start"}', at: now }))
    await recovery.recoverRunsOnStartup({ sqlite, epoch: 0, log: () => {} })
    await log().flushed()
    expect(chunks(finished)).toEqual([{ seq: 1, type: "start" }, { seq: 2, type: "finish" }])
    expect(chunks(cut)).toEqual([{ seq: 2, type: "error" }, { seq: 3, type: "finish" }])
    expect(chunks(fine)).toEqual([])
    expect(chunks(old)).toEqual([])
  })

  it("a run that finishes while the start looks at the log gets no made-up end", async () => {
    const id = insertRun({ status: "running" })
    const lines: string[] = []
    let finished = false
    const client: typeof fake.client = {
      call: async (method, params, body) => {
        const answer = await fake.client.call(method, params, body)
        if (method === "events.heads" && !finished) {
          finished = true
          // as when events are switched on during a run: it ends between the look and what follows it
          await new Promise((done) => setTimeout(done, 5))
          log().write((append) => {
            append({ runId: id, seq: 1, type: "start", payload: JSON.stringify({ type: "start" }), at: T0 })
            append({ runId: id, seq: 2, type: "finish", payload: JSON.stringify({ type: "finish", messageMetadata: { model: "m" } }), at: T0 })
            sqlite().prepare("UPDATE runs SET status = 'completed', last_seq = 2, finished_at = ? WHERE id = ?").run(Date.now(), id)
          })
        }
        return answer
      },
    }
    remote = remoteModule.createRemoteRunEventLog({ client, path: "/data/events.db", retryDelaysMs: [1, 1, 1], log: (line) => lines.push(line) })
    events.setRunEventLog(remote.forDatabase)
    await log().prepare(Date.now())
    await log().flushed()
    expect(finished).toBe(true)
    expect(lines).toEqual([])
    expect(chunks(id)).toEqual([{ seq: 1, type: "start" }, { seq: 2, type: "finish" }])
  })

  it("an unfinished run is closed behind what either file has, keeping what it had done", async () => {
    sqlite().prepare("UPDATE sub_chats SET messages = ?").run(JSON.stringify([{ id: "u1", role: "user", parts: [{ type: "text", text: "go" }] }]))
    const id = insertRun({ status: "running", lastSeq: 0 })
    sqlite().prepare("UPDATE runs SET client_message_id = 'u1' WHERE id = ?").run(id)
    log().write((append) => {
      const put = (seq: number, chunk: UIMessageChunk) => append({ runId: id, seq, type: chunk.type, payload: JSON.stringify(chunk), at: T0 })
      put(1, { type: "text-delta", id: "t", delta: "half" })
      put(2, { type: "tool-input-available", toolCallId: "x", toolName: "Bash", input: { command: "make" } })
    })
    const result = await recovery.recoverRunsOnStartup({ sqlite, epoch: 0, log: () => {} })
    await log().flushed()
    expect(result).toMatchObject({ scanned: 1, uncertain: 1 })
    expect(result!.runs[0]!.danglingToolCalls).toMatchObject([{ toolName: "Bash", seq: 2 }])
    expect(chunks(id).map((c) => c.seq)).toEqual([1, 2, 1003, 1004])
    expect(readRun(id)).toMatchObject({ status: "uncertain", last_seq: 1004 })
    const messages = JSON.parse((sqlite().prepare("SELECT messages FROM sub_chats WHERE id = ?").get(subChatId) as { messages: string }).messages)
    expect(messages).toHaveLength(2)
    expect(messages[1].parts.map((p: { type: string }) => p.type)).toEqual(["text", "tool-Bash"])
  })

  it("removes the events of deleted runs, also of a cascade and of a delete before the restart", async () => {
    const gone = insertRun({ status: "completed", lastSeq: 1, finishedAt: Date.now() })
    log().write((append) => append({ runId: "deleted-before", seq: 1, type: "start", payload: '{"type":"start"}', at: T0 }))
    log().write((append) => append({ runId: gone, seq: 1, type: "start", payload: '{"type":"start"}', at: T0 }))
    await log().prepare(Date.now())
    expect(chunks("deleted-before")).toEqual([])
    expect(chunks(gone)).toHaveLength(1)
    sqlite().prepare("DELETE FROM sub_chats WHERE id = ?").run(subChatId)
    await remote.removeDeleted(sqlite())
    expect(chunks(gone)).toEqual([])
    const now = new Date()
    db.getDatabase().insert(db.subChats).values({ id: subChatId, name: "S", chatId, messages: "[]", createdAt: now, updatedAt: now }).run()
  })

  it("retention removes old runs from both files and keeps recent and unfinished ones", async () => {
    const now = Date.now()
    const longAgo = now - 30 * 86_400_000
    const inOld = insertRun({ status: "completed", finishedAt: longAgo, old: [{ type: "start" }] })
    const inNew = insertRun({ status: "completed", finishedAt: longAgo })
    const recent = insertRun({ status: "completed", finishedAt: now })
    const running = insertRun({ status: "running" })
    log().write((append) => {
      for (const id of [inNew, recent, running]) append({ runId: id, seq: 1, type: "start", payload: '{"type":"start"}', at: longAgo })
    })
    await log().flushed()
    const lines: string[] = []
    const stop = recovery.startRunRetentionSweeper({ sqlite, now: () => now, log: (line) => lines.push(line) })
    await vi.waitFor(() => expect(lines).toEqual(["[runs] retention: deleted 2 event(s) of 2 run(s) older than 7d"]))
    stop()
    expect(oldRows(inOld)).toEqual([])
    expect(chunks(inNew)).toEqual([])
    expect(chunks(recent)).toHaveLength(1)
    expect(chunks(running)).toHaveLength(1)
  })
})
