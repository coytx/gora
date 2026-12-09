/**
 * Crash recovery and retention of durable runs (server-runtime slice S14,
 * plan §5.5; design "Durable execution and reconnection"; spec "Server
 * restarts after an uncertain tool outcome").
 *
 * A run is driven by the process that accepted it. When that process dies,
 * its `accepted`/`running` rows stay behind with `sub_chats.stream_id` still
 * pointing at them, so a renderer would attach to a run nobody drives.
 * `recoverInterruptedRuns` runs once per process start — after the database
 * is open and BEFORE anything can start a run, on the Electron shell and on
 * the headless server alike — and reconciles every such row from the
 * persisted events alone:
 *
 *  - a tool call recorded as started (`tool-input-available`) with no
 *    `tool-output-available` / `tool-output-error` for the same `toolCallId`
 *    means its effect may or may not have happened → status `uncertain`,
 *    `uncertainty` naming the tool(s). Nothing is replayed: an irreversible
 *    effect is never repeated blindly, and an accepted operation is reported
 *    differently from an unknown completion outcome;
 *  - otherwise → status `interrupted` (the turn stopped; nothing ambiguous).
 *
 * Either way a synthetic `error` + `finish` event is appended so a viewer
 * attaching later gets a terminal replay, `stream_id` is cleared, and a
 * project-orchestrator task driven by the run is parked in the repository's
 * needs-attention status. Recovery never calls an engine, a provider or a
 * tool, and never resumes a provider session. The tasks it parked at startup
 * are handed to the task runner (`takeStartupTaskRecovery`), which queues the
 * merely interrupted ones again and reports the uncertain ones to the
 * project's main chat.
 *
 * Retention: `sweepRunEvents` deletes the `run_events` of terminal runs older
 * than 7 days in bounded batches — the `runs` rows and the transcript in
 * `sub_chats.messages` stay; `startRunRetentionSweeper` runs it at startup and
 * then daily.
 */
import type Database from "better-sqlite3"
import { readRuntimeLease } from "../../runtime/lease"
import { getSqlite } from "../db"
import { isDemoMode } from "../demo"
import { markTasksBlockedByInterruptedRun } from "../project-orchestrator/repository"
import type { RunStatus, RunTarget } from "./registry"

import { resumeInterruptedApiTurns } from "../agent-kit/resume"

export const INTERRUPTED_BY_RESTART = "Interrupted by runtime restart"

export const NON_TERMINAL_RUN_STATUSES: readonly RunStatus[] = ["accepted", "running"]
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "uncertain",
]

export const RUN_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const RUN_RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000
/** Terminal runs whose events are deleted per batch (one short transaction). */
export const RUN_RETENTION_BATCH_RUNS = 200
/** Batches one sweep pass runs at most (the rest waits for the next pass). */
export const RUN_RETENTION_MAX_BATCHES_PER_PASS = 50

const sqlList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ")

// ── dangling tool calls ──────────────────────────────────────────────────────

export interface DanglingToolCall {
  toolCallId: string
  toolName: string
  /** Sequence number of the `tool-input-available` event. */
  seq: number
}

interface ToolEventRow {
  seq: number
  type: string
  /** The whole event as JSON, or ... */
  payload?: string
  /** ... just the two fields this needs, read by SQLite (a tool output can be megabytes: it is not loaded into the heap). */
  toolCallId?: unknown
  toolName?: unknown
}

/**
 * Tool calls whose input was handed to the tool (`tool-input-available`) with
 * no result (`tool-output-available` / `tool-output-error`) recorded for the
 * same `toolCallId`, in event order. A `tool-input-start` alone is not one:
 * the input was still streaming and the tool had not been invoked.
 */
