/**
 * The run event log owned by another process (the `events.*` methods of gora-core, crate gora-events), with its own file.
 *
 * Writes: queued in order and sent one batch at a time. A batch is answered once it is committed there; until then it is
 * kept and sent again if the process went away (the log ignores rows it already has). After the retries it is given up
 * and the runs concerned are told (`onLost`). Reads wait for the queue first, so a reader sees its own writes.
 *
 * Rows written before the switch, and after it was switched off again, are in `run_events` of the profile database until
 * retention removes them; every read here joins both by `seq`.
 *
 * The file of this log is read by this process itself (`file`) once no new events go to it (`direct`), and whenever the
 * other process does not answer: recovery and replay never depend on it.
 *
 * `runs` is in the profile database, so the two files can disagree after a crash:
 *  - `runs` committed, events not stored (the finish of a run): `prepare` appends the missing terminal events;
 *  - events stored for a run that is still `running` there: recovery closes it behind the newest of the two;
 *  - a run deleted there (chat, project): a temporary trigger notes it and its events are removed within seconds, or at
 *    the next start (`prepare`).
 */
import type Database from "better-sqlite3"
import type { AppendRunEvent, LiveCallRow, LiveResultRow, LiveStepQuery, LiveStepRows, NewRunEvent, RunEventLog, RunEventPage, RunEventSweep, RunToolEvents, SweptRunEvents, ToolEventRow } from "./event-log"
import { RUN_RETENTION_BATCH_ROWS, RUN_RETENTION_BATCH_RUNS, SqliteRunEventLog, TERMINAL_STATUS_SQL } from "./event-log-sqlite"
import type { ReplayRow } from "./replay"
import type { RunUsage } from "./run-usage"
import { toolStepFromRow, type TaskStep, type ToolStepRow } from "./tool-step"

/** What this needs of the client of the sidecar process. A refused call rejects with an error that has the `code`. */
export interface EventsClient {
  call(method: string, params: unknown, body?: Buffer): Promise<{ value: unknown; body?: Buffer }>
}

export interface RemoteRunEventLogOptions {
  client: EventsClient
  /** The file of the log, e.g. `<data>/events.db`. */
  path: string
  /** Waits between the tries of a batch before it is given up. */
  retryDelaysMs?: readonly number[]
  /** A call not answered in this time counts as failed (a batch is then sent again). */
  callTimeoutMs?: number
  /** How often the events of deleted runs are removed. */
  deletedSweepMs?: number
  /** The file of the log, read here; null when there is none. */
  file?: () => RunEventLog | null
  /** True while reads do not need the other process. */
  direct?: () => boolean
  /** False while there is no point in asking the other process for housekeeping. */
  reachable?: () => boolean
  log?: (message: string) => void
}

export interface RemoteRunEventLog {
  /** For `setRunEventLog`. */
  forDatabase(db: Database.Database): RunEventLog
  /** Remove the events of runs deleted since the last call. */
  removeDeleted(db: Database.Database): Promise<void>
  stop(): void
}

const BATCH_ROWS = 2_000
const BATCH_BYTES = 8 * 1024 * 1024
/** Payload characters waiting to be sent; beyond this the log is not keeping up and rows are refused. */
const QUEUE_LIMIT = 128 * 1024 * 1024
const RETRY_DELAYS_MS = [100, 200, 400, 800, 1_600, 3_200] as const
const DELETED_SWEEP_MS = 5_000
/** A run waits for its events to be stored before it completes: no call may hang it. */
const CALL_TIMEOUT_MS = 30_000
/** Finished runs looked at for a missing terminal event at start: less than retention keeps, so none was removed. */
const RECONCILE_WINDOW_MS = 6 * 24 * 60 * 60 * 1000
const PAGE = 500

interface Queued {
  event: NewRunEvent
  onLost: (() => void) | undefined
}

interface Head {
  runId: string
  events: number
  lastAt: number
  lastSeq: number
}

