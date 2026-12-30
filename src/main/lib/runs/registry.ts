/**
 * Durable run registry (server-runtime slice S11, plan §5.2–5.3; design
 * "Durable execution and reconnection"; spec "Durable run identity and event
 * replay").
 *
 * The runtime that executes an agent turn owns it; a UI subscription is only a
 * viewer. The registry therefore separates:
 *
 *  - `start(spec)`: in one SQLite transaction, look the request up by
 *    `(subChatId, clientMessageId)`. Same id + same request hash → the existing
 *    run is returned (`deduplicated: true`), no new user message, no second
 *    execution. Same id + different payload → CONFLICT. Otherwise the `runs`
 *    row is inserted as `accepted`, the user message is appended to
 *    `sub_chats.messages`, `sub_chats.stream_id` is set to the run id, and the
 *    engine is scheduled. Acceptance is durable before any provider call.
 *    One run per sub-chat is active: a newer start supersedes (cancels) the
 *    older run exactly like the old `activeSessions` map did.
 *  - `attach(runId, afterSeq, viewer)`: snapshot, then the persisted events
 *    with `seq > afterSeq`, then live events; completes after the terminal
 *    event. Detaching never touches the engine.
 *  - `cancel(runId)`: aborts the engine's AbortController; the engine saves its
 *    partial parts (today's save-on-abort path) and the run ends `cancelled`.
 *
 * Termination order: the engine saves message state (the save of the answer
 * also releases `stream_id`, see engine.ts) → one transaction saves terminal
 * status, clears `stream_id` if it is still set and appends the `finish` event → viewers
 * receive committed events and complete. A client that sees
 * `finish` can trust `sub_chats.messages`.
 *
 * Engine-agnostic: the engine is a function in the spec. Every chat engine
 * (Claude, Codex, the ACP engines, OpenAI-compatible endpoints) reaches it
 * through the shared pipeline in engine.ts (`startEngineRun`); the project
 * orchestrator (target `project-task`) and subagent children (`startChildRun`) too.
 *
 * Events go through event-log.ts. By default they are rows of the same database, written in the same transactions as
 * `runs`. With a log of its own (another process, another file) the order is: the `runs` change commits, then the
 * events are handed over. So the two can differ after a crash, always with `runs` ahead or the log ahead by events
 * no commit needed: start writes no events; `runs.last_seq` is refreshed every few seconds and at the end; before a
 * run is finished the registry waits until the log has stored what the engine emitted (a loss makes it `uncertain`);
 * startup recovery appends a missing `finish` to a finished run and closes unfinished ones beyond any lost `seq`.
 * A viewer may then see an event a moment before it is stored (the weaker rule of a separate log).
 *
 * Child runs (S12): a run with target `subagent` is spawned by a parent turn's
 * Task tool and recorded with `parentRunId`. It lives under the parent's
 * sub-chat for lineage but never claims that sub-chat: it does not supersede
 * the parent, does not own `sub_chats.stream_id`, and persists no user
 * message — the parent's transcript is untouched by its children.
 *
 * Lease fencing (S14): every accepted run records `owner_epoch` (the runtime
 * lease epoch, `ownerEpoch` option). Once the runtime lost its lease
 * (`isFenced()` / `fence()`), `start` is refused and the active runs stop
 * accepting and persisting events — the new owner reconciles their rows
 * (recovery.ts); viewers still receive the in-memory terminal event.
 */
import { isServiceJobNote } from "../../../shared/service-jobs"
import { getRedactorForChat } from "../secrets/redactor"
import { TRPCError } from "@trpc/server"
import type Database from "better-sqlite3"
import { createHash, randomUUID } from "node:crypto"
import { getRuntime } from "../../runtime"
import { RUN_STATUS_CHANGED_CHANNEL, type RunStatusChangedPayload } from "../../../shared/run-status-events"
import type { UIMessageChunk } from "../claude/types"
import { getSqlite, isDatabaseOpen } from "../db"
import { transcriptsSync } from "../transcripts/store"
import { endPrivateDisclosureExecution } from "./private-tool-results"
import { createReplayCompactor, REPLAY_PAGE_ROWS } from "./replay"
import { andThen, isPromise, runEventLog, type Awaitable, type RunEventLog } from "./event-log"
import { createRunSink, type RunSink } from "./sink"
import { maxRunEventBytes, persistedEventPayload } from "./run-memory"
import { engineDisplayName, type FirstOutputHint, firstOutputTimeoutFor, firstOutputTimeoutMessage, lastLogLine } from "./first-output"
import { tm } from "../i18n"
import { cancelIntentUntil, clearCancelIntent, markCancelIntent } from "./cancel-intent"
import { stampDeviceActionChunk } from "../device/device-action-wire"
import { getDeviceRequestBroker } from "../device/device-requests"

export type RunStatus =
  | "accepted"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "uncertain"

export type RunTarget = "workspace" | "hub" | "document" | "project-task" | "subagent"

export interface RunRecord {
  id: string
  clientMessageId: string
  requestHash: string
  subChatId: string
  chatId: string
  target: RunTarget
  provider: string
  status: RunStatus
  ownerEpoch: number
  lastSeq: number
  providerSessionId: string | null
  errorText: string | null
  uncertainty: string | null
  acceptedAt: number
  startedAt: number | null
  finishedAt: number | null
  createdAt: number
  updatedAt: number
  /** The run whose Task tool spawned this one (subagent lineage); null for top-level turns. */
  parentRunId: string | null
  /**
   * Concrete model id the provider reported for this run (e.g. `claude-opus-5-5`
   * for the requested alias `opus`; migration 0044). Null until the provider
   * reports it, and for providers that do not.
   */
  resolvedModel: string | null
}

/** A persisted user message (AI SDK UIMessage shape, `role: "user"`). */
export interface RunUserMessage {
  id: string
  role: "user"
  parts: unknown[]
  metadata?: unknown
}

/** What the engine reports when it returns. */
export interface RunOutcome {
  status: "completed" | "failed" | "cancelled" | "interrupted"
  errorText?: string | null
  providerSessionId?: string | null
  /** The protocol `finish` chunk to send as the terminal event (defaults to `{type:"finish"}`). */
  finishChunk?: UIMessageChunk | null
}

export interface RunEngineContext {
  runId: string
  subChatId: string
  chatId: string
  /** Owned by the registry; the engine hands it to the provider SDK. */
  abortController: AbortController
  signal: AbortSignal
  sink: RunSink
  /** The user message persisted by `start` (null when the spec had none). */
  userMessage: RunUserMessage | null
  /** True while no newer run has superseded this one for its sub-chat. */
  isAuthoritative(): boolean
  /**
   * Record the concrete model id the provider resolved (audit only; the
   * requested alias stays in `input_json`). Never throws.
   */
  recordResolvedModel?(model: string): void
  /**
   * Record the provider session as soon as it is known, not only with the
   * outcome: a turn that ends without an answer (interrupted, failed) still
   * tells the next one which session to continue. Never throws.
   */
  recordProviderSessionId?(sessionId: string): void
  /**
   * Hand the registry a way to read the last lines the engine's agent wrote to its log (stderr). The
   * first-output watchdog quotes the last one when it fails a run that produced nothing. Never throws.
   */
  recordDiagnostics?(read: () => string | null): void
}

export type RunEngine = (context: RunEngineContext) => Promise<RunOutcome>

export interface StartRunSpec {
  /** Stable id of the user message (renderer UIMessage.id); the dedupe key with `subChatId`. */
  clientMessageId: string
  /**
   * Preferred `runs.id`. The Codex/ACP transports and the subagent service
   * already mint a per-turn `runId` that their cancel paths compare against,
   * so honouring it keeps those checks exact. A fresh id is generated when
   * omitted or already taken.
   */
  runId?: string
  subChatId: string
  chatId: string
  target: RunTarget
  provider: string
  /** Lineage: the run whose Task tool spawned this one (subagent runs). */
  parentRunId?: string | null
  /** Engine input minus image bytes; persisted as `input_json.input`. */
  input: Record<string, unknown>
  /** sha256 of the canonical request. Defaults to `hashRunRequest({subChatId, provider, input})`. */
  requestHash?: string
  /**
   * User message to persist before the engine starts. The transcript's
   * trailing user message is reused when it carries the same text (a resend
   * after a failed turn — the rule every engine applied before S11).
   */
  userMessage: RunUserMessage | null
  /**
   * Engine-specific resend detection: given the transcript's trailing user
   * message, is this turn a resend of it? Defaults to "same text parts".
   * Codex/ACP compare text plus inlined file contents (their pre-S12 rule).
   */
  isResendOf?: (lastUserMessage: RunUserMessage) => boolean
  engine: RunEngine
  /**
   * The run is started by the system (a background notification, the agent's own turn), not by the
   * owner: it must never take the sub-chat from a run that is active. Checked synchronously with the
   * start; a busy sub-chat throws `SubChatBusyError` and nothing is persisted.
   */
  onlyIfIdle?: boolean
  /**
   * Called when the engine did not stop after an abort and the registry is
   * about to close the run itself: save what the run produced so far (its
   * events are flushed) before the terminal event. Never for a run whose
   * engine returned.
   */
  salvage?: () => Promise<void> | void
  /** The engine as the owner knows it (a custom agent's label); the first-output message names it. Defaults to the provider id. */
  engineLabel?: string
  /**
   * Called with the chat message when the first-output watchdog fails the run (the engine produced
   * no event at all in time), before the engine is aborted: persist it, so the error stays in the
   * transcript and the chat keeps this engine selected.
   */
  onFirstOutputTimeout?: (message: string) => void
  /**
   * Called with the run's error once the run is settled as failed (an engine error with no recovery, however the engine's stream
   * ended): persist it as the turn's answer when none was saved, so a reload on any device shows why the turn did not answer.
   */
  onFailed?: (errorText: string) => void
}