export function findDanglingToolCalls(events: Iterable<ToolEventRow>): DanglingToolCall[] {
  const open = new Map<string, DanglingToolCall>()
  for (const row of events) {
    let chunk: { type?: unknown; toolCallId?: unknown; toolName?: unknown }
    if (row.payload === undefined) chunk = { toolCallId: row.toolCallId, toolName: row.toolName }
    else {
      try {
        chunk = JSON.parse(row.payload) as typeof chunk
      } catch {
        continue
      }
    }
    const toolCallId = typeof chunk.toolCallId === "string" ? chunk.toolCallId : null
    if (!toolCallId) continue
    if (row.type === "tool-input-available") {
      open.set(toolCallId, {
        toolCallId,
        toolName: typeof chunk.toolName === "string" && chunk.toolName ? chunk.toolName : "unknown tool",
        seq: row.seq,
      })
    } else if (row.type === "tool-output-available" || row.type === "tool-output-error") {
      open.delete(toolCallId)
    }
  }
  return [...open.values()].sort((a, b) => a.seq - b.seq)
}

const MAX_NAMED_TOOLS = 5

/** Human-readable `runs.uncertainty`, e.g. "tool Bash (toolCallId=…) had no result before the runtime restarted; …". */
export function describeUncertainty(dangling: readonly DanglingToolCall[]): string {
  const named = dangling.slice(0, MAX_NAMED_TOOLS).map((call) => `${call.toolName} (toolCallId=${call.toolCallId})`)
  const rest = dangling.length - named.length
  const subject = `${dangling.length === 1 ? "tool" : "tools"} ${named.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`
  return `${subject} had no result before the runtime restarted; whether the effect completed is unknown`
}

// ── recovery ─────────────────────────────────────────────────────────────────

export interface RecoverInterruptedRunsOptions {
  db: Database.Database
  /**
   * This runtime's authority epoch (`runtime_lease.epoch`; 0 when the runtime
   * holds no lease, as the Electron shell does). At recovery time no run of
   * this process exists yet, so every non-terminal run with
   * `owner_epoch <= epoch` was left by a previous process. Rows from a higher
   * epoch belong to a newer owner and are left alone.
   */
  epoch: number
  now?: () => number
  log?: (message: string) => void
}

export interface RecoveredRun {
  runId: string
  subChatId: string
  chatId: string
  target: RunTarget
  provider: string
  previousStatus: RunStatus
  status: "interrupted" | "uncertain"
  /** `runs.error_text`: what a viewer sees as the terminal error event. */
  errorText: string
  /** `runs.uncertainty`: null for `interrupted`. */
  uncertainty: string | null
  danglingToolCalls: DanglingToolCall[]
  streamIdsCleared: number
  /** Project-orchestrator tasks parked because this run drove them. */
  blockedTaskIds: string[]
}

export interface RecoverInterruptedRunsResult {
  scanned: number
  interrupted: number
  uncertain: number
  /** Non-terminal runs from a newer epoch (another owner's), untouched. */
  skippedNewerEpoch: number
  /** Rows that could not be reconciled (logged; never block the others). */
  failed: number
  streamIdsCleared: number
  blockedTaskIds: string[]
  runs: RecoveredRun[]
}

interface LeftoverRunRow {
  id: string
  sub_chat_id: string
  chat_id: string
  target: string
  provider: string
  status: string
  owner_epoch: number
  last_seq: number
}

/**
 * Reconcile every `accepted`/`running` run left by a previous process (see
 * module comment). One short transaction per run; never calls an engine.
 */
