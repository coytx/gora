/**
 * The events process as a test stands it in: the methods of gora-events over an in-memory database, answering on a later
 * turn, with failures on demand. Its queries are the SQLite log's own (the Rust side is held to the same rows by its
 * golden test).
 */
import Database from "better-sqlite3"
import type { EventsClient } from "../event-log-remote"
import { SqliteRunEventLog } from "../event-log-sqlite"

export function createFakeEventsClient() {
  const db = new Database(":memory:")
  db.exec(`CREATE TABLE run_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL,
    created_at INTEGER NOT NULL, PRIMARY KEY (run_id, seq))`)
  const log = new SqliteRunEventLog(db)
  const state = {
    opened: false,
    /** Appends that fail before one succeeds again (Infinity: the process stays broken). */
    failAppends: 0,
    /** Held until resolved: appends are not answered. */
    gate: null as Promise<void> | null,
    calls: [] as string[],
  }
  const heads = () =>
    db.prepare("SELECT run_id AS runId, COUNT(*) AS events, MAX(created_at) AS lastAt, MAX(seq) AS lastSeq FROM run_events GROUP BY run_id ORDER BY lastAt, run_id")
      .all() as Array<{ runId: string; events: number; lastAt: number; lastSeq: number }>
  const newestToolRow = (runId: string) =>
    db.prepare(`SELECT json_extract(payload, '$.toolName') AS tool, created_at AS at,
      json_extract(payload, '$.input.file_path') AS file_path, json_extract(payload, '$.input.path') AS path,
      json_extract(payload, '$.input.command') AS command, json_extract(payload, '$.input.pattern') AS pattern,
      json_extract(payload, '$.input.url') AS url, json_extract(payload, '$.input.query') AS query,
      json_extract(payload, '$.input.description') AS description,
      CASE WHEN json_extract(payload, '$.toolName') LIKE 'acp%dynamic_tool' THEN payload END AS proxy
      FROM run_events WHERE run_id = ? AND type = 'tool-input-available' AND json_valid(payload) ORDER BY seq DESC LIMIT 1`).get(runId) ?? null
  const inBody = (value: unknown) => ({ value: {}, body: Buffer.from(JSON.stringify(value), "utf8") })
  const fail = (code: string) => Object.assign(new Error(`fake events: ${code}`), { code })

  const handle = async (method: string, p: any, body?: Buffer): Promise<{ value: unknown; body?: Buffer }> => {
    state.calls.push(method)
    if (method === "events.open") { state.opened = true; return { value: { setAside: null } } }
    if (!state.opened) throw fail("EVENTS_NOT_OPEN")
    switch (method) {
      case "events.append": {
        if (state.gate) await state.gate
        if (state.failAppends > 0) { state.failAppends -= 1; throw fail("EVENTS_DB") }
        const lines = body!.toString("utf8").split("\n")
        const insert = db.prepare("INSERT OR IGNORE INTO run_events VALUES (?, ?, ?, ?, ?)")
        const conflicts: Array<[string, number]> = []
        ;(p.rows as Array<[string, number, string, number]>).forEach(([runId, seq, type, at], i) => {
          if (insert.run(runId, seq, type, lines[i], at).changes) return
          const held = db.prepare("SELECT payload FROM run_events WHERE run_id = ? AND seq = ?").get(runId, seq) as { payload: string }
          if (held.payload !== lines[i]) conflicts.push([runId, seq])
        })
        return { value: { conflicts } }
      }
      case "events.replay": {
        const page = log.replayPage(p.runId, p.afterSeq, p.limit)
        return {
          value: { seqs: page.rows.map((r) => r.seq), types: page.rows.map((r) => r.type), more: page.more },
          body: Buffer.from(page.rows.map((r) => r.payload).join("\n"), "utf8"),
        }
      }
      case "events.toolEvents":
        return { value: log.toolEvents(p.runId) }
      case "events.newestToolRows":
        return inBody({ rows: (p.runIds as string[]).map(newestToolRow) })
      case "events.liveSteps": {
        const rows = log.liveStepRows(p)
        return inBody({
          events: rows.eventCount, last: rows.lastEventAt, childLast: [], calls: [...rows.calls].reverse(), total: rows.total,
          results: rows.results, words: [...rows.textDeltas].reverse().map((delta) => ({ delta })), wordSeqs: [...rows.textSeqs].reverse(),
        })
      }
      case "events.usage": {
        const read = log.usageReader()
        return { value: { usage: (p.runIds as string[]).map(read) } }
      }
      case "events.heads": {
        const after = p.after as { lastAt: number; runId: string } | null
        const rows = heads().filter((h) => h.lastAt < p.before && (!after || h.lastAt > after.lastAt || (h.lastAt === after.lastAt && h.runId > after.runId)))
        return { value: { heads: rows.slice(0, p.limit) } }
      }
      case "events.remove": {
        let events = 0
        for (const runId of p.runIds as string[]) events += db.prepare("DELETE FROM run_events WHERE run_id = ?").run(runId).changes
        return { value: { runsDone: p.runIds.length, events } }
      }
      default:
        throw fail("EVENTS_REQUEST")
    }
  }
  // Answers cross a process boundary: never in the caller's turn, never the same objects.
  const client: EventsClient = {
    call: async (method, params, body) => {
      const sent = JSON.parse(JSON.stringify(params))
      await new Promise<void>((resolve) => setImmediate(resolve))
      return handle(method, sent, body)
    },
  }
  const rows = (runId: string) =>
    db.prepare("SELECT seq, type, payload FROM run_events WHERE run_id = ? ORDER BY seq").all(runId) as Array<{ seq: number; type: string; payload: string }>
  return { client, state, db, rows, restart: () => { state.opened = false }, close: () => db.close() }
}
