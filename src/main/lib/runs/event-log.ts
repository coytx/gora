/**
 * The log of run events (`run_events`): the one door every reader and writer goes through.
 *
 * Two implementations. The default keeps the rows in the profile database (event-log-sqlite.ts): a write is one
 * transaction with the caller's `runs` changes and every read is synchronous. The other keeps them in a log of its own,
 * owned by another process (event-log-remote.ts): writes leave after the `runs` transaction and reads may be promises.
 * Callers therefore treat a read as `Awaitable` and never assume a promise: with the default nothing is deferred.
 */
import type Database from "better-sqlite3"
import { SqliteRunEventLog } from "./event-log-sqlite"
import type { ReplayRow } from "./replay"
import type { RunUsage } from "./run-usage"
import type { TaskStep } from "./tool-step"

export type Awaitable<T> = T | Promise<T>

export function isPromise<T>(value: Awaitable<T>): value is Promise<T> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === "function"
}

export function andThen<T, R>(value: Awaitable<T>, next: (value: T) => R): Awaitable<R> {
  return isPromise(value) ? value.then(next) : next(value)
}

/** For the synchronous callers that only ever run against the profile database. */
export function syncOnly<T>(value: Awaitable<T>): T {
  if (isPromise(value)) throw new Error("This read of run events is asynchronous with the configured log")
  return value
}

export interface NewRunEvent {
  runId: string
  seq: number
  type: string
  /** `JSON.stringify` of the chunk. */
  payload: string
  at: number
}

export interface RunEventPage {
  rows: ReplayRow[]
  /** Ask again after the last row. */
  more: boolean
}

export interface ToolEventRow {
  seq: number
  type: string
  /** The whole event as JSON, or ... */
  payload?: string
  /** ... just the two fields this needs, read by SQLite (a tool output can be megabytes: it is not loaded into the heap). */
  toolCallId?: unknown
  toolName?: unknown
}

export interface RunToolEvents {
  events: ToolEventRow[]
  /** The newest `seq` of the run, 0 without events. */
  maxSeq: number
}

/** A `tool-input-available` event as the live panel reads it (`json_extract` values). */
export interface LiveCallRow {
  seq: number
  at: number
  id: unknown
  tool: unknown
  file_path?: unknown
  path?: unknown
  command?: unknown
  pattern?: unknown
  url?: unknown
  query?: unknown
  description?: unknown
  prompt?: unknown
  acp_title?: unknown
  proxy?: unknown
}

export interface LiveResultRow {
  type: string
  id: unknown
  body: unknown
  error_text: unknown
}

export interface LiveStepQuery {
  runId: string
  childRunIds: readonly string[]
  callsLimit: number
  /** A result payload of this many characters or more is not read. */
  outputPayloadMax: number
  /** Also the results of these calls, whose input is in another log, from `resultsFrom` on. */
  resultIds?: readonly string[]
  resultsFrom?: number
}

export interface LiveStepRows {
  eventCount: number
  /** The newest event of the run or of the given children. */
  lastEventAt: number | null
  /** The newest calls, oldest first. */
  calls: LiveCallRow[]
  /** Distinct calls of the whole run. */
  total: number
  results: LiveResultRow[]
  /** `delta` of the newest text deltas, oldest first. */
  textDeltas: unknown[]
  /** Their `seq`s: what tells their order among those of another log. */
  textSeqs: number[]
}

export interface SweptRunEvents {
  runsSwept: number
  eventsDeleted: number
  more: boolean
}

/** One retention pass over the runs that were old when it began. */
export interface RunEventSweep {
  step(batchRuns: number | undefined, batchRows: number | undefined): Awaitable<SweptRunEvents>
}

export type AppendRunEvent = (event: NewRunEvent) => void

export interface RunEventLog {
  /** True when the events are rows of the database that holds `runs`: a write is one transaction with the changes there. */
  readonly shared: boolean
  /**
   * Run `changes` in one transaction of the profile database and store what it appends: inside that transaction when
   * `shared`, else handed to the log once it has committed (nothing is stored when it throws). `onLost` is called if the
   * log then fails to store them; a shared log throws from `write` instead.
   */
  write<T>(changes: (append: AppendRunEvent) => T, onLost?: () => void): T
  /** Resolves once everything written so far is stored (or given up, `onLost` called); null when there is nothing to wait for. */
  flushed(): Promise<void> | null
  /** Called once per process before recovery. */
  prepare(now: number): Awaitable<void>
  replayPage(runId: string, afterSeq: number, limit: number): Awaitable<RunEventPage>
  /** Payloads of a run in `seq` order; iterate once. */
  payloads(runId: string): Awaitable<Iterable<string>>
  toolEvents(runId: string): Awaitable<RunToolEvents>
  /** Reads the newest tool call of a run, synchronously with either log; null when there is no log to read. */
  toolStepReader(): ((runId: string) => TaskStep | null) | null
  liveStepRows(query: LiveStepQuery): Awaitable<LiveStepRows>
  /** `runIds`: the runs the returned function will be asked about. */
  usageReader(runIds: readonly string[]): Awaitable<(runId: string) => RunUsage | null>
  /** Retention of runs that ended before `cutoff`. */
  sweep(cutoff: number): RunEventSweep
}

let installed: ((db: Database.Database) => RunEventLog) | null = null

/** The log of the runs recorded in `db`. */
export function runEventLog(db: Database.Database): RunEventLog {
  return installed ? installed(db) : new SqliteRunEventLog(db)
}

/** Install another log for this process (null: back to the profile database). Before recovery, never during runs. */
export function setRunEventLog(log: ((db: Database.Database) => RunEventLog) | null): void {
  installed = log
}