export function recoverInterruptedRuns(options: RecoverInterruptedRunsOptions): RecoverInterruptedRunsResult {
  const { db, epoch } = options
  const now = options.now ?? (() => Date.now())
  const log = options.log ?? ((message: string) => console.log(message))

  const rows = db
    .prepare(
      `SELECT id, sub_chat_id, chat_id, target, provider, status, owner_epoch, last_seq
         FROM runs
        WHERE status IN (${sqlList(NON_TERMINAL_RUN_STATUSES)})
        ORDER BY created_at ASC`,
    )
    .all() as LeftoverRunRow[]

  const result: RecoverInterruptedRunsResult = {
    scanned: rows.length,
    interrupted: 0,
    uncertain: 0,
    skippedNewerEpoch: 0,
    failed: 0,
    streamIdsCleared: 0,
    blockedTaskIds: [],
    runs: [],
  }
  if (rows.length === 0) return result

  const selectToolEvents = db.prepare(
    `SELECT seq, type,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$.toolCallId') END AS toolCallId,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$.toolName') END AS toolName
       FROM run_events
      WHERE run_id = ? AND type IN ('tool-input-available', 'tool-output-available', 'tool-output-error')
      ORDER BY seq ASC`,
  )
  const selectMaxSeq = db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?")
  const insertEvent = db.prepare(
    "INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
  )
  const updateRun = db.prepare(
    `UPDATE runs
        SET status = ?, error_text = ?, uncertainty = ?, last_seq = ?, finished_at = ?, updated_at = ?
      WHERE id = ? AND status IN (${sqlList(NON_TERMINAL_RUN_STATUSES)})`,
  )
  const clearStreamId = db.prepare("UPDATE sub_chats SET stream_id = NULL WHERE stream_id = ?")

  const reconcile = db.transaction((row: LeftoverRunRow): RecoveredRun => {
    const dangling = findDanglingToolCalls(selectToolEvents.iterate(row.id) as Iterable<ToolEventRow>)
    const uncertainty = dangling.length > 0 ? describeUncertainty(dangling) : null
    const status: RecoveredRun["status"] = uncertainty ? "uncertain" : "interrupted"
    const errorText = uncertainty ? `${INTERRUPTED_BY_RESTART}: ${uncertainty}` : INTERRUPTED_BY_RESTART
    const at = now()

    // Terminal events after the newest persisted one (last_seq normally equals it).
    const persistedMax = (selectMaxSeq.get(row.id) as { seq: number }).seq
    const base = Math.max(row.last_seq, persistedMax)
    insertEvent.run(row.id, base + 1, "error", JSON.stringify({ type: "error", errorText }), at)
    insertEvent.run(row.id, base + 2, "finish", JSON.stringify({ type: "finish" }), at)
    updateRun.run(status, errorText, uncertainty, base + 2, at, at, row.id)
    const streamIdsCleared = clearStreamId.run(row.id).changes

    const blockedTaskIds =
      row.target === "project-task"
        ? markTasksBlockedByInterruptedRun(db, {
            taskSubChatId: row.sub_chat_id,
            taskChatId: row.chat_id,
            reason: errorText,
            now: at,
          })
        : []

    return {
      runId: row.id,
      subChatId: row.sub_chat_id,
      chatId: row.chat_id,
      target: row.target as RunTarget,
      provider: row.provider,
      previousStatus: row.status as RunStatus,
      status,
      errorText,
      uncertainty,
      danglingToolCalls: dangling,
      streamIdsCleared,
      blockedTaskIds,
    }
  })

  for (const row of rows) {
    if (row.owner_epoch > epoch) {
      result.skippedNewerEpoch += 1
      log(
        `[runs] recovery: leaving run=${row.id.slice(-8)} (${row.status}, epoch ${row.owner_epoch} > ${epoch}) to its owner`,
      )
      continue
    }
    let recovered: RecoveredRun
    try {
      recovered = reconcile(row)
    } catch (error) {
      result.failed += 1
      console.error(`[runs] recovery: could not reconcile run ${row.id}:`, error)
      continue
    }
    result.runs.push(recovered)
    result.streamIdsCleared += recovered.streamIdsCleared
    result.blockedTaskIds.push(...recovered.blockedTaskIds)
    if (recovered.status === "uncertain") result.uncertain += 1
    else result.interrupted += 1
    log(
      `[runs] recovery: run=${row.id.slice(-8)} sub=${row.sub_chat_id.slice(-8)} ${row.status} → ${recovered.status}` +
        (recovered.uncertainty ? ` (${recovered.uncertainty})` : "") +
        (recovered.blockedTaskIds.length > 0 ? ` task(s) parked: ${recovered.blockedTaskIds.join(", ")}` : ""),
    )
  }

  log(
    `[runs] recovery: ${result.scanned} leftover run(s): ${result.interrupted} interrupted, ${result.uncertain} uncertain` +
      (result.skippedNewerEpoch > 0 ? `, ${result.skippedNewerEpoch} owned by a newer epoch` : "") +
      (result.failed > 0 ? `, ${result.failed} failed` : ""),
  )
  return result
}