/** `json_extract` of a property as JavaScript receives it from SQLite. */
function extracted(value: unknown): unknown {
  if (typeof value === "boolean") return value ? 1 : 0
  if (value && typeof value === "object") return JSON.stringify(value)
  return value ?? null
}

/** The row `newestToolStep` would read for this event. */
function toolRowOf(event: NewRunEvent): ToolStepRow | null {
  let chunk: { toolName?: unknown; input?: unknown }
  try {
    chunk = JSON.parse(event.payload) as typeof chunk
  } catch {
    return null
  }
  const input = (chunk.input && typeof chunk.input === "object" ? chunk.input : {}) as Record<string, unknown>
  const tool = extracted(chunk.toolName)
  return {
    tool, at: event.at,
    file_path: extracted(input.file_path), path: extracted(input.path), command: extracted(input.command),
    pattern: extracted(input.pattern), url: extracted(input.url), query: extracted(input.query),
    description: extracted(input.description),
    proxy: typeof tool === "string" && /^acp[\s\S]*dynamic_tool$/i.test(tool) ? event.payload : null,
  }
}

/** The one writer of this process: the queue, and the newest tool step of every run (task lists read it synchronously). */
class Writer {
  private queue: Queued[] = []
  private head = 0
  private queuedSize = 0
  private sending = false
  private accepted = 0
  private settled = 0
  private waiters: Array<{ upTo: number; resolve: () => void }> = []
  private opened: Promise<unknown> | null = null
  readonly toolSteps = new Map<string, TaskStep>()
  private degraded = false

  constructor(readonly options: RemoteRunEventLogOptions) {}

  private log(message: string): void {
    (this.options.log ?? console.warn)(message)
  }

  /** What the other process answers; else what the file says, read here. */
  async answer<T>(ask: () => Promise<T>, read: (log: RunEventLog) => T, none: T): Promise<T> {
    // `ask` waits for the queue itself, and only for what is queued when it is called.
    if (!this.options.direct?.()) {
      try {
        const answer = await ask()
        this.degraded = false
        return answer
      } catch (error) {
        if (!this.options.file) throw error
        if (!this.degraded) this.log(`[runs] the event log is read by the server itself: ${error instanceof Error ? error.message : String(error)}`)
        this.degraded = true
      }
    }
    await this.flushed()
    const file = this.options.file?.()
    return file ? read(file) : none
  }