/** `StartRunSpec.onlyIfIdle` on a sub-chat that has an active run. */
export class SubChatBusyError extends Error {
  constructor(readonly subChatId: string) {
    super(`Sub-chat ${subChatId} has an active run`)
    this.name = "SubChatBusyError"
  }
}

export interface StartRunResult {
  runId: string
  status: RunStatus
  lastSeq: number
  deduplicated: boolean
}

export type RunViewerEvent =
  | { type: "snapshot"; run: RunRecord; messageRevision: number }
  | { type: "event"; seq: number; event: UIMessageChunk }

export interface RunViewer {
  next(event: RunViewerEvent): void
  complete(): void
  /**
   * The replay of a long run failed after `attach` returned (it continues on
   * later event-loop turns). Without this the viewer is completed instead.
   */
  error?(error: unknown): void
}

export interface RunAttachment {
  run: RunRecord
  /** Remove this viewer. Never aborts the engine. */
  detach(): void
}

export interface RunRegistryOptions {
  sqlite?: () => Database.Database
  isDatabaseOpen?: () => boolean
  now?: () => number
  runtimeKind?: () => string
  /** Coalescing policy of the run sink (plan §5.3). */
  flushIntervalMs?: number
  maxBufferBytes?: number
  log?: (message: string) => void
  /**
   * Authority epoch stamped on accepted runs (`runs.owner_epoch`). Defaults to
   * the `runtime_lease` row's epoch (0 when no runtime ever held one). The
   * server passes its lease's epoch.
   */
  ownerEpoch?: () => number
  /**
   * True once this runtime lost its lease to another owner (the server passes
   * `() => lease.fenced`). Checked on every start and every persisted write.
   */
  isFenced?: () => boolean
  /**
   * How long `cancel`/`fail` waits for the engine to stop after the abort
   * before the registry closes the run itself (default 10 s). A provider that
   * ignores the abort (hung ACP agent, killed process) must not keep a run
   * `running` forever.
   */
  cancelGraceMs?: number
  /**
   * A running run with no engine events (its own or an active descendant's)
   * for this long is failed by the watchdog — unless it is waiting for the
   * owner's answer or has a live background task. Default 60 min; 0 disables.
   * Overridable with GORA_RUN_STALL_TIMEOUT_MS.
   */
  stallTimeoutMs?: number
  /**
   * How long a run whose only silent wait is a background task may stay silent
   * before the watchdog fails it (default 6 h). A job that never ends, or a CLI
   * that hung while one lives, must not hold a run forever. A question to the
   * owner has its own wait (Settings) and is not capped here.
   */
  backgroundWaitMaxMs?: number
  /** Watchdog sweep period (default 60 s). */
  watchdogIntervalMs?: number
  /**
   * How long a run may emit no stream event at all after its engine started before it is failed
   * (default 120 s for custom/local ACP engines, 300 s for cloud engines: first-output.ts; 0
   * disables). A number applies to every provider. Overridable with GORA_RUN_FIRST_OUTPUT_TIMEOUT_MS.
   */
  firstOutputTimeoutMs?: number | ((provider: string, hint?: FirstOutputHint) => number)
}

const DEFAULT_CANCEL_GRACE_MS = 10_000
/** With a separate event log, how often a running run's `last_seq` and `updated_at` are refreshed (a write per run, not per event). */
const WATERMARK_INTERVAL_MS = 5_000
const DEFAULT_STALL_TIMEOUT_MS = 60 * 60_000
const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000
const DEFAULT_BACKGROUND_WAIT_MAX_MS = 6 * 60 * 60_000