/** Project tasks this start parked with their dead run; `uncertain`: a tool call of that run had no recorded result. */
export interface StartupParkedTask {
  taskId: string
  uncertain: boolean
  /** Every cut-off tool call was a read-only one: repeating it is harmless, so the task may continue by itself. */
  readOnly: boolean
  /** The dead run that drove the task. */
  runId: string
}

const READ_ONLY_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "NotebookRead", "TodoWrite", "ToolSearch", "server_status"])

/** A tool call whose repetition cannot change anything (never Bash, Task, edits or MCP actions: their effect is unknown). */
export function isReadOnlyToolName(name: string): boolean {
  return READ_ONLY_TOOLS.has(name) || /^mcp__.*__(?:get|list|read|status|search)(?:_|$)/i.test(name)
}

let parkedAtStartup: StartupParkedTask[] = []

/**
 * The tasks the startup recovery of this process parked, handed over once to
 * the project task runner. Tasks parked by an earlier start are not in it:
 * only what this restart interrupted is resumed or reported.
 */
export function takeStartupTaskRecovery(): StartupParkedTask[] {
  const parked = parkedAtStartup
  parkedAtStartup = []
  return parked
}

export interface RecoverOnStartupOptions {
  /** Defaults to the open profile database. */
  sqlite?: () => Database.Database
  /** Defaults to the `runtime_lease` epoch (0 when no runtime ever held one). */
  epoch?: number
  log?: (message: string) => void
}

/**
 * Startup entry for both runtimes: reconcile leftover runs against the open
 * profile database. Never throws — a failure is logged, the runtime starts
 * anyway (the rows then stay reconcilable on the next start).
 */
export function recoverInterruptedRunsOnStartup(
  options: RecoverOnStartupOptions = {},
): RecoverInterruptedRunsResult | null {
  // Demo mode: seeded accepted/running runs stay as they are (no
  // interrupted/uncertain rewrite, no task parked as needs-attention).
  if (isDemoMode()) {
    console.log("[runs] demo mode: startup run recovery skipped")
    return null
  }
  try {
    const db = (options.sqlite ?? getSqlite)()
    const epoch = options.epoch ?? readRuntimeLease(db)?.epoch ?? 0
    const result = recoverInterruptedRuns({ db, epoch, now: () => Date.now(), log: options.log })
    // An API agent's interrupted turn keeps what it had done, with a way to go on (agent-kit/resume.ts).
    resumeInterruptedApiTurns(db, result.runs)
    const parked = new Map<string, StartupParkedTask>()
    for (const run of result.runs) {
      const runReadOnly = run.danglingToolCalls.every((call) => isReadOnlyToolName(call.toolName))
      for (const taskId of run.blockedTaskIds) {
        const before = parked.get(taskId)
        parked.set(taskId, { taskId, uncertain: (before?.uncertain ?? false) || run.status === "uncertain", readOnly: (before?.readOnly ?? true) && runReadOnly, runId: run.runId })
      }
    }
    parkedAtStartup = [...parked.values()]
    return result
  } catch (error) {
    console.error("[runs] recovery of interrupted runs failed:", error)
    return null
  }
}

// ── retention ────────────────────────────────────────────────────────────────

export interface SweepRunEventsOptions {
  db: Database.Database
  now?: () => number
  /** Default 7 days. */
  retentionMs?: number
  /** Terminal runs handled per call. Default `RUN_RETENTION_BATCH_RUNS`. */
  batchRuns?: number
}

