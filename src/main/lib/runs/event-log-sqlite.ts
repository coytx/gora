/** The run event log in the profile database itself: the table `run_events` of `agents.db`. */
import type Database from "better-sqlite3"
import type { AppendRunEvent, LiveCallRow, LiveResultRow, LiveStepQuery, LiveStepRows, RunEventLog, RunEventPage, RunEventSweep, RunToolEvents, ToolEventRow } from "./event-log"
import type { ReplayRow } from "./replay"
import { tokensOf, type RunUsage } from "./run-usage"
import { toolStepFromRow, type TaskStep, type ToolStepRow } from "./tool-step"

/** Terminal runs whose events are deleted per batch (one short transaction). */
export const RUN_RETENTION_BATCH_RUNS = 200
/** Events deleted per batch at most (a run with more goes over several batches). */
export const RUN_RETENTION_BATCH_ROWS = 2_000
/** A batch stops after this long, whatever it still may delete. */
const RETENTION_BATCH_MS = 50
/** Events deleted between two looks at the clock. */
const RETENTION_CHUNK_ROWS = 200

/** `runs.status` values after which a run's events may age out. */
export const TERMINAL_STATUS_SQL = "'completed', 'failed', 'cancelled', 'interrupted', 'uncertain'"

/** Terminal runs finished before `cutoff` that still have events, oldest first (`limit` -1: all of them). */
export function expiredRunIds(db: Database.Database, cutoff: number, limit: number): string[] {
  const rows = db
    .prepare(
      `SELECT r.id FROM runs r
        WHERE r.status IN (${TERMINAL_STATUS_SQL})
          AND COALESCE(r.finished_at, r.updated_at) < ?
          AND EXISTS (SELECT 1 FROM run_events e WHERE e.run_id = r.id)
        ORDER BY COALESCE(r.finished_at, r.updated_at) ASC
        LIMIT ?`,
    )
    .all(cutoff, limit) as Array<{ id: string }>
  return rows.map((row) => row.id)
}

/** One batch over the head of `runIds` (one transaction); `runsSwept` of them have no events left. */
export function deleteRunEvents(
  db: Database.Database,
  runIds: readonly string[],
  batchRuns: number | undefined,
  batchRows: number | undefined,
): { runsSwept: number; eventsDeleted: number } {
  const maxRuns = Math.min(runIds.length, Math.max(1, Math.floor(batchRuns ?? RUN_RETENTION_BATCH_RUNS)))
  const maxRows = Math.max(1, Math.floor(batchRows ?? RUN_RETENTION_BATCH_ROWS))
  return db.transaction(() => {
    const remove = db.prepare("DELETE FROM run_events WHERE rowid IN (SELECT rowid FROM run_events WHERE run_id = ? LIMIT ?)")
    const startedAt = Date.now()
    let runsSwept = 0
    let eventsDeleted = 0
    while (runsSwept < maxRuns && eventsDeleted < maxRows && (eventsDeleted === 0 || Date.now() - startedAt < RETENTION_BATCH_MS)) {
      const limit = Math.min(RETENTION_CHUNK_ROWS, maxRows - eventsDeleted)
      const deleted = remove.run(runIds[runsSwept], limit).changes
      eventsDeleted += deleted
      if (deleted < limit) runsSwept += 1
    }
    return { runsSwept, eventsDeleted }
  })()
}

export class SqliteRunEventLog implements RunEventLog {
  readonly shared = true

  constructor(private readonly db: Database.Database) {}