  private bounded(method: string, params: unknown, body?: Buffer): Promise<{ value: unknown; body?: Buffer }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} was not answered`)), this.options.callTimeoutMs ?? CALL_TIMEOUT_MS)
      timer.unref?.()
      this.options.client.call(method, params, body).then(resolve, reject).finally(() => clearTimeout(timer))
    })
  }

  async call(method: string, params: unknown, body?: Buffer): Promise<{ value: any; body?: Buffer }> {
    for (let again = false; ; again = true) {
      this.opened ??= this.bounded("events.open", { path: this.options.path }).then(
        (answer) => {
          const aside = (answer.value as { setAside?: string | null } | null)?.setAside
          if (aside) this.log(`[runs] the event log was damaged and was set aside: ${aside}`)
        },
        (error) => { this.opened = null; throw error },
      )
      await this.opened
      try {
        return await this.bounded(method, params, body)
      } catch (error) {
        // The process restarted: open its file again, once.
        if (again || (error as { code?: string }).code !== "EVENTS_NOT_OPEN") throw error
        this.opened = null
      }
    }
  }

  append(events: readonly NewRunEvent[], onLost: (() => void) | undefined): void {
    let refused = false
    for (const event of events) {
      if (this.queuedSize + event.payload.length > QUEUE_LIMIT) {
        refused = true
        continue
      }
      this.queue.push({ event, onLost })
      this.queuedSize += event.payload.length
      this.accepted += 1
      if (event.type === "tool-input-available") {
        const row = toolRowOf(event)
        const step = row && toolStepFromRow(row)
        if (step) this.toolSteps.set(event.runId, step)
        else this.toolSteps.delete(event.runId)
      }
    }
    if (refused) {
      this.log("[runs] the event log is not keeping up; events were refused")
      // Not inside the caller's write: it is told on its own turn.
      queueMicrotask(() => onLost?.())
    }
    this.pump()
  }

  flushed(): Promise<void> | null {
    if (this.settled >= this.accepted) return null
    const upTo = this.accepted
    return new Promise((resolve) => this.waiters.push({ upTo, resolve }))
  }

  private nextBatch(): Queued[] {
    let end = this.head
    let size = 0
    while (end < this.queue.length && end - this.head < BATCH_ROWS && (end === this.head || size < BATCH_BYTES)) {
      size += this.queue[end]!.event.payload.length
      end += 1
    }
    const batch = this.queue.slice(this.head, end)
    this.head = end
    this.queuedSize -= size
    if (this.head === this.queue.length) {
      this.queue = []
      this.head = 0
    }
    return batch
  }

  private pump(): void {
    if (this.sending || this.head >= this.queue.length) return
    this.sending = true
    // Everything emitted in this turn of the event loop goes into one batch.
    queueMicrotask(() => {
      const batch = this.nextBatch()
      void this.send(batch).finally(() => {
        this.settled += batch.length
        this.waiters = this.waiters.filter((waiter) => {
          if (waiter.upTo > this.settled) return true
          waiter.resolve()
          return false
        })
        this.sending = false
        this.pump()
      })
    })
  }

  private lose(batch: readonly Queued[]): void {
    for (const told of new Set(batch.map((item) => item.onLost))) {
      try { told?.() } catch (error) { this.log(`[runs] could not report lost events: ${String(error)}`) }
    }
  }

  private async send(batch: readonly Queued[]): Promise<void> {
    const rows = batch.map(({ event }) => [event.runId, event.seq, event.type, event.at])
    const body = Buffer.from(batch.map((item) => item.event.payload).join("\n"), "utf8")
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS
    for (let attempt = 0; ; attempt += 1) {
      try {
        const { value } = await this.call("events.append", { rows }, body)
        const conflicts = (value as { conflicts: Array<[string, number]> }).conflicts
        if (conflicts.length) {
          this.log(`[runs] the event log holds other events at ${conflicts.length} position(s)`)
          const runs = new Set(conflicts.map(([runId]) => runId))
          this.lose(batch.filter((item) => runs.has(item.event.runId)))
        }
        return
      } catch (error) {
        if (attempt >= delays.length || (error as { code?: string }).code === "EVENTS_REQUEST") {
          this.log(`[runs] ${batch.length} event(s) could not be stored: ${error instanceof Error ? error.message : String(error)}`)
          this.lose(batch)
          return
        }
        await new Promise<void>((resolve) => setTimeout(resolve, delays[attempt]))
      }
    }
  }
}

function newest(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : Math.max(a, b)
}

/** Once retention has emptied the old table, its queries are skipped. */
function hasOldRows(db: Database.Database): boolean {
  try {
    return db.prepare("SELECT 1 FROM run_events LIMIT 1").get() !== undefined
  } catch {
    return false // no such table (any more)
  }
}

export const newerStep = (a: TaskStep | null, b: TaskStep | null): TaskStep | null => (!a ? b : !b ? a : b.at > a.at ? b : a)

/** Rows of two files in `seq` order, a row that is in both once. */
function inOrder<T extends { seq: number }>(a: readonly T[], b: readonly T[]): T[] {
  return [...a, ...b].sort((x, y) => x.seq - y.seq).filter((row, i, all) => row.seq !== all[i - 1]?.seq)
}

const NO_STEPS: LiveStepRows = { eventCount: 0, lastEventAt: null, calls: [], total: 0, results: [], textDeltas: [], textSeqs: [] }

/** The query, asking also for the results of the calls another file holds. */
function alsoAnswering(query: LiveStepQuery, calls: readonly LiveCallRow[]): LiveStepQuery {
  const resultIds = calls.flatMap((call) => (typeof call.id === "string" && call.id ? [call.id] : []))
  return resultIds.length ? { ...query, resultIds, resultsFrom: calls[0]!.seq } : query
}

class RemoteLog implements RunEventLog {
  readonly shared = false
  private readonly old: SqliteRunEventLog

  constructor(
    private readonly writer: Writer,
    private readonly db: Database.Database,
    private readonly prepareDb: (db: Database.Database, now: number) => Promise<void>,
  ) {
    this.old = new SqliteRunEventLog(db)
  }

  write<T>(changes: (append: AppendRunEvent) => T, onLost?: () => void): T {
    const events: NewRunEvent[] = []
    const result = this.db.transaction(() => changes((event) => { events.push(event) }))()
    if (events.length) this.writer.append(events, onLost)
    return result
  }

  flushed(): Promise<void> | null {
    return this.writer.flushed()
  }

  prepare(now: number): Promise<void> {
    return this.prepareDb(this.db, now)
  }

  private async read(method: string, params: unknown): Promise<{ value: any; body?: Buffer }> {
    await this.writer.flushed()
    return this.writer.call(method, params)
  }

  /** For the answers that carry stored text: they are JSON in the body. */
  private async readBody(method: string, params: unknown): Promise<unknown> {
    return JSON.parse((await this.read(method, params)).body!.toString("utf8"))
  }

  // Old rows are read before the first await throughout: the database may be closed afterwards.

  async replayPage(runId: string, afterSeq: number, limit: number): Promise<RunEventPage> {
    const old = hasOldRows(this.db) ? this.old.replayPage(runId, afterSeq, limit) : { rows: [], more: false }
    const { rows: fresh, more } = await this.writer.answer(
      async (): Promise<RunEventPage> => {
        const { value, body } = await this.read("events.replay", { runId, afterSeq, limit })
        const { seqs, types, more } = value as { seqs: number[]; types: string[]; more: boolean }
        const lines = body?.length ? body.toString("utf8").split("\n") : []
        return { rows: seqs.map((seq, i) => ({ seq, type: types[i]!, payload: lines[i]! })), more }
      },
      (file) => file.replayPage(runId, afterSeq, limit) as RunEventPage,
      { rows: [], more: false },
    )
    if (!old.rows.length) return { rows: fresh, more }
    // Nothing past the end of a source that has more: the next page starts there.
    const end = Math.min(old.more ? old.rows.at(-1)!.seq : Infinity, more ? fresh.at(-1)!.seq : Infinity)
    const all = inOrder(old.rows, fresh).filter((row) => row.seq <= end)
    return { rows: all.slice(0, limit), more: old.more || more || all.length > limit }
  }

  async payloads(runId: string): Promise<string[]> {
    const payloads: string[] = []
    for (let after = 0, more = true; more; ) {
      const page = await this.replayPage(runId, after, PAGE)
      for (const row of page.rows) payloads.push(row.payload)
      more = page.more && page.rows.length > 0
      after = page.rows.at(-1)?.seq ?? after
    }
    return payloads
  }

  async toolEvents(runId: string): Promise<RunToolEvents> {
    const old = hasOldRows(this.db) ? this.old.toolEvents(runId) : { events: [], maxSeq: 0 }
    const fresh = await this.writer.answer(
      async () => (await this.read("events.toolEvents", { runId })).value as RunToolEvents,
      (file) => file.toolEvents(runId) as RunToolEvents,
      { events: [], maxSeq: 0 },
    )
    return { events: [...old.events, ...fresh.events].sort((a, b) => a.seq - b.seq), maxSeq: Math.max(old.maxSeq, fresh.maxSeq) }
  }

  toolStepReader(): (runId: string) => TaskStep | null {
    const old = hasOldRows(this.db) ? this.old.toolStepReader() : null
    const file = this.writer.options.direct?.() ? this.writer.options.file?.()?.toolStepReader() : null
    return (runId) => this.writer.toolSteps.get(runId) ?? newerStep(file?.(runId) ?? null, old?.(runId) ?? null)
  }

  private async askLiveSteps(query: LiveStepQuery): Promise<LiveStepRows> {
    const value = (await this.readBody("events.liveSteps", query)) as {
      events: number; last: number | null; childLast: Array<number | null>; calls: LiveCallRow[]; total: number
      results: LiveResultRow[]; words: Array<{ delta: unknown }>; wordSeqs: number[]
    }
    return {
      eventCount: value.events,
      lastEventAt: value.childLast.reduce(newest, value.last),
      calls: value.calls.reverse(),
      total: value.total,
      results: value.results,
      textDeltas: value.words.reverse().map((row) => row.delta),
      textSeqs: value.wordSeqs.reverse(),
    }
  }

  async liveStepRows(query: LiveStepQuery): Promise<LiveStepRows> {
    const old = hasOldRows(this.db) ? this.old.liveStepRows(query) : null
    // Switched in the middle of a run, a call and its result are in different files.
    const also = old ? alsoAnswering(query, old.calls) : query
    const fresh = await this.writer.answer(() => this.askLiveSteps(also), (file) => file.liveStepRows(also) as LiveStepRows, NO_STEPS)
    if (!old || (!old.eventCount && old.lastEventAt === null)) return fresh
    const answered = fresh.calls.length && this.db.open ? this.old.liveStepRows(alsoAnswering(query, fresh.calls)).results : old.results
    const words = inOrder(
      old.textSeqs.map((seq, i) => ({ seq, delta: old.textDeltas[i] })),
      fresh.textSeqs.map((seq, i) => ({ seq, delta: fresh.textDeltas[i] })),
    ).slice(-60)
    return {
      eventCount: old.eventCount + fresh.eventCount,
      lastEventAt: newest(old.lastEventAt, fresh.lastEventAt),
      calls: inOrder(old.calls, fresh.calls).slice(-query.callsLimit),
      total: old.total + fresh.total,
      results: [...answered, ...fresh.results],
      textDeltas: words.map((word) => word.delta),
      textSeqs: words.map((word) => word.seq),
    }
  }

  async usageReader(runIds: readonly string[]): Promise<(runId: string) => RunUsage | null> {
    const known = new Map<string, RunUsage>()
    /** The last `seq` the profile database has of a run with usage there. */
    const oldSeq = new Map<string, number>()
    if (hasOldRows(this.db)) {
      const old = this.old.usageReader()
      const last = this.db.prepare("SELECT MAX(seq) FROM run_events WHERE run_id = ?").pluck()
      for (const runId of runIds) {
        const usage = old(runId)
        if (!usage) continue
        known.set(runId, usage)
        oldSeq.set(runId, last.get(runId) as number)
      }
    }
    for (let from = 0; from < runIds.length; from += PAGE) {
      const ids = runIds.slice(from, from + PAGE)
      const usage = await this.writer.answer(
        async () => ((await this.read("events.usage", { runIds: ids })).value as { usage: Array<RunUsage | null> }).usage,
        (file) => ids.map(file.usageReader(ids) as (runId: string) => RunUsage | null),
        [],
      )
      for (const [i, found] of usage.entries()) {
        if (!found) continue
        const before = oldSeq.get(ids[i]!)
        // In both (switched in the middle of the run): the one of the file that has the later events is the newer.
        if (before !== undefined && before > (await this.maxSeq(ids[i]!))) continue
        known.set(ids[i]!, found)
      }
    }
    return (runId) => known.get(runId) ?? null
  }

  private maxSeq(runId: string): Promise<number> {
    return this.writer.answer(
      async () => ((await this.read("events.toolEvents", { runId })).value as RunToolEvents).maxSeq,
      (file) => (file.toolEvents(runId) as RunToolEvents).maxSeq,
      0,
    )
  }

  private async heads(before: number, after: Head | null): Promise<Head[]> {
    const cursor = after ? { lastAt: after.lastAt, runId: after.runId } : null
    const { value } = await this.read("events.heads", { before, after: cursor, limit: PAGE })
    return (value as { heads: Head[] }).heads
  }

  /** Delete the events of these runs; returns how many of the leading ones are now gone and how many events went. */
  async remove(runIds: readonly string[], maxEvents: number): Promise<{ runsDone: number; events: number }> {
    const { value } = await this.read("events.remove", { runIds, maxEvents })
    const removed = value as { runsDone: number; events: number }
    for (const runId of runIds.slice(0, removed.runsDone)) this.writer.toolSteps.delete(runId)
    return removed
  }

  /** The old rows of the profile database first, then this log's: runs that ended before `cutoff`, or are gone. */
  sweep(cutoff: number): RunEventSweep {
    let oldSweep: RunEventSweep | null = this.old.sweep(cutoff)
    let cursor: Head | null = null
    let queue: string[] = []
    let listed = false
    const step = async (batchRuns: number | undefined, batchRows: number | undefined): Promise<SweptRunEvents> => {
      if (oldSweep) {
        const swept = oldSweep.step(batchRuns, batchRows) as SweptRunEvents
        if (!swept.more) oldSweep = null
        return { ...swept, more: true }
      }
      while (!queue.length && !listed) {
        const heads = await this.heads(cutoff, cursor)
        listed = heads.length < PAGE
        cursor = heads.at(-1) ?? cursor
        const rows = this.db
          .prepare(
            `SELECT j.value AS id, r.id IS NULL AS gone, r.status IN (${TERMINAL_STATUS_SQL}) AS ended, COALESCE(r.finished_at, r.updated_at) AS at
               FROM json_each(?) AS j LEFT JOIN runs r ON r.id = j.value`,
          )
          .all(JSON.stringify(heads.map((head) => head.runId))) as Array<{ id: string; gone: number; ended: number | null; at: number | null }>
        queue = rows.filter((row) => row.gone || (row.ended && row.at !== null && row.at < cutoff)).map((row) => row.id)
      }
      if (!queue.length) return { runsSwept: 0, eventsDeleted: 0, more: false }
      const removed = await this.remove(queue.slice(0, batchRuns ?? RUN_RETENTION_BATCH_RUNS), batchRows ?? RUN_RETENTION_BATCH_ROWS)
      queue.splice(0, removed.runsDone)
      return { runsSwept: removed.runsDone, eventsDeleted: removed.events, more: queue.length > 0 || !listed }
    }
    return { step }
  }

  /** Load the newest tool steps, drop the events of deleted runs and add the terminal events a crash lost. */
  async reconcile(now: number): Promise<void> {
    const stored = new Map<string, number>()
    let cursor: Head | null = null
    const gone: string[] = []
    for (;;) {
      const heads = await this.heads(Number.MAX_SAFE_INTEGER, cursor)
      if (!heads.length) break
      const ids = heads.map((head) => head.runId)
      for (const head of heads) stored.set(head.runId, head.lastSeq)
      const missing = this.db
        .prepare("SELECT j.value AS id FROM json_each(?) AS j LEFT JOIN runs r ON r.id = j.value WHERE r.id IS NULL")
        .all(JSON.stringify(ids)) as Array<{ id: string }>
      gone.push(...missing.map((row) => row.id))
      const { rows } = (await this.readBody("events.newestToolRows", { runIds: ids })) as { rows: Array<ToolStepRow | null> }
      rows.forEach((row, i) => {
        const step = row && toolStepFromRow(row)
        if (step && !this.writer.toolSteps.has(ids[i]!)) this.writer.toolSteps.set(ids[i]!, step)
      })
      cursor = heads.at(-1)!
      if (heads.length < PAGE) break
    }
    await this.removeAll(gone)
    this.addMissingTerminalEvents(stored, now)
    await this.writer.flushed()
  }

  async removeAll(runIds: readonly string[]): Promise<void> {
    let from = 0
    while (from < runIds.length) from += (await this.remove(runIds.slice(from, from + PAGE), RUN_RETENTION_BATCH_ROWS)).runsDone
  }

  private addMissingTerminalEvents(stored: ReadonlyMap<string, number>, now: number): void {
    const finished = this.db
      .prepare(
        `SELECT id, status, error_text, last_seq, finished_at FROM runs
          WHERE status IN (${TERMINAL_STATUS_SQL}) AND last_seq > 0 AND finished_at BETWEEN ? AND ?`,
      )
      // one that ended after the look began lost nothing: its own events are on their way
      .all(now - RECONCILE_WINDOW_MS, now) as Array<{ id: string; status: string; error_text: string | null; last_seq: number; finished_at: number }>
    const old = hasOldRows(this.db) ? this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?") : null
    const events: NewRunEvent[] = []
    for (const run of finished) {
      const max = Math.max(stored.get(run.id) ?? 0, old ? (old.get(run.id) as { seq: number }).seq : 0)
      if (max >= run.last_seq) continue
      const add = (seq: number, chunk: { type: string; errorText?: string }) =>
        events.push({ runId: run.id, seq, type: chunk.type, payload: JSON.stringify(chunk), at: run.finished_at })
      if ((run.status === "interrupted" || run.status === "uncertain") && run.error_text && max < run.last_seq - 1) {
        add(run.last_seq - 1, { type: "error", errorText: run.error_text })
      }
      add(run.last_seq, { type: "finish" })
    }
    if (events.length) this.writer.append(events, undefined)
  }
}

export function createRemoteRunEventLog(options: RemoteRunEventLogOptions): RemoteRunEventLog {
  const writer = new Writer(options)
  let timer: ReturnType<typeof setInterval> | null = null
  let removing: Promise<void> | null = null
  const watched = new WeakSet<Database.Database>()

  const watch = (db: Database.Database) => {
    if (watched.has(db)) return
    // Cascades from chats and projects fire it too.
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS deleted_runs (id TEXT NOT NULL);
      CREATE TEMP TRIGGER IF NOT EXISTS note_deleted_run AFTER DELETE ON main.runs
      BEGIN INSERT INTO deleted_runs VALUES (OLD.id); END`)
    watched.add(db)
  }

  const removeDeleted = (db: Database.Database): Promise<void> => {
    if (options.reachable?.() === false) return Promise.resolve()
    removing ??= (async () => {
      watch(db)
      const ids = (db.prepare("SELECT id FROM temp.deleted_runs").all() as Array<{ id: string }>).map((row) => row.id)
      if (!ids.length) return
      await log(db).removeAll(ids)
      db.prepare("DELETE FROM temp.deleted_runs WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids))
    })().finally(() => { removing = null })
    return removing
  }

  const prepare = async (db: Database.Database, now: number) => {
    watch(db)
    if (!timer) {
      timer = setInterval(() => {
        if (!db.open) return
        removeDeleted(db).catch((error) => (options.log ?? console.warn)(`[runs] could not remove the events of deleted runs: ${String(error)}`))
      }, options.deletedSweepMs ?? DELETED_SWEEP_MS)
      timer.unref?.()
    }
    if (options.reachable?.() !== false) await log(db).reconcile(now)
  }

  const log = (db: Database.Database) => new RemoteLog(writer, db, prepare)

  return {
    forDatabase: log,
    removeDeleted,
    stop: () => {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}