export interface SweepRunEventsResult {
  runsSwept: number
  eventsDeleted: number
  /** True when more eligible runs remain for a further batch. */
  more: boolean
}

/**
 * Delete the `run_events` of up to `batchRuns` terminal runs that finished
 * before `now - retentionMs` (one transaction). `runs` rows are kept, and so is
 * the transcript in `sub_chats.messages`.
 */
export function sweepRunEvents(options: SweepRunEventsOptions): SweepRunEventsResult {
  const { db } = options
  const now = options.now ?? (() => Date.now())
  const retentionMs = options.retentionMs ?? RUN_EVENT_RETENTION_MS
  const batchRuns = Math.max(1, Math.floor(options.batchRuns ?? RUN_RETENTION_BATCH_RUNS))
  const cutoff = now() - retentionMs

  const sweep = db.transaction((): SweepRunEventsResult => {
    const candidates = db
      .prepare(
        `SELECT r.id FROM runs r
          WHERE r.status IN (${sqlList(TERMINAL_RUN_STATUSES)})
            AND COALESCE(r.finished_at, r.updated_at) < ?
            AND EXISTS (SELECT 1 FROM run_events e WHERE e.run_id = r.id)
          ORDER BY COALESCE(r.finished_at, r.updated_at) ASC
          LIMIT ?`,
      )
      .all(cutoff, batchRuns + 1) as Array<{ id: string }>
    const batch = candidates.slice(0, batchRuns)
    const remove = db.prepare("DELETE FROM run_events WHERE run_id = ?")
    let eventsDeleted = 0
    for (const candidate of batch) eventsDeleted += remove.run(candidate.id).changes
    return { runsSwept: batch.length, eventsDeleted, more: candidates.length > batchRuns }
  })
  return sweep()
}

export interface RunRetentionSweeperOptions {
  sqlite: () => Database.Database
  /** Skip a pass while the database is closed (shutdown). Default: always open. */
  isDatabaseOpen?: () => boolean
  /** Default daily. */
  intervalMs?: number
  retentionMs?: number
  batchRuns?: number
  now?: () => number
  log?: (message: string) => void
}

/**
 * Sweep at startup and then every `intervalMs`, in bounded batches that yield
 * to the event loop between them. Returns the stop function.
 */
export function startRunRetentionSweeper(options: RunRetentionSweeperOptions): () => void {
  const log = options.log ?? ((message: string) => console.log(message))
  const intervalMs = options.intervalMs ?? RUN_RETENTION_SWEEP_INTERVAL_MS
  let stopped = false
  let pendingBatch: NodeJS.Immediate | null = null

  const pass = () => {
    if (stopped || !(options.isDatabaseOpen?.() ?? true)) return
    let runs = 0
    let events = 0
    let batches = 0
    const finishPass = () => {
      if (runs > 0) {
        log(
          `[runs] retention: deleted ${events} event(s) of ${runs} run(s) older than ` +
            `${Math.round((options.retentionMs ?? RUN_EVENT_RETENTION_MS) / 86_400_000)}d`,
        )
      }
    }
    const batch = () => {
      pendingBatch = null
      if (stopped || !(options.isDatabaseOpen?.() ?? true)) return
      try {
        const swept = sweepRunEvents({
          db: options.sqlite(),
          now: options.now,
          retentionMs: options.retentionMs,
          batchRuns: options.batchRuns,
        })
        runs += swept.runsSwept
        events += swept.eventsDeleted
        batches += 1
        if (swept.more && batches < RUN_RETENTION_MAX_BATCHES_PER_PASS) {
          pendingBatch = setImmediate(batch)
          return
        }
      } catch (error) {
        console.warn("[runs] retention sweep failed:", error)
      }
      finishPass()
    }
    batch()
  }

  pass()
  const timer = setInterval(pass, intervalMs)
  timer.unref?.()
  return () => {
    stopped = true
    clearInterval(timer)
    if (pendingBatch) {
      clearImmediate(pendingBatch)
      pendingBatch = null
    }
  }
}
