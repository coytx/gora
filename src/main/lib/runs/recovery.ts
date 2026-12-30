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
 * then daily. A batch is bounded in rows and time: the old events are cold on
 * disk, and deleting them holds the thread.
 */
import type Database from "better-sqlite3"
import { readRuntimeLease } from "../../runtime/lease"
import { getSqlite } from "../db"
import { isDemoMode } from "../demo"
import { markTasksBlockedByInterruptedRun } from "../project-orchestrator/repository"
import type { RunStatus, RunTarget } from "./registry"

import { resumeInterruptedApiTurns } from "../agent-kit/resume"
import { keepInterruptedEngineAnswers } from "../engines/interrupted"
import { transcriptsSync } from "../transcripts/store"
import { isPromise, runEventLog, syncOnly, type RunEventSweep, type RunToolEvents, type SweptRunEvents, type ToolEventRow } from "./event-log"
import { deleteRunEvents, expiredRunIds, RUN_RETENTION_BATCH_RUNS } from "./event-log-sqlite"
import { loadAnswerFromRunEvents, type InterruptedAnswer } from "./interrupted-turn"

export { RUN_RETENTION_BATCH_ROWS, RUN_RETENTION_BATCH_RUNS } from "./event-log-sqlite"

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
/**
 * With a separate event log the events of the last moments before a crash may be lost after viewers saw them: the
 * terminal events then leave room, so that a viewer's cursor is still behind them.
 */
const LOST_EVENTS_SEQ_GAP = 1_000
/** A server does not wait longer than this for the housekeeping of its event log before it recovers runs. */
const PREPARE_WAIT_MS = 15_000
/** The rest of the server runs for this long between two batches. */
const RETENTION_PAUSE_MS = 100

const sqlList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ")

// ── dangling tool calls ──────────────────────────────────────────────────────

export interface DanglingToolCall {
  toolCallId: string
  toolName: string
  /** Sequence number of the `tool-input-available` event. */
  seq: number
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
  /** Tool events read beforehand, by run id (a log that cannot answer synchronously); an Error: why they could not be. */
  toolEvents?: ReadonlyMap<string, RunToolEvents | Error>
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

  const events = runEventLog(db)
  const updateRun = db.prepare(
    `UPDATE runs
        SET status = ?, error_text = ?, uncertainty = ?, last_seq = ?, finished_at = ?, updated_at = ?
      WHERE id = ? AND status IN (${sqlList(NON_TERMINAL_RUN_STATUSES)})`,
  )