function envStallTimeoutMs(): number | undefined {
  const raw = process.env.GORA_RUN_STALL_TIMEOUT_MS
  if (raw === undefined || raw.trim() === "") return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

interface PendingViewerEvent {
  seq: number
  chunk: UIMessageChunk
  next: PendingViewerEvent | null
}

interface ViewerEntry {
  cursor: number
  viewer: RunViewer
  replaying: boolean
  pendingHead: PendingViewerEvent | null
  pendingTail: PendingViewerEvent | null
}

/** Characters of text the turn's user message carries (parts of type text; other parts count a little). */
function promptCharsOf(message: RunUserMessage | null): number | undefined {
  if (!message || !Array.isArray(message.parts)) return undefined
  let chars = 0
  for (const part of message.parts) {
    const text = (part as { text?: unknown } | null)?.text
    chars += typeof text === "string" ? text.length : 200
  }
  return chars || undefined
}

interface ActiveRun {
  record: RunRecord
  controller: AbortController
  sink: RunSink
  viewers: Set<ViewerEntry>
  cancelReason: string | null
  settled: boolean
  /** An append/status transaction failed; do not trust a successful engine outcome. */
  persistenceFailed: boolean
  /** Bytes persisted for this run so far (run-memory.ts caps a run's total). */
  eventBytes: number
  /** When `runs.last_seq` was last written (separate event log only). */
  watermarkAt: number
  /** The run was stopped for writing more than the cap. */
  outputLimitHit: boolean
  /** False for child (subagent) runs: they never hold the sub-chat's active slot. */
  claimsSubChat: boolean
  done: Promise<RunRecord>
  resolveDone: (record: RunRecord) => void
  /** Last time the engine emitted (or the run started); drives the stall watchdog. */
  lastActivityAt: number
  /**
   * What the run is entitled to wait on without emitting anything: questions
   * to the owner still unanswered and background tasks still running. The
   * stall watchdog leaves such a run alone.
   */
  silentWaits: Set<string>
  /** Tool calls announced and not yet answered: call id -> when it began (a long command is silent but not hung). */
  liveToolCalls: Map<string, number>
  /** The tool name of each call in `liveToolCalls` (the stall watchdog's grace depends on the tool). */
  liveToolNames: Map<string, string>
  /** The text of the last `error` event the engine emitted; a run that "completed" after one did not succeed. */
  lastErrorText: string | null
  /** Status to record if the engine never returns after `terminate` (failed for crash/stall). */
  forcedStatus: RunOutcome["status"] | null
  forceTimer: ReturnType<typeof setTimeout> | null
  salvage: (() => Promise<void> | void) | null
  /** The engine emitted at least one stream event (the first-output watch ends with it). */
  sawEvent: boolean
  firstOutputTimer: ReturnType<typeof setTimeout> | null
  engineLabel: string | null
  onFirstOutputTimeout: ((message: string) => void) | null
  onFailed: ((errorText: string) => void) | null
  diagnostics: (() => string | null) | null
}

/**
 * Follow the chunks that open and close a silent wait: a question to the owner
 * (`ask-user-question` until its result or timeout) and a background task (the
 * `BackgroundTask` part of a `run_in_background` shell or Monitor until its
 * notification).
 */
function trackSilentWait(waits: Set<string>, chunk: UIMessageChunk): void {
  const c = chunk as { type: string; toolUseId?: unknown; toolCallId?: unknown; toolName?: unknown }
  if (c.type === "ask-user-question") {
    if (typeof c.toolUseId === "string") waits.add(`question:${c.toolUseId}`)
  } else if (c.type === "ask-user-question-result" || c.type === "ask-user-question-timeout") {
    waits.delete(`question:${String(c.toolUseId)}`)
  } else if (c.type === "tool-input-available") {
    if (c.toolName === "BackgroundTask" && typeof c.toolCallId === "string") waits.add(`task:${c.toolCallId}`)
  } else if (c.type === "tool-approval-request") {
    // A tool call that waits for someone to approve it is a live call, but a silent one: the person, not the tool, is slow.
    if (typeof c.toolCallId === "string") waits.add(`approval:${c.toolCallId}`)
  } else if (c.type === "tool-output-available" || c.type === "tool-output-error") {
    waits.delete(`task:${String(c.toolCallId)}`)
    waits.delete(`approval:${String(c.toolCallId)}`)
  }
}

function isErrorFinish(chunk: UIMessageChunk | null | undefined): boolean {
  return (chunk as { finishReason?: unknown } | null | undefined)?.finishReason === "error"
}

/** The tool calls in flight and the last error an engine reported, as the chunks pass (see `ActiveRun`). */
function trackRunSignals(run: Pick<ActiveRun, "liveToolCalls" | "liveToolNames" | "lastErrorText">, chunk: UIMessageChunk, now: number): void {
  const c = chunk as { type: string; toolCallId?: unknown; toolName?: unknown; errorText?: unknown }
  if (c.type === "tool-input-available") {
    // Work after an error means the engine recovered (a retry went through): the error is no longer the run's outcome.
    run.lastErrorText = null
    if (typeof c.toolCallId === "string" && c.toolName !== "BackgroundTask" && !run.liveToolCalls.has(c.toolCallId)) {
      run.liveToolCalls.set(c.toolCallId, now)
      if (typeof c.toolName === "string") run.liveToolNames.set(c.toolCallId, c.toolName)
    }
  } else if (c.type === "text-delta") {
    const delta = (chunk as unknown as { delta?: unknown }).delta
    if (typeof delta === "string" && delta.trim()) run.lastErrorText = null
  } else if (c.type === "tool-output-available" || c.type === "tool-output-error") {
    if (typeof c.toolCallId === "string") { run.liveToolCalls.delete(c.toolCallId); run.liveToolNames.delete(c.toolCallId) }
  } else if (c.type === "error" || c.type === "auth-error") {
    run.lastErrorText = typeof c.errorText === "string" && c.errorText ? c.errorText : "Engine error"
  }
}

/**
 * Chunks an engine emits on its own as soon as its stream opens (`start`, `start-step`, step ends,
 * message metadata): they say nothing about the model, so they do not end the first-output watch.
 */
export function isEnvelopeChunk(chunk: UIMessageChunk): boolean {
  const type = (chunk as { type?: unknown }).type
  return type === "start" || type === "start-step" || type === "finish-step" || type === "message-metadata"
}

/** Child runs are recorded under their parent's sub-chat without claiming it. */
function claimsSubChatSlot(target: RunTarget): boolean {
  return target !== "subagent"
}

type RunRow = {
  id: string
  client_message_id: string
  request_hash: string
  sub_chat_id: string
  chat_id: string
  target: string
  provider: string
  status: string
  owner_epoch: number
  last_seq: number
  provider_session_id: string | null
  error_text: string | null
  uncertainty: string | null
  accepted_at: number
  started_at: number | null
  finished_at: number | null
  created_at: number
  updated_at: number
  parent_run_id: string | null
  resolved_model: string | null
}

const RUN_COLUMNS =
  "id, client_message_id, request_hash, sub_chat_id, chat_id, target, provider, status, owner_epoch, last_seq, " +
  "provider_session_id, error_text, uncertainty, accepted_at, started_at, finished_at, created_at, updated_at, parent_run_id, " +
  "resolved_model"

// i18n-ignore: stored with the run, same text for every UI language
const RUN_OUTPUT_LIMIT_ERROR = "The run produced more output than one run may keep (the limit protects the server's memory); it was stopped"
const RUN_PERSISTENCE_ERROR = "Run storage failed; execution stopped and provider or tool effects may be incomplete"

function rowToRecord(row: RunRow): RunRecord {
  return {
    id: row.id,
    clientMessageId: row.client_message_id,
    requestHash: row.request_hash,
    subChatId: row.sub_chat_id,
    chatId: row.chat_id,
    target: row.target as RunTarget,
    provider: row.provider,
    status: row.status as RunStatus,
    ownerEpoch: row.owner_epoch,
    lastSeq: row.last_seq,
    providerSessionId: row.provider_session_id,
    errorText: row.error_text,
    uncertainty: row.uncertainty,
    acceptedAt: row.accepted_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    parentRunId: row.parent_run_id ?? null,
    resolvedModel: row.resolved_model ?? null,
  }
}

/** JSON with recursively sorted object keys and no `undefined` members. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const member = (value as Record<string, unknown>)[key]
      if (member !== undefined) sorted[key] = sortKeys(member)
    }
    return sorted
  }
  return value
}

/** sha256 of the canonical JSON of the request identity. */
export function hashRunRequest(request: unknown): string {
  return createHash("sha256").update(canonicalJson(request)).digest("hex")
}

/** Text of a user message's text parts (null when it has none). */
export function userMessageText(message: unknown): string | null {
  const parts = (message as { parts?: unknown[] } | null)?.parts
  if (!Array.isArray(parts)) return null
  const texts = parts
    .filter((part): part is { type: "text"; text: string } =>
      !!part && typeof part === "object" && (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
  return texts.length > 0 ? texts.join("\n") : null
}

export class RunRegistry {
  private readonly active = new Map<string, ActiveRun>()
  private readonly activeBySubChat = new Map<string, ActiveRun>()
  private readonly sqlite: () => Database.Database
  private readonly dbOpen: () => boolean
  private readonly now: () => number
  private readonly runtimeKind: () => string
  private readonly flushIntervalMs: number | undefined
  private readonly maxBufferBytes: number | undefined
  private readonly log: (message: string) => void
  private readonly ownerEpoch: () => number
  private readonly leaseFenced: () => boolean
  private fencedByCall = false
  private readonly cancelGraceMs: number
  private readonly stallTimeoutMs: number
  private readonly backgroundWaitMaxMs: number
  private readonly watchdogIntervalMs: number
  private readonly firstOutputTimeoutMs: (provider: string, hint?: FirstOutputHint) => number
  private watchdog: ReturnType<typeof setInterval> | null = null

  constructor(options: RunRegistryOptions = {}) {
    this.sqlite = options.sqlite ?? (() => getSqlite())
    this.dbOpen = options.isDatabaseOpen ?? (() => isDatabaseOpen())
    this.now = options.now ?? (() => Date.now())
    this.runtimeKind = options.runtimeKind ?? (() => getRuntime().host.kind)
    this.flushIntervalMs = options.flushIntervalMs
    this.maxBufferBytes = options.maxBufferBytes
    this.log = options.log ?? ((message) => console.log(message))
    this.ownerEpoch = options.ownerEpoch ?? (() => this.readLeaseEpoch())
    this.leaseFenced = options.isFenced ?? (() => false)
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS
    this.stallTimeoutMs = options.stallTimeoutMs ?? envStallTimeoutMs() ?? DEFAULT_STALL_TIMEOUT_MS
    this.backgroundWaitMaxMs = options.backgroundWaitMaxMs ?? DEFAULT_BACKGROUND_WAIT_MAX_MS
    this.watchdogIntervalMs = options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS
    const firstOutput = options.firstOutputTimeoutMs
    this.firstOutputTimeoutMs = typeof firstOutput === "number" ? () => firstOutput : firstOutput ?? firstOutputTimeoutFor
  }

  // ── fencing ──────────────────────────────────────────────────────────────

  /** True once this runtime may no longer write runs (lease lost or `fence()` called). */
  isFenced(): boolean {
    return this.fencedByCall || this.leaseFenced()
  }

  /**
   * The runtime lost its lease: refuse new runs, stop persisting events of the
   * active ones and abort their engines (their rows belong to the new owner's
   * recovery now). Returns how many runs were aborted. Idempotent.
   */
  fence(reason = "Runtime lost its lease"): number {
    if (!this.fencedByCall) {
      this.fencedByCall = true
      this.log(`[runs] fenced: ${reason}`)
    }
    return this.cancelAll(reason)
  }

  // ── start ────────────────────────────────────────────────────────────────

  start(spec: StartRunSpec): StartRunResult {
    if (this.isFenced()) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "This runtime no longer owns the profile (runtime lease lost); the run was not started",
      })
    }
    if (spec.onlyIfIdle && claimsSubChatSlot(spec.target)) {
      const busy = this.activeBySubChat.get(spec.subChatId)
      if (busy && !busy.settled) throw new SubChatBusyError(spec.subChatId)
    }
    const sqlite = this.sqlite()
    const now = this.now()
    const requestHash =
      spec.requestHash ??
      hashRunRequest({ subChatId: spec.subChatId, provider: spec.provider, input: spec.input })

    const accept = sqlite.transaction(():
      | { kind: "existing"; record: RunRecord }
      | { kind: "new"; record: RunRecord; userMessage: RunUserMessage | null } => {
      const existing = sqlite
        .prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE sub_chat_id = ? AND client_message_id = ?`)
        .get(spec.subChatId, spec.clientMessageId) as RunRow | undefined
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `Message ${spec.clientMessageId} was already submitted with a different payload`,
          })
        }
        return { kind: "existing", record: rowToRecord(existing) }
      }

      // A failed terminal write can leave a non-terminal durable row after
      // the engine has been cleaned up. Keep it as an admission barrier even
      // after process restart if startup reconciliation could not write it.
      const unfinished = sqlite.prepare(
        "SELECT id FROM runs WHERE sub_chat_id = ? AND status IN ('accepted', 'running')",
      ).all(spec.subChatId) as Array<{ id: string }>
      if (unfinished.some(row => !this.active.has(row.id) || this.active.get(row.id)!.persistenceFailed)) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "An earlier run requires durable recovery before a new run can start" })
      }

      // Only the last messages are needed (resend check); a run without a user message (a subagent child) only needs the
      // sub-chat to exist.
      const subChat = transcriptsSync(sqlite).lastStored(spec.subChatId, Boolean(spec.userMessage))
      if (!subChat) {
        throw new TRPCError({ code: "NOT_FOUND", message: `Sub-chat not found: ${spec.subChatId}` })
      }

      const claimsSubChat = claimsSubChatSlot(spec.target)
      const runId =
        spec.runId && !sqlite.prepare("SELECT 1 FROM runs WHERE id = ?").get(spec.runId)
          ? spec.runId
          : randomUUID()
      if (spec.runId && runId !== spec.runId) {
        this.log(`[runs] run id ${spec.runId.slice(-8)} already taken; using ${runId.slice(-8)}`)
      }
      sqlite
        .prepare(
          `INSERT INTO runs (${RUN_COLUMNS}, input_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'accepted', ?, 0, NULL, NULL, NULL, ?, NULL, NULL, ?, ?, ?, NULL, ?)`,
        )
        .run(
          runId,
          spec.clientMessageId,
          requestHash,
          spec.subChatId,
          spec.chatId,
          spec.target,
          spec.provider,
          this.ownerEpoch(),
          now,
          now,
          now,
          spec.parentRunId ?? null,
          JSON.stringify({ runtimeKind: this.runtimeKind(), input: spec.input }),
        )

      let userMessage: RunUserMessage | null = null
      if (spec.userMessage) {
        let last: RunUserMessage | undefined
        try {
          // Gora's notes about background jobs may trail the owner's message: they are not an answer to it
          const tail = [subChat.last, subChat.prev, subChat.prev2].find((raw) => raw && !isServiceJobNote(JSON.parse(raw)))
          last = tail ? (JSON.parse(tail) as RunUserMessage) : undefined
        } catch {
          last = undefined
        }
        const text = userMessageText(spec.userMessage)
        const isResend = (candidate: RunUserMessage) =>
          spec.isResendOf ? spec.isResendOf(candidate) : text !== null && userMessageText(candidate) === text
        if (last && last.role === "user" && isResend(last)) {
          // Resend of an already persisted turn: no second user message.
          userMessage = last
          if (claimsSubChat) transcriptsSync(sqlite).claimStream(spec.subChatId, runId)
        } else {
          transcriptsSync(sqlite).append({
            subChatId: spec.subChatId,
            messages: [spec.userMessage],
            returnMessages: false,
            ...(claimsSubChat ? { streamId: runId } : {}),
            updatedAt: new Date(now),
          })
          userMessage = spec.userMessage
        }
      } else if (claimsSubChat) {
        transcriptsSync(sqlite).claimStream(spec.subChatId, runId)
      }

      const row = sqlite.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`).get(runId) as RunRow
      return { kind: "new", record: rowToRecord(row), userMessage }
    })

    const accepted = accept()
    if (accepted.kind === "existing") {
      const live = this.active.get(accepted.record.id)
      const record = live?.record ?? accepted.record
      this.log(`[runs] dedup run=${record.id.slice(-8)} sub=${spec.subChatId.slice(-8)} status=${record.status}`)
      return { runId: record.id, status: record.status, lastSeq: record.lastSeq, deduplicated: true }
    }

    // One active run per sub-chat: a newer message supersedes the older run.
    // Child (subagent) runs sit beside their parent and supersede nothing.
    const claimsSubChat = claimsSubChatSlot(spec.target)
    const superseded = claimsSubChat ? this.activeBySubChat.get(spec.subChatId) : undefined
    if (superseded && !superseded.settled) {
      this.log(
        `[runs] supersede run=${superseded.record.id.slice(-8)} by=${accepted.record.id.slice(-8)} sub=${spec.subChatId.slice(-8)}`,
      )
      this.cancel(superseded.record.id, "Superseded by a newer message")
    }
    // The stop that was marked for the run before is not one for this run: a crash of it within the window is a failure.
    // A superseded run is still dying: keep its mark until it has settled, then drop it unless a newer stop re-marked it.
    if (claimsSubChat) {
      if (superseded && !superseded.settled) {
        const until = cancelIntentUntil(spec.subChatId)
        void superseded.done.then(() => { setTimeout(() => clearCancelIntent(spec.subChatId, until), 0) })
      } else {
        clearCancelIntent(spec.subChatId)
      }
    }

    const run = this.register(accepted.record, claimsSubChat)
    run.salvage = spec.salvage ?? null
    run.engineLabel = spec.engineLabel ?? null
    run.onFirstOutputTimeout = spec.onFirstOutputTimeout ?? null
    run.onFailed = spec.onFailed ?? null
    this.publishStatus(run.record)
    const context: RunEngineContext = {
      runId: run.record.id,
      subChatId: run.record.subChatId,
      chatId: run.record.chatId,
      abortController: run.controller,
      signal: run.controller.signal,
      sink: run.sink,
      userMessage: accepted.userMessage,
      isAuthoritative: () =>
        claimsSubChat ? this.activeBySubChat.get(run.record.subChatId) === run : !run.controller.signal.aborted,
      recordResolvedModel: (model) => this.recordResolvedModel(run, model),
      recordProviderSessionId: (sessionId) => this.recordProviderSessionId(run, sessionId),
      recordDiagnostics: (read) => { run.diagnostics = read },
    }
    // Acceptance is returned (and durable) before the engine runs.
    queueMicrotask(() => {
      void this.execute(run, spec.engine, context)
    })
    return { runId: run.record.id, status: run.record.status, lastSeq: 0, deduplicated: false }
  }

  private register(record: RunRecord, claimsSubChat: boolean): ActiveRun {
    let resolveDone!: (record: RunRecord) => void
    const done = new Promise<RunRecord>((resolve) => {
      resolveDone = resolve
    })
    const run: ActiveRun = {
      record,
      controller: new AbortController(),
      sink: null as unknown as RunSink,
      viewers: new Set(),
      cancelReason: null,
      settled: false,
      persistenceFailed: false,
      eventBytes: 0,
      watermarkAt: 0,
      outputLimitHit: false,
      claimsSubChat,
      done,
      resolveDone,
      lastActivityAt: this.now(),
      silentWaits: new Set(),
      liveToolCalls: new Map(),
      liveToolNames: new Map(),
      lastErrorText: null,
      forcedStatus: null,
      forceTimer: null,
      salvage: null,
      sawEvent: false,
      firstOutputTimer: null,
      engineLabel: null,
      onFirstOutputTimeout: null,
      onFailed: null,
      diagnostics: null,
    }
    const sink = createRunSink({
      flushIntervalMs: this.flushIntervalMs,
      maxBufferBytes: this.maxBufferBytes,
      persist: (chunk) => this.persistEvent(run, chunk),
      deliver: (seq, chunk) => this.deliver(run, seq, chunk),
      onPersistenceError: () => this.markPersistenceFailure(run),
      redactor: () => getRedactorForChat(run.record.chatId),
    })
    // A fenced runtime accepts no more chunks: the engine sees a closed sink.
    run.sink = {
      emit: (raw) => {
        if (this.isFenced()) return false
        // A `device_action` call carries its run and action id (device-action-wire.ts) so the phone binds to the right run.
        const chunk = stampDeviceActionChunk(raw, run.record.id, (runId, toolCallId) => getDeviceRequestBroker().noteIssued(runId, toolCallId))
        run.lastActivityAt = this.now()
        if (!run.sawEvent && !isEnvelopeChunk(chunk)) {
          run.sawEvent = true
          this.clearFirstOutputWatch(run)
        }
        // A request waiting for a busy local server's slot is not silent for want of output: the first-output limit is paused
        // while it queues and starts again when the request goes out.
        if (!run.sawEvent && (chunk as { type?: string }).type === "message-metadata") {
          const phase = (chunk as { messageMetadata?: { phase?: unknown } }).messageMetadata?.phase
          if (phase === "queued") this.clearFirstOutputWatch(run)
          else if (phase === "request") { this.clearFirstOutputWatch(run); this.armFirstOutputWatch(run) }
        }
        trackSilentWait(run.silentWaits, chunk)
        trackRunSignals(run, chunk, this.now())
        return sink.emit(chunk)
      },
      flush: () => sink.flush(),
      close: (terminal) => sink.close(terminal),
      get lastSeq() {
        return run.record.lastSeq
      },
      get pendingFinish() {
        return sink.pendingFinish
      },
      get closed() {
        return sink.closed
      },
    }
    this.active.set(record.id, run)
    if (claimsSubChat) this.activeBySubChat.set(record.subChatId, run)
    this.ensureWatchdog()
    return run
  }

  private async execute(run: ActiveRun, engine: RunEngine, context: RunEngineContext): Promise<void> {
    let outcome: RunOutcome
    try {
      this.updateRun(run, { status: "running", startedAt: this.now() })
      this.armFirstOutputWatch(run, promptCharsOf(context.userMessage))
      outcome = await engine(context)
    } catch (error) {
      const errorText = run.persistenceFailed ? RUN_PERSISTENCE_ERROR : error instanceof Error ? error.message : String(error)
      if (!run.persistenceFailed) console.error(`[runs] engine failed run=${run.record.id.slice(-8)}:`, error)
      if (!run.persistenceFailed) run.sink.emit({ type: "error", errorText })
      outcome = { status: run.controller.signal.aborted ? "cancelled" : "failed", errorText }
    }
    // A separate log: what the engine emitted is stored before the run may be called completed.
    const log = !run.settled && this.dbOpen() && !this.isFenced() ? runEventLog(this.sqlite()) : null
    if (log && !log.shared) {
      run.sink.close()
      await log.flushed()
    }
    this.finish(run, outcome)
  }

  // ── termination ──────────────────────────────────────────────────────────

  private finish(run: ActiveRun, outcome: RunOutcome): void {
    if (run.settled) return
    endPrivateDisclosureExecution(run.record.id)

    // Closing without a terminal chunk flushes pending deltas and seals the
    // sink. A failed timer/flush has already sealed it and aborted the engine.
    run.sink.close()
    run.settled = true
    if (run.forceTimer) { clearTimeout(run.forceTimer); run.forceTimer = null }
    this.clearFirstOutputWatch(run)
    let status: RunStatus = outcome.status
    if (status === "completed" && run.controller.signal.aborted) status = "cancelled"
    // A turn that reported an engine error (an empty answer, a 402, a 502, a provider's usage limit) did not succeed, however its
    // stream ended: the run is failed and carries the error, so retry and the limit parser see it (rt #2). A subagent's own
    // error is its parent's to judge.
    if (status === "completed" && run.record.target !== "subagent" && (run.lastErrorText !== null || isErrorFinish(outcome.finishChunk ?? run.sink.pendingFinish))) {
      status = "failed"
      outcome = { ...outcome, status, errorText: outcome.errorText ?? run.lastErrorText ?? "Engine error" }
    }
    // A crash/stall termination stays `failed` even if the aborted engine
    // later reports a cancellation.
    if (run.forcedStatus === "failed" && status !== "completed") status = "failed"
    // A forced failure keeps the reason it was forced for (stalled, engine process gone): an aborted
    // engine usually returns no error text of its own, and the row must say why the run failed.
    const forcedReason = run.forcedStatus === "failed" && status === "failed" ? run.cancelReason : null
    let errorText = forcedReason
      ? outcome.errorText && !outcome.errorText.includes(forcedReason) ? `${forcedReason}: ${outcome.errorText}` : outcome.errorText ?? forcedReason
      : outcome.errorText ?? (status === "cancelled" ? run.cancelReason ?? "Cancelled" : null)
    const finishChunk: UIMessageChunk =
      outcome.finishChunk ?? run.sink.pendingFinish ?? ({ type: "finish" } as UIMessageChunk)

    let committed = false
    const terminal = () => {
      if (run.persistenceFailed) { status = "uncertain"; errorText = RUN_PERSISTENCE_ERROR }
      const at = this.now()
      const chunks: UIMessageChunk[] = run.persistenceFailed
        ? [{ type: "error", errorText: RUN_PERSISTENCE_ERROR }, { type: "finish" }]
        : [finishChunk]
      const record: RunRecord = {
        ...run.record, status, errorText,
        uncertainty: run.persistenceFailed ? RUN_PERSISTENCE_ERROR : run.record.uncertainty,
        providerSessionId: outcome.providerSessionId ?? run.record.providerSessionId,
        finishedAt: at, updatedAt: at, lastSeq: run.record.lastSeq + chunks.length,
      }
      // No-DB/fenced shutdown deliberately completes only this process's
      // viewers. A new lease owner alone may reconcile the durable row.
      if (this.dbOpen() && !this.isFenced()) {
        const sqlite = this.sqlite()
        runEventLog(sqlite).write((append) => {
          const changed = sqlite.prepare(
            `UPDATE runs SET status = ?, error_text = ?, uncertainty = ?, provider_session_id = ?,
             finished_at = ?, updated_at = ?, last_seq = ? WHERE id = ?`,
          ).run(record.status, record.errorText, record.uncertainty, record.providerSessionId,
            at, at, record.lastSeq, record.id).changes
          if (changed !== 1) throw new Error(RUN_PERSISTENCE_ERROR)
          if (run.claimsSubChat) transcriptsSync(sqlite).releaseStream(record.subChatId, record.id)
          for (const [index, chunk] of chunks.entries()) {
            append({ runId: record.id, seq: run.record.lastSeq + index + 1, type: chunk.type, payload: JSON.stringify(chunk), at })
          }
        }, () => this.log(`[runs] the terminal event was not stored run=${record.id.slice(-8)}; startup recovery adds it`))
        committed = true
      }
      const previousSeq = run.record.lastSeq
      run.record = record
      for (const [index, chunk] of chunks.entries()) this.deliver(run, previousSeq + index + 1, chunk)
    }
    try {
      terminal()
    } catch {
      this.markPersistenceFailure(run)
      // A one-off append failure may have recovered by provider cleanup or
      // the terminal rollback. Retry once, only as an uncertain outcome.
      try { terminal() } catch {
        const at = this.now()
        run.record = { ...run.record, status: "uncertain", errorText: RUN_PERSISTENCE_ERROR,
          uncertainty: RUN_PERSISTENCE_ERROR, finishedAt: at, updatedAt: at }
        // No synthetic sequence or finish is delivered. The durable row is
        // still non-terminal and blocks admission until startup recovery.
      }
    }
    for (const entry of run.viewers) {
      try {
        entry.viewer.complete()
      } catch {
        // viewer already gone
      }
    }
    run.viewers.clear()

    this.active.delete(run.record.id)
    if (this.activeBySubChat.get(run.record.subChatId) === run) {
      this.activeBySubChat.delete(run.record.subChatId)
    }
    if (this.active.size === 0) this.stopWatchdog()
    this.log(
      `[runs] finish run=${run.record.id.slice(-8)} sub=${run.record.subChatId.slice(-8)} status=${run.record.status} seq=${run.record.lastSeq}`,
    )
    // The failed turn stays in the transcript (before `done` resolves, so whoever awaits the run sees it).
    // An aborted run (cancelled, or stopped because its conversation binding was revoked) writes nothing into the transcript.
    if (committed && run.record.status === "failed" && run.record.errorText && run.onFailed && !run.controller.signal.aborted) {
      try { run.onFailed(run.record.errorText) } catch (error) {
        this.log(`[runs] could not keep the run error run=${run.record.id.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    run.resolveDone(run.record)
    if (committed) this.publishStatus(run.record)
  }

  private recordResolvedModel(run: ActiveRun, model: string): void {
    const value = typeof model === "string" ? model.trim().slice(0, 200) : ""
    if (!value || run.settled || run.record.resolvedModel === value) return
    run.record = { ...run.record, resolvedModel: value }
    if (!this.dbOpen() || this.isFenced()) return
    try {
      this.sqlite().prepare("UPDATE runs SET resolved_model = ? WHERE id = ?").run(value, run.record.id)
    } catch (error) {
      // Audit metadata only: a failed write must not change the run's outcome.
      this.log(`[runs] could not record resolved model run=${run.record.id.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private recordProviderSessionId(run: ActiveRun, sessionId: string): void {
    const value = typeof sessionId === "string" ? sessionId.trim() : ""
    if (!value || run.settled || run.record.providerSessionId === value) return
    run.record = { ...run.record, providerSessionId: value }
    if (!this.dbOpen() || this.isFenced()) return
    try {
      this.sqlite().prepare("UPDATE runs SET provider_session_id = ? WHERE id = ?").run(value, run.record.id)
    } catch (error) {
      // The outcome writes it again; a failed early write must not change the run.
      this.log(`[runs] could not record provider session run=${run.record.id.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private publishStatus(record: RunRecord): void {
    if (this.isFenced()) return
    const payload: RunStatusChangedPayload = {
      runId: record.id, subChatId: record.subChatId, chatId: record.chatId,
      target: record.target, status: record.status, at: this.now(),
    }
    try { getRuntime().events.publish(RUN_STATUS_CHANGED_CHANNEL, payload) }
    catch { /* A viewer notification cannot alter durable acceptance or completion. */ }
  }

  private updateRun(
    run: ActiveRun,
    patch: Partial<Pick<RunRecord, "status" | "errorText" | "providerSessionId" | "startedAt" | "finishedAt">>,
  ): void {
    const now = this.now()
    const record = { ...run.record, ...patch, updatedAt: now }
    // A fenced runtime writes nothing: the new owner reconciles the row.
    if (!this.dbOpen() || this.isFenced()) { run.record = record; return }
    try {
      const sqlite = this.sqlite()
      sqlite.transaction(() => {
        const changed = sqlite
          .prepare(
            `UPDATE runs SET status = ?, error_text = ?, provider_session_id = ?, started_at = ?, finished_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            record.status,
            record.errorText,
            record.providerSessionId,
            record.startedAt,
            record.finishedAt,
            now,
            run.record.id,
          ).changes
        if (changed !== 1) throw new Error(RUN_PERSISTENCE_ERROR)
      })()
      run.record = record
      this.publishStatus(record)
    } catch {
      this.markPersistenceFailure(run)
      throw new Error(RUN_PERSISTENCE_ERROR)
    }
  }

  // ── events ───────────────────────────────────────────────────────────────

  private persistEvent(run: ActiveRun, chunk: UIMessageChunk): number {
    const seq = run.record.lastSeq + 1
    if (this.dbOpen() && !this.isFenced()) {
      const sqlite = this.sqlite()
      const now = this.now()
      const payload = persistedEventPayload(chunk)
      run.eventBytes += payload.length
      if (run.eventBytes > maxRunEventBytes() && !run.outputLimitHit) {
        // One run must not fill the heap and the disk: stop it (after this event) with a clear reason.
        run.outputLimitHit = true
        const runId = run.record.id
        this.log(`[runs] output limit run=${runId.slice(-8)} persisted=${Math.round(run.eventBytes / 1048576)}MB`)
        setImmediate(() => { this.fail(runId, RUN_OUTPUT_LIMIT_ERROR) })
      }
      const log = runEventLog(sqlite)
      log.write((append) => {
        append({ runId: run.record.id, seq, type: chunk.type, payload, at: now })
        if (!log.shared) {
          if (now - run.watermarkAt < WATERMARK_INTERVAL_MS) return
          run.watermarkAt = now
        }
        const changed = sqlite.prepare("UPDATE runs SET last_seq = ?, updated_at = ? WHERE id = ?").run(seq, now, run.record.id).changes
        if (changed !== 1) throw new Error(RUN_PERSISTENCE_ERROR)
      }, () => this.markPersistenceFailure(run))
    }
    run.record = { ...run.record, lastSeq: seq }
    return seq
  }

  private markPersistenceFailure(run: ActiveRun): void {
    if (run.persistenceFailed) return
    run.persistenceFailed = true
    // Never log chunks, SQL errors, native paths or provider output here.
    console.warn(`[runs] persistence failure run=${run.record.id.slice(-8)}`)
    run.controller.abort()
  }

  private deliver(run: ActiveRun, seq: number, chunk: UIMessageChunk): void {
    for (const entry of run.viewers) {
      if (entry.replaying) {
        const pending: PendingViewerEvent = { seq, chunk, next: null }
        if (entry.pendingTail) entry.pendingTail.next = pending
        else entry.pendingHead = pending
        entry.pendingTail = pending
      } else this.deliverTo(run, entry, seq, chunk)
    }
  }

  private deliverTo(run: ActiveRun | null, entry: ViewerEntry, seq: number, chunk: UIMessageChunk): void {
    if (seq <= entry.cursor) return // already applied by this viewer
    entry.cursor = seq
    try {
      entry.viewer.next({ type: "event", seq, event: chunk })
    } catch {
      run?.viewers.delete(entry) // closed observer
    }
  }

  // ── viewers ──────────────────────────────────────────────────────────────

  /**
   * Attach a viewer: snapshot, persisted events after `afterSeq`, then live
   * events; `complete()` after the terminal event (right after the replay for
   * a finished run). Throws NOT_FOUND for an unknown run.
   *
   * The replay is compacted and paged (replay.ts). Its first page is
   * delivered before `attach` returns; a longer one continues on later
   * event-loop turns, so catching up on a long run never blocks the process
   * for the whole log. Live events wait behind it; the cursor dedupes overlap.
   */
  attach(runId: string, afterSeq: number, viewer: RunViewer): RunAttachment {
    const run = this.active.get(runId) ?? null
    const record = run?.record ?? this.get(runId)
    if (!record) throw new TRPCError({ code: "NOT_FOUND", message: `Run not found: ${runId}` })

    let detached = false
    // `finish` completes every viewer right after the terminal event. One that
    // is still replaying is completed when its replay has drained instead.
    let completeAfterReplay = false
    const entry: ViewerEntry = {
      cursor: Math.max(0, Math.floor(afterSeq)),
      viewer: {
        next: (event) => viewer.next(event),
        complete: () => {
          if (entry.replaying) completeAfterReplay = true
          else viewer.complete()
        },
      },
      replaying: true, pendingHead: null, pendingTail: null,
    }
    const live = run !== null && !run.settled
    // Register for live events first: delivery is synchronous, the cursor
    // dedupes anything the replay below also returns.
    if (live) run.viewers.add(entry)

    const compactor = createReplayCompactor((seq, chunk) => this.deliverTo(run, entry, seq, chunk))
    let scannedSeq = entry.cursor
    /** Deliver the next page of persisted events; false when none are left. */
    const replayPage = (): Awaitable<boolean> => {
      if (!this.dbOpen()) return false
      return andThen(runEventLog(this.sqlite()).replayPage(runId, scannedSeq, REPLAY_PAGE_ROWS), (page) => {
        if (detached) return false
        for (const row of page.rows) {
          scannedSeq = row.seq
          compactor.push(row)
        }
        return page.more
      })
    }
    const endReplay = () => {
      entry.replaying = false
      entry.pendingHead = entry.pendingTail = null
    }
    const finishReplay = () => {
      compactor.flush()
      // A replay callback can synchronously cancel a provider and emit a live
      // event. Keep that event behind all replay rows, including live events
      // produced while this queue itself drains; the cursor dedupes overlap.
      while (entry.pendingHead) {
        const pending = entry.pendingHead
        entry.pendingHead = pending.next
        if (!entry.pendingHead) entry.pendingTail = null
        this.deliverTo(run, entry, pending.seq, pending.chunk)
      }
      endReplay()
      if (!live || completeAfterReplay) {
        run?.viewers.delete(entry)
        viewer.complete()
      }
    }
    const failReplay = (error: unknown) => {
      if (detached) return
      detached = true
      run?.viewers.delete(entry)
      endReplay()
      try {
        if (viewer.error) viewer.error(error)
        else viewer.complete()
      } catch {
        // viewer already gone
      }
    }
    const advance = (more: boolean) => {
      if (more) setImmediate(continueReplay)
      else finishReplay()
    }
    /** A page of the profile database is here at once; one of a separate log arrives later. */
    const takePage = (page: Awaitable<boolean>) => {
      if (!isPromise(page)) return advance(page)
      page.then((more) => {
        if (detached) return
        try { advance(more) } catch (error) { failReplay(error) }
      }, failReplay)
    }
    const continueReplay = () => {
      if (detached) return
      try {
        takePage(replayPage())
      } catch (error) {
        failReplay(error)
      }
    }

    try {
      viewer.next({ type: "snapshot", run: record, messageRevision: this.readMessageRevision(record.subChatId) })
      takePage(replayPage())
    } catch (error) {
      detached = true
      run?.viewers.delete(entry)
      endReplay()
      throw error
    }

    return {
      run: record,
      detach: () => {
        detached = true
        run?.viewers.delete(entry)
      },
    }
  }

  // ── control ──────────────────────────────────────────────────────────────

  /** Abort the engine of an active run. Returns false when no such run is active. */
  cancel(runId: string, reason = "Cancelled"): boolean {
    return this.terminate(runId, reason, "cancelled")
  }

  /**
   * Fail a run whose engine is known to be dead or wedged (process exited,
   * stalled). Same mechanics as `cancel`, but the run ends `failed`.
   */
  fail(runId: string, reason: string): boolean {
    return this.terminate(runId, reason, "failed")
  }

  /**
   * Abort the engine; if it has not returned within `cancelGraceMs`, close the
   * run here. A provider that ignores the abort can therefore never keep a run
   * (and its sub-chat slot) `running`. The engine's late return is a no-op.
   */
  private terminate(runId: string, reason: string, status: "cancelled" | "failed"): boolean {
    const run = this.active.get(runId)
    if (!run || run.settled) return false
    if (run.cancelReason === null) run.cancelReason = reason
    // Before anything is stopped: an engine process that dies of it is a cancel, whatever order the exits are seen in.
    if (status === "cancelled") markCancelIntent(run.record.subChatId)
    if (status === "failed") run.forcedStatus = "failed"
    else if (run.forcedStatus === null) run.forcedStatus = "cancelled"
    this.log(`[runs] ${status === "failed" ? "fail" : "cancel"} run=${runId.slice(-8)} sub=${run.record.subChatId.slice(-8)} reason="${reason}"`)
    run.controller.abort()
    if (!run.forceTimer) {
      run.forceTimer = setTimeout(() => {
        run.forceTimer = null
        if (run.settled) return
        this.log(`[runs] engine ignored abort run=${runId.slice(-8)}; closing it after ${this.cancelGraceMs} ms`)
        const forced = run.forcedStatus ?? "cancelled"
        const close = () => this.finish(run, { status: forced, errorText: `${run.cancelReason ?? reason} (the engine did not stop; closed by Gora)` })
        if (!run.salvage) { close(); return }
        // The engine will never save what it streamed: let the transcript's owner
        // rebuild it from the persisted events, then write the terminal event.
        run.sink.flush()
        void Promise.resolve().then(run.salvage).catch((error) => {
          this.log(`[runs] could not save the partial answer run=${runId.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`)
        }).then(close)
      }, this.cancelGraceMs)
      run.forceTimer.unref?.()
    }
    return true
  }

  // ── first-output watchdog ────────────────────────────────────────────────

  private armFirstOutputWatch(run: ActiveRun, promptChars?: number): void {
    if (run.settled || run.sawEvent || run.firstOutputTimer) return
    const timeoutMs = this.firstOutputTimeoutMs(run.record.provider, promptChars ? { promptChars } : undefined)
    if (!(timeoutMs > 0)) return
    run.firstOutputTimer = setTimeout(() => this.failSilentRun(run, timeoutMs), timeoutMs)
    run.firstOutputTimer.unref?.()
  }

  private clearFirstOutputWatch(run: ActiveRun): void {
    if (!run.firstOutputTimer) return
    clearTimeout(run.firstOutputTimer)
    run.firstOutputTimer = null
  }

  /**
   * The engine emitted nothing at all in time: tell the owner in the chat, keep the message in the
   * transcript (through the spec's hook), and fail the run through the engine's own abort path so the
   * turn is cancelled properly (session/cancel, agent process closed) rather than left to the stall watchdog.
   */
  private failSilentRun(run: ActiveRun, timeoutMs: number): void {
    run.firstOutputTimer = null
    if (run.settled || run.sawEvent || run.forcedStatus) return
    let lastLog: string | null = null
    try { lastLog = lastLogLine(run.diagnostics?.()) } catch { /* diagnostics are best effort */ }
    const message = firstOutputTimeoutMessage({
      engine: engineDisplayName(run.record.provider, () => run.engineLabel),
      timeoutMs,
      lastLog,
    })
    this.log(`[runs] no first output run=${run.record.id.slice(-8)} provider=${run.record.provider} after ${timeoutMs} ms${lastLog ? ` last-log="${lastLog}"` : ""}`)
    try { run.onFirstOutputTimeout?.(message) } catch (error) {
      this.log(`[runs] could not keep the first-output error run=${run.record.id.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`)
    }
    run.sink.emit({ type: "error", errorText: message })
    this.fail(run.record.id, message)
  }

  // ── stall watchdog ───────────────────────────────────────────────────────

  private ensureWatchdog(): void {
    if (this.watchdog || this.stallTimeoutMs <= 0) return
    this.watchdog = setInterval(() => this.sweepStalled(), this.watchdogIntervalMs)
    this.watchdog.unref?.()
  }

  private stopWatchdog(): void {
    if (!this.watchdog) return
    clearInterval(this.watchdog)
    this.watchdog = null
  }

  /**
   * Fail running runs with no engine events (own or any active descendant's) for `stallTimeoutMs`.
   * A run that waits for the owner's answer is silent by design and is never failed here; one with
   * a background task still running is failed after `backgroundWaitMaxMs` of silence.
   */
  sweepStalled(): number {
    if (this.stallTimeoutMs <= 0) return 0
    const now = this.now()
    const runs = [...this.active.values()].filter(run => !run.settled)
    const latest = this.activityOf(runs)
    let failed = 0
    for (const run of runs) {
      if (run.record.status !== "running" || run.forcedStatus) continue
      // An open question is the owner's to end; a background job only holds the run for a bounded time.
      const asking = [...run.silentWaits].some(wait => wait.startsWith("question:"))
      if (asking) continue
      const idle = now - latest(run)
      const allowed = run.silentWaits.size > 0 ? Math.max(this.stallTimeoutMs, this.backgroundWaitMaxMs) : this.stallTimeoutMs
      if (idle < allowed) continue
      const minutes = Math.round(idle / 60_000)
      // The owner reads the reason in the chat as well, not only in the run row.
      run.sink.emit({ type: "error", errorText: tm("srvMisc.runs.stalled", { count: minutes }) })
      if (this.fail(run.record.id, `Stalled: no engine activity for ${minutes} min`)) failed += 1
    }
    return failed
  }

  /** Latest engine event of each run in `runs` or any of their active descendants. */
  private activityOf(runs: ActiveRun[]): (run: ActiveRun, depth?: number) => number {
    const children = new Map<string, ActiveRun[]>()
    for (const run of runs) {
      const parent = run.record.parentRunId
      if (!parent) continue
      const list = children.get(parent) ?? []
      list.push(run)
      children.set(parent, list)
    }
    const latest = (run: ActiveRun, depth = 0): number => {
      let at = run.lastActivityAt
      if (depth > 8) return at
      for (const child of children.get(run.record.id) ?? []) at = Math.max(at, latest(child, depth + 1))
      return at
    }
    return latest
  }

  /**
   * The latest engine event of the sub-chat's active run or of any subagent
   * running under it (ms); null when the sub-chat has no active run. A parent
   * that waits for its children is silent itself, but not stalled.
   */
  latestActivityForSubChat(subChatId: string): number | null {
    const root = this.activeBySubChat.get(subChatId)
    if (!root || root.settled) return null
    return this.activityOf([...this.active.values()].filter(run => !run.settled))(root)
  }

  /** Latest engine event of the given runs or any of their active descendants (ms); null when none of them is active. */
  latestActivityForRuns(runIds: readonly string[]): number | null {
    const live = [...this.active.values()].filter(run => !run.settled)
    const latest = this.activityOf(live)
    let at: number | null = null
    for (const id of runIds) {
      const run = this.active.get(id)
      if (!run || run.settled) continue
      const value = latest(run)
      at = at === null ? value : Math.max(at, value)
    }
    return at
  }

  /** Age of the oldest tool call still in flight in the given runs or their active descendants; null when none. */
  oldestLiveToolCallAgeForRuns(runIds: readonly string[]): number | null {
    const now = this.now()
    let oldest: number | null = null
    const visit = (run: ActiveRun, depth: number) => {
      for (const at of run.liveToolCalls.values()) oldest = oldest === null ? now - at : Math.max(oldest, now - at)
      if (depth > 8) return
      for (const other of this.active.values()) if (!other.settled && other.record.parentRunId === run.record.id) visit(other, depth + 1)
    }
    for (const id of runIds) {
      const run = this.active.get(id)
      if (run && !run.settled) visit(run, 0)
    }
    return oldest
  }

  /** Cancel the active run of a sub-chat (optionally only when it uses `provider`). */
  cancelActiveForSubChat(subChatId: string, reason = "Cancelled", provider?: string): boolean {
    const run = this.activeBySubChat.get(subChatId)
    if (!run || run.settled) return false
    if (provider && run.record.provider !== provider) return false
    return this.cancel(run.record.id, reason)
  }

  /** Cancel every active run (optionally only those of `provider`). */
  cancelAll(reason = "Cancelled", provider?: string): number {
    let cancelled = 0
    for (const run of [...this.active.values()]) {
      if (provider && run.record.provider !== provider) continue
      if (this.cancel(run.record.id, reason)) cancelled += 1
    }
    return cancelled
  }

  /** Why an active run is being cancelled (null when it is not, or no reason was given). */
  cancelReasonOf(runId: string): string | null {
    return this.active.get(runId)?.cancelReason ?? null
  }

  /**
   * How long the sub-chat's active run (or a subagent under it) has waited on its oldest unanswered tool call (ms);
   * null when none is in flight. A long command or build is silent, not hung.
   */
  oldestLiveToolCallAge(subChatId: string): number | null {
    const root = this.activeBySubChat.get(subChatId)
    if (!root || root.settled) return null
    const now = this.now()
    let oldest: number | null = null
    const visit = (run: ActiveRun, depth: number) => {
      for (const at of run.liveToolCalls.values()) oldest = oldest === null ? now - at : Math.max(oldest, now - at)
      if (depth > 8) return
      for (const other of this.active.values()) if (!other.settled && other.record.parentRunId === run.record.id) visit(other, depth + 1)
    }
    visit(root, 0)
    return oldest
  }

  /**
   * True when a tool call in flight (in the sub-chat's run or its active descendants) has run longer than `graceFor` allows
   * for its tool: a screenshot has its own short timeout, so a stuck one is no «long build».
   */
  liveToolCallOverdue(subChatId: string, graceFor: (toolName: string | undefined) => number): boolean {
    const root = this.activeBySubChat.get(subChatId)
    return !!root && !root.settled && this.anyCallOverdue([root], graceFor)
  }

  /** The same for the given runs and their active descendants. */
  liveToolCallOverdueForRuns(runIds: readonly string[], graceFor: (toolName: string | undefined) => number): boolean {
    const roots = runIds.map((id) => this.active.get(id)).filter((run): run is ActiveRun => !!run && !run.settled)
    return this.anyCallOverdue(roots, graceFor)
  }

  private anyCallOverdue(roots: readonly ActiveRun[], graceFor: (toolName: string | undefined) => number): boolean {
    const now = this.now()
    const visit = (run: ActiveRun, depth: number): boolean => {
      for (const [id, at] of run.liveToolCalls) if (now - at >= graceFor(run.liveToolNames.get(id))) return true
      if (depth > 8) return false
      for (const other of this.active.values()) if (!other.settled && other.record.parentRunId === run.record.id && visit(other, depth + 1)) return true
      return false
    }
    return roots.some((root) => visit(root, 0))
  }

  isActive(subChatId: string): boolean {
    const run = this.activeBySubChat.get(subChatId)
    return !!run && !run.settled
  }

  /** True while the sub-chat's active run waits for the owner's answer or has a background task still running. */
  isWaitingInSilence(subChatId: string): boolean {
    const run = this.activeBySubChat.get(subChatId)
    return !!run && !run.settled && run.silentWaits.size > 0
  }

  hasActive(provider?: string): boolean {
    for (const run of this.active.values()) {
      if (!run.settled && (!provider || run.record.provider === provider)) return true
    }
    return false
  }

  /** The run holding a sub-chat's active slot (child runs never do). */
  activeForSubChat(subChatId: string): RunRecord | null {
    const run = this.activeBySubChat.get(subChatId)
    return run && !run.settled ? run.record : null
  }

  /** Bytes persisted so far by the runs that are active (about what an engine holds of them in memory). Probe for the heap watchdog. */
  activeEventBytes(): number {
    let total = 0
    for (const run of this.active.values()) if (!run.settled) total += run.eventBytes
    return total
  }

  listActive(filter: { subChatId?: string; provider?: string; parentRunId?: string } = {}): RunRecord[] {
    const records: RunRecord[] = []
    for (const run of this.active.values()) {
      if (run.settled) continue
      if (filter.subChatId && run.record.subChatId !== filter.subChatId) continue
      if (filter.provider && run.record.provider !== filter.provider) continue
      if (filter.parentRunId && run.record.parentRunId !== filter.parentRunId) continue
      records.push(run.record)
    }
    return records
  }

  /**
   * The newest run that claimed a sub-chat (child/subagent runs excluded):
   * the live record while active, the persisted row otherwise. A viewer that
   * finds no active run asks this to learn how the last turn ended — in
   * particular whether recovery marked it `interrupted` / `uncertain` after a
   * runtime restart (S13 reconnect; `sub_chats.stream_id` is cleared by then).
   */
  latestForSubChat(subChatId: string): RunRecord | null {
    const active = this.activeForSubChat(subChatId)
    if (active) return active
    if (!this.dbOpen()) return null
    const row = this.sqlite()
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM runs WHERE sub_chat_id = ? AND target != 'subagent'
         ORDER BY accepted_at DESC, created_at DESC LIMIT 1`,
      )
      .get(subChatId) as RunRow | undefined
    if (!row) return null
    return this.active.get(row.id)?.record ?? rowToRecord(row)
  }

  /**
   * The provider sessions recorded on a sub-chat's runs of one provider, by the
   * id of the user message that started each run (`client_message_id`). A turn
   * that left no answer in the transcript is still found here.
   */
  providerSessions(subChatId: string, provider: string): Map<string, string> {
    const sessions = new Map<string, string>()
    if (!this.dbOpen()) return sessions
    const rows = this.sqlite()
      .prepare(
        `SELECT client_message_id, provider_session_id FROM runs
          WHERE sub_chat_id = ? AND provider = ? AND target != 'subagent' AND provider_session_id IS NOT NULL
          ORDER BY accepted_at ASC, created_at ASC`,
      )
      .all(subChatId, provider) as Array<{ client_message_id: string; provider_session_id: string }>
    for (const row of rows) sessions.set(row.client_message_id, row.provider_session_id)
    return sessions
  }

  /** Persisted child runs of a parent run (subagent lineage), oldest first. */
  listChildren(parentRunId: string): RunRecord[] {
    if (!this.dbOpen()) {
      return this.listActive({ parentRunId })
    }
    const rows = this.sqlite()
      .prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE parent_run_id = ? ORDER BY created_at ASC`)
      .all(parentRunId) as RunRow[]
    return rows.map((row) => this.active.get(row.id)?.record ?? rowToRecord(row))
  }

  /**
   * Subagent runs recorded under any of `chatIds`, newest first (the
   * background-tasks panel): persisted rows, so runs that finished before a
   * restart are still listed; the live record while a run is active.
   */
  listSubagentRuns(chatIds: readonly string[], limit = 200): RunRecord[] {
    if (chatIds.length === 0) return []
    if (!this.dbOpen()) {
      const wanted = new Set(chatIds)
      return this.listActive()
        .filter((run) => run.target === "subagent" && wanted.has(run.chatId))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
    }
    const rows = this.sqlite()
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM runs WHERE target = 'subagent' AND chat_id IN (${chatIds.map(() => "?").join(", ")})
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...chatIds, limit) as RunRow[]
    return rows.map((row) => this.active.get(row.id)?.record ?? rowToRecord(row))
  }

  /** The run row (live copy while active, persisted copy otherwise); null when unknown. */
  get(runId: string): RunRecord | null {
    const live = this.active.get(runId)
    if (live) return live.record
    if (!this.dbOpen()) return null
    const row = this.sqlite().prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`).get(runId) as
      | RunRow
      | undefined
    return row ? rowToRecord(row) : null
  }

  /** Inspect admission identity before consulting mutable preferences/catalogues. */
  findByClientMessageId(subChatId: string, clientMessageId: string): RunRecord | null {
    if (!this.dbOpen()) return null
    const row = this.sqlite().prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE sub_chat_id = ? AND client_message_id = ?`)
      .get(subChatId, clientMessageId) as RunRow | undefined
    return row ? this.active.get(row.id)?.record ?? rowToRecord(row) : null
  }

  /** Fresh parse prevents a caller mutating an accepted input through a reference. */
  getInput(runId: string): Record<string, unknown> | null {
    if (!this.dbOpen()) return null
    const row = this.sqlite().prepare("SELECT input_json FROM runs WHERE id = ?").get(runId) as { input_json: string } | undefined
    if (!row) return null
    const value = JSON.parse(row.input_json)?.input
    return value && typeof value === "object" && !Array.isArray(value) ? value : null
  }

  /** Resolves with the terminal record of a run (immediately for a finished run). */
  whenFinished(runId: string): Promise<RunRecord> {
    const live = this.active.get(runId)
    if (live) return live.done
    const record = this.get(runId)
    if (!record) return Promise.reject(new TRPCError({ code: "NOT_FOUND", message: `Run not found: ${runId}` }))
    return Promise.resolve(record)
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private readLeaseEpoch(): number {
    try {
      const row = this.sqlite().prepare("SELECT epoch FROM runtime_lease WHERE id = 1").get() as
        | { epoch: number }
        | undefined
      return row?.epoch ?? 0
    } catch {
      return 0
    }
  }

  private readMessageRevision(subChatId: string): number {
    if (!this.dbOpen()) return 0
    try {
      return transcriptsSync(this.sqlite()).revision(subChatId) ?? 0
    } catch {
      return 0
    }
  }
}

let registry: RunRegistry | null = null

/** The process-wide registry (created on first use against the open profile database). */
export function getRunRegistry(): RunRegistry {
  if (!registry) registry = new RunRegistry()
  return registry
}

/** Tests install a registry bound to their own database/options. */
export function setRunRegistry(instance: RunRegistry | null): void {
  registry = instance
}