  write<T>(changes: (append: AppendRunEvent) => T): T {
    return this.db.transaction(() => {
      let insert: Database.Statement | null = null
      return changes((event) => {
        insert ??= this.db.prepare("INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
        insert.run(event.runId, event.seq, event.type, event.payload, event.at)
      })
    })()
  }

  flushed(): null {
    return null
  }

  prepare(): void {}

  replayPage(runId: string, afterSeq: number, limit: number): RunEventPage {
    const rows = this.db
      .prepare("SELECT seq, type, payload FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
      .all(runId, afterSeq, limit) as ReplayRow[]
    return { rows, more: rows.length === limit }
  }

  /** Streamed row by row: a long run has tens of megabytes of events, which must not all sit in the heap at once. */
  *payloads(runId: string): Iterable<string> {
    const rows = this.db
      .prepare("SELECT payload FROM run_events WHERE run_id = ? ORDER BY seq ASC")
      .iterate(runId) as Iterable<{ payload: string }>
    for (const row of rows) yield row.payload
  }

  toolEvents(runId: string): RunToolEvents {
    const events = this.db
      .prepare(
        `SELECT seq, type,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$.toolCallId') END AS toolCallId,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$.toolName') END AS toolName
       FROM run_events
      WHERE run_id = ? AND type IN ('tool-input-available', 'tool-output-available', 'tool-output-error')
      ORDER BY seq ASC`,
      )
      .all(runId) as ToolEventRow[]
    const { seq } = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?").get(runId) as { seq: number }
    return { events, maxSeq: seq }
  }

  toolStepReader(): ((runId: string) => TaskStep | null) | null {
    let statement: Database.Statement
    try {
      statement = this.db.prepare(`
    SELECT json_extract(payload, '$.toolName') AS tool, created_at AS at,
      json_extract(payload, '$.input.file_path') AS file_path, json_extract(payload, '$.input.path') AS path,
      json_extract(payload, '$.input.command') AS command, json_extract(payload, '$.input.pattern') AS pattern,
      json_extract(payload, '$.input.url') AS url, json_extract(payload, '$.input.query') AS query,
      json_extract(payload, '$.input.description') AS description,
      CASE WHEN json_extract(payload, '$.toolName') LIKE 'acp%dynamic_tool' THEN payload END AS proxy
    FROM run_events WHERE run_id = ? AND type = 'tool-input-available' AND json_valid(payload)
    ORDER BY seq DESC LIMIT 1
  `)
    } catch {
      return null // a profile without the runs tables has no steps
    }
    return (runId) => {
      const row = statement.get(runId) as ToolStepRow | undefined
      return row ? toolStepFromRow(row) : null
    }
  }

  liveStepRows({ runId, childRunIds, callsLimit, outputPayloadMax, resultIds = [], resultsFrom }: LiveStepQuery): LiveStepRows {
    const db = this.db
    const stats = db.prepare("SELECT COUNT(*) AS n, MAX(created_at) AS last FROM run_events WHERE run_id = ?").get(runId) as { n: number; last: number | null }
    let lastEventAt = stats.last
    for (const child of childRunIds) {
      const row = db.prepare("SELECT MAX(created_at) AS last FROM run_events WHERE run_id = ?").get(child) as { last: number | null }
      if (row.last !== null && (lastEventAt === null || row.last > lastEventAt)) lastEventAt = row.last
    }
    const calls = db.prepare(`
    SELECT seq, created_at AS at, json_extract(payload, '$.toolCallId') AS id, json_extract(payload, '$.toolName') AS tool,
      json_extract(payload, '$.input.file_path') AS file_path, json_extract(payload, '$.input.path') AS path,
      json_extract(payload, '$.input.command') AS command, json_extract(payload, '$.input.pattern') AS pattern,
      json_extract(payload, '$.input.url') AS url, json_extract(payload, '$.input.query') AS query,
      json_extract(payload, '$.input.description') AS description, json_extract(payload, '$.input.prompt') AS prompt,
      json_extract(payload, '$.input._acpTitle') AS acp_title,
      CASE WHEN json_extract(payload, '$.toolName') LIKE 'acp%dynamic_tool' THEN payload END AS proxy
    FROM run_events WHERE run_id = ? AND type = 'tool-input-available' AND json_valid(payload)
    ORDER BY seq DESC LIMIT ?
  `).all(runId, callsLimit) as LiveCallRow[]
    calls.reverse()
    const total = (db.prepare("SELECT COUNT(DISTINCT json_extract(payload, '$.toolCallId')) AS n FROM run_events WHERE run_id = ? AND type = 'tool-input-available'").get(runId) as { n: number }).n
    let results: LiveResultRow[] = []
    const from = Math.min(calls[0]?.seq ?? Infinity, resultsFrom ?? Infinity)
    if (Number.isFinite(from)) {
      // Only the results of the calls the panel shows: a run's tail can hold hundreds of other (large) results.
      const callIds = [...new Set([...calls.flatMap((call) => (typeof call.id === "string" && call.id ? [call.id] : [])), ...resultIds])]
      results = db.prepare(`
      SELECT type, json_extract(payload, '$.toolCallId') AS id,
        CASE WHEN length(payload) < ${Math.floor(outputPayloadMax)} THEN payload END AS body, json_extract(payload, '$.errorText') AS error_text
      FROM run_events
      WHERE run_id = ? AND type IN ('tool-output-available', 'tool-output-error') AND seq >= ? AND json_valid(payload)
        AND json_extract(payload, '$.toolCallId') IN (${callIds.map(() => "?").join(",") || "NULL"})
    `).all(runId, from, ...callIds) as LiveResultRow[]
    }
    const words = db.prepare("SELECT seq, json_extract(payload, '$.delta') AS delta FROM run_events WHERE run_id = ? AND type = 'text-delta' AND json_valid(payload) ORDER BY seq DESC LIMIT 60").all(runId) as Array<{ seq: number; delta: unknown }>
    words.reverse()
    return { eventCount: stats.n, lastEventAt, calls, total, results, textDeltas: words.map((row) => row.delta), textSeqs: words.map((row) => row.seq) }
  }

  /** Read newest first through the primary key and only when asked: the last usage-bearing metadata of a run is its total. */
  usageReader(): (runId: string) => RunUsage | null {
    const events = this.db.prepare(
      `SELECT payload FROM run_events
      WHERE run_id = ? AND type = 'message-metadata' AND payload LIKE '%Tokens%'
      ORDER BY seq DESC`,
    )
    return (runId) => {
      for (const row of events.iterate(runId)) {
        const usage = tokensOf((row as { payload: string }).payload)
        if (usage) return usage
      }
      return null
    }
  }

  sweep(cutoff: number): RunEventSweep {
    // Looked up once per pass: finding them reads every old run's row.
    let queue: string[] | null = null
    return {
      step: (batchRuns, batchRows) => {
        queue ??= expiredRunIds(this.db, cutoff, -1)
        const swept = deleteRunEvents(this.db, queue, batchRuns, batchRows)
        queue.splice(0, swept.runsSwept)
        return { ...swept, more: queue.length > 0 }
      },
    }
  }
}