  const reconcile = (row: LeftoverRunRow): RecoveredRun => events.write((append): RecoveredRun => {
    const found = options.toolEvents?.get(row.id) ?? syncOnly(events.toolEvents(row.id))
    // Without its events nobody knows what the run was doing: it is left for the next start.
    if (found instanceof Error) throw found
    const dangling = findDanglingToolCalls(found.events)
    const uncertainty = dangling.length > 0 ? describeUncertainty(dangling) : null
    const status: RecoveredRun["status"] = uncertainty ? "uncertain" : "interrupted"
    const errorText = uncertainty ? `${INTERRUPTED_BY_RESTART}: ${uncertainty}` : INTERRUPTED_BY_RESTART
    const at = now()

    // Terminal events after the newest persisted one (last_seq normally equals it).
    const base = Math.max(row.last_seq, found.maxSeq) + (events.shared ? 0 : LOST_EVENTS_SEQ_GAP)
    append({ runId: row.id, seq: base + 1, type: "error", payload: JSON.stringify({ type: "error", errorText }), at })
    append({ runId: row.id, seq: base + 2, type: "finish", payload: JSON.stringify({ type: "finish" }), at })
    updateRun.run(status, errorText, uncertainty, base + 2, at, at, row.id)
    const streamIdsCleared = transcriptsSync(db).releaseStream(row.sub_chat_id, row.id)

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
    keepRecoveredWork(db, result)
    return result
  } catch (error) {
    console.error("[runs] recovery of interrupted runs failed:", error)
    return null
  }
}

/**
 * `recoverInterruptedRunsOnStartup` for any event log: a separate one is read before the (synchronous) reconciliation
 * and the rebuilt answers after it. Resolves before anything may start a run.
 */
export async function recoverRunsOnStartup(options: RecoverOnStartupOptions = {}): Promise<RecoverInterruptedRunsResult | null> {
  if (isDemoMode()) return recoverInterruptedRunsOnStartup(options)
  try {
    const db = (options.sqlite ?? getSqlite)()
    const events = runEventLog(db)
    if (events.shared) return recoverInterruptedRunsOnStartup(options)
    // Housekeeping of the log: the runs are reconciled without it when it fails or takes long, and it is retried at the
    // next start.
    const prepared = Promise.resolve(events.prepare(Date.now())).catch((error) => console.warn("[runs] the event log could not be prepared:", error))
    await Promise.race([prepared, new Promise<void>((resolve) => setTimeout(resolve, PREPARE_WAIT_MS).unref?.())])
    const epoch = options.epoch ?? readRuntimeLease(db)?.epoch ?? 0
    const leftover = db
      .prepare(`SELECT id FROM runs WHERE status IN (${sqlList(NON_TERMINAL_RUN_STATUSES)}) AND owner_epoch <= ?`)
      .all(epoch) as Array<{ id: string }>
    const toolEvents = new Map<string, RunToolEvents | Error>()
    for (const { id } of leftover) {
      try {
        toolEvents.set(id, await events.toolEvents(id))
      } catch (error) {
        toolEvents.set(id, error instanceof Error ? error : new Error(String(error)))
      }
    }
    const result = recoverInterruptedRuns({ db, epoch, now: () => Date.now(), log: options.log, toolEvents })
    await events.flushed()
    const answers = new Map<string, InterruptedAnswer | null>()
    for (const run of result.runs) {
      try {
        answers.set(run.runId, await loadAnswerFromRunEvents(db, run.runId))
      } catch (error) {
        console.warn(`[runs] could not read the interrupted turn of run ${run.runId}:`, error)
      }
    }
    keepRecoveredWork(db, result, (runId) => answers.get(runId) ?? null)
    return result
  } catch (error) {
    console.error("[runs] recovery of interrupted runs failed:", error)
    return null
  }
}

/** What follows the reconciliation: the partial answers go into their chats, parked tasks go to the task runner. */
function keepRecoveredWork(
  db: Database.Database,
  result: RecoverInterruptedRunsResult,
  rebuild?: (runId: string) => InterruptedAnswer | null,
): void {
  // An API agent's interrupted turn keeps what it had done, with a way to go on (agent-kit/resume.ts).
  resumeInterruptedApiTurns(db, result.runs, { rebuild })
  // The other engines: the answer so far goes into the chat, and the next turn continues the same session.
  keepInterruptedEngineAnswers(db, result.runs, rebuild)
  const parked = new Map<string, StartupParkedTask>()
  for (const run of result.runs) {
    const runReadOnly = run.danglingToolCalls.every((call) => isReadOnlyToolName(call.toolName))
    for (const taskId of run.blockedTaskIds) {
      const before = parked.get(taskId)
      parked.set(taskId, { taskId, uncertain: (before?.uncertain ?? false) || run.status === "uncertain", readOnly: (before?.readOnly ?? true) && runReadOnly, runId: run.runId })
    }
  }
  parkedAtStartup = [...parked.values()]
}

// ── retention ────────────────────────────────────────────────────────────────

export interface SweepRunEventsOptions {
  db: Database.Database
  now?: () => number
  /** Default 7 days. */
  retentionMs?: number
  /** Terminal runs handled per call. Default `RUN_RETENTION_BATCH_RUNS`. */
  batchRuns?: number
  /** Events deleted per call at most. Default `RUN_RETENTION_BATCH_ROWS`. */
  batchRows?: number
}

export interface SweepRunEventsResult {
  runsSwept: number
  eventsDeleted: number
  /** True when more eligible runs remain for a further batch. */
  more: boolean
}

/**
 * Delete the `run_events` of up to `batchRuns` terminal runs that finished
 * before `now - retentionMs`, at most `batchRows` events (one transaction).
 * `runs` rows are kept, and so is the transcript in `sub_chats.messages`.
 */
export function sweepRunEvents(options: SweepRunEventsOptions): SweepRunEventsResult {
  const { db } = options
  const now = options.now ?? (() => Date.now())
  const retentionMs = options.retentionMs ?? RUN_EVENT_RETENTION_MS
  const batchRuns = Math.max(1, Math.floor(options.batchRuns ?? RUN_RETENTION_BATCH_RUNS))
  const candidates = expiredRunIds(db, now() - retentionMs, batchRuns + 1)
  const swept = deleteRunEvents(db, candidates, batchRuns, options.batchRows)
  return { ...swept, more: candidates.length > swept.runsSwept }
}

export interface RunRetentionSweeperOptions {
  sqlite: () => Database.Database
  /** Skip a pass while the database is closed (shutdown). Default: always open. */
  isDatabaseOpen?: () => boolean
  /** Default daily. */
  intervalMs?: number
  retentionMs?: number
  batchRuns?: number
  batchRows?: number
  now?: () => number
  log?: (message: string) => void
}

/**
 * Sweep at startup and then every `intervalMs`, in bounded batches with a
 * pause between them. Returns the stop function.
 */
export function startRunRetentionSweeper(options: RunRetentionSweeperOptions): () => void {
  const log = options.log ?? ((message: string) => console.log(message))
  const intervalMs = options.intervalMs ?? RUN_RETENTION_SWEEP_INTERVAL_MS
  let stopped = false
  let pendingBatch: ReturnType<typeof setTimeout> | null = null

  let running = false
  const pass = () => {
    // A pass still going covers this one.
    if (stopped || running || pendingBatch || !(options.isDatabaseOpen?.() ?? true)) return
    let runs = 0
    let events = 0
    let sweep: RunEventSweep | null = null
    const finishPass = () => {
      running = false
      if (runs > 0) {
        log(
          `[runs] retention: deleted ${events} event(s) of ${runs} run(s) older than ` +
            `${Math.round((options.retentionMs ?? RUN_EVENT_RETENTION_MS) / 86_400_000)}d`,
        )
      }
    }
    const failed = (error: unknown) => {
      console.warn("[runs] retention sweep failed:", error)
      finishPass()
    }
    const swept = (step: SweptRunEvents) => {
      runs += step.runsSwept
      events += step.eventsDeleted
      if (!step.more) return finishPass()
      if (stopped) return
      pendingBatch = setTimeout(batch, RETENTION_PAUSE_MS)
      pendingBatch.unref?.()
    }
    const batch = () => {
      pendingBatch = null
      if (stopped || !(options.isDatabaseOpen?.() ?? true)) { running = false; return }
      try {
        const cutoff = (options.now?.() ?? Date.now()) - (options.retentionMs ?? RUN_EVENT_RETENTION_MS)
        sweep ??= runEventLog(options.sqlite()).sweep(cutoff)
        const step = sweep.step(options.batchRuns, options.batchRows)
        if (isPromise(step)) step.then(swept, failed).catch(failed)
        else swept(step)
      } catch (error) {
        failed(error)
      }
    }
    running = true
    batch()
  }

  pass()
  const timer = setInterval(pass, intervalMs)
  timer.unref?.()
  return () => {
    stopped = true
    clearInterval(timer)
    if (pendingBatch) {
      clearTimeout(pendingBatch)
      pendingBatch = null
    }
  }
}
