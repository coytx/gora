import type BetterSqlite from "better-sqlite3"
import { kv } from "../db/kv"

/**
 * Owner decisions about attention that have no column of their own, kept in
 * the profile's key/value store (hub_runtime, src/main/lib/db/kv.ts):
 *
 * - `project-task:dismissed:<taskId>` — «Скрыть» on a failed task. The task
 *   row itself is `cancelled` (a stored final status, so run history can never
 *   reopen it); the mark only tells the UI it was dismissed rather than
 *   stopped.
 * - `chat-attention:resolved:<subChatId>` = id of the last assistant message
 *   the owner marked resolved («Отметить решённым»). A newer assistant message
 *   makes the mark stale, so a fresh question raises attention again.
 */

const DISMISSED_PREFIX = "project-task:dismissed:"
const AGENT_CANCELLED_PREFIX = "project-task:cancelled-by-agent:"
const RESOLVED_PREFIX = "chat-attention:resolved:"
const CANCEL_ACTOR_PREFIX = "project-task:cancel-actor:"
const WAITING_PREFIX = "project-task:waiting:"
const BASELINE_PREFIX = "project-task:baseline:"
const NUDGE_PREFIX = "project-task:nudges:"
const BASE_COMMIT_PREFIX = "project-task:base-commit:"
const HELD_PREFIX = "project-task:held-told:"

/** Who stopped a task: the owner, the project's main agent, Gora itself (a rule or a limit) or a server restart. */
export type TaskCancelActor = "owner" | "main_agent" | "system" | "restart"

const CANCEL_ACTORS: readonly TaskCancelActor[] = ["owner", "main_agent", "system", "restart"]

export function markTaskCancelActor(taskId: string, actor: TaskCancelActor, sqlite?: BetterSqlite.Database): void {
  try { kv.set(`${CANCEL_ACTOR_PREFIX}${taskId}`, JSON.stringify({ actor, at: Date.now() }), sqlite) } catch { /* only says who stopped it */ }
}

/** Cancelled task id -> who stopped it, for the ones that have a record. */
export function taskCancelActors(taskIds: readonly string[], sqlite?: BetterSqlite.Database): Map<string, TaskCancelActor> {
  const out = new Map<string, TaskCancelActor>()
  if (!taskIds.length) return out
  try {
    for (const [key, value] of kv.getMany(taskIds.map((taskId) => `${CANCEL_ACTOR_PREFIX}${taskId}`), sqlite)) {
      const actor = (JSON.parse(value ?? "{}") as { actor?: unknown }).actor
      if (CANCEL_ACTORS.includes(actor as TaskCancelActor)) out.set(key.slice(CANCEL_ACTOR_PREFIX.length), actor as TaskCancelActor)
    }
  } catch { /* a missing record only means «unknown» */ }
  return out
}

export function clearTaskCancelActor(taskId: string, sqlite?: BetterSqlite.Database): void {
  try { kv.remove(`${CANCEL_ACTOR_PREFIX}${taskId}`, sqlite) } catch { /* best effort */ }
}

/**
 * What ends a durable wait. Any one condition wakes the task (OR): the listed tasks all reported done (or one of them
 * failed or was cancelled, so waiting longer is pointless), the delay passed, the file exists, the process exited.
 */
export interface TaskWakeConditions {
  /** Task ids; the condition holds when all reported done, or one failed / was cancelled. */
  tasks?: string[]
  /** Epoch ms. */
  at?: number
  /** A path (relative ones are read in the task's working folder). */
  untilFile?: string
  /** A process id that must have exited. */
  untilPid?: number
  /** The task's own sub-agents (children it started) have all finished. */
  subagents?: boolean
  /** The task's own background job(s) have finished: no live background process and no run of its chat is left. */
  backgroundJob?: boolean
  /** A release lock target (release-lock.ts) the task queued for: it wakes when the lock is its turn. */
  releaseLock?: string
}

/** A task's own declaration that it is waiting on something (a lock, a deploy it observes, a long command). */
export interface TaskWaiting {
  reason: string
  /** Epoch ms: the stall check leaves the task alone until then. For a durable wait: the time it wakes at the latest. */
  until: number
  /**
   * Durable: the turn has ended and Gora wakes the task itself when `wake` holds (or at `until`). Kept in the profile
   * database, so it survives a server restart. Without it the declaration only silences the stall check of a live turn.
   */
  durable?: boolean
  /** Epoch ms the wait began (durable only). */
  since?: number
  wake?: TaskWakeConditions
}

/**
 * A durable wait on the task's own background job (its own run, not the owner and not another task): the task is working,
 * only its turn has ended. It must read as «working» everywhere and never raise an owner question.
 */
export function isOwnJobWait(waiting: Pick<TaskWaiting, "durable" | "wake"> | null | undefined): boolean {
  return Boolean(waiting?.durable && waiting.wake?.backgroundJob)
}

/** The longest a durable wait lasts without any condition holding: the task is woken then to decide. */
export const DURABLE_WAIT_MAX_MS = 24 * 3_600_000

export function setTaskWaiting(taskId: string, waiting: TaskWaiting, sqlite?: BetterSqlite.Database): void {
  try { kv.set(`${WAITING_PREFIX}${taskId}`, JSON.stringify(waiting), sqlite) } catch { /* the stall check then treats it as silent */ }
}

export function clearTaskWaiting(taskId: string, sqlite?: BetterSqlite.Database): void {
  try { kv.remove(`${WAITING_PREFIX}${taskId}`, sqlite) } catch { /* best effort */ }
}

function parseWaiting(raw: string | null | undefined): TaskWaiting | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<TaskWaiting>
    if (typeof parsed.until !== "number") return null
    return {
      reason: String(parsed.reason ?? ""),
      until: parsed.until,
      ...(parsed.durable ? { durable: true } : {}),
      ...(typeof parsed.since === "number" ? { since: parsed.since } : {}),
      ...(parsed.wake && typeof parsed.wake === "object" ? { wake: parsed.wake } : {}),
    }
  } catch { return null }
}

/**
 * The task's live waiting declaration; null when it made none or it has run out. A durable one is returned until the
 * task is woken (it is the wake sweep's to end, also after `until`).
 */
export function getTaskWaiting(taskId: string, now = Date.now(), sqlite?: BetterSqlite.Database): TaskWaiting | null {
  try {
    const waiting = parseWaiting(kv.get(`${WAITING_PREFIX}${taskId}`, sqlite))
    return waiting && (waiting.durable || waiting.until > now) ? waiting : null
  } catch { return null }
}

/** The durable waits among `taskIds` (a task id -> its record). */
export function durableWaitings(taskIds: readonly string[], sqlite?: BetterSqlite.Database): Map<string, TaskWaiting> {
  const out = new Map<string, TaskWaiting>()
  if (!taskIds.length) return out
  try {
    for (const [key, value] of kv.getMany(taskIds.map((taskId) => `${WAITING_PREFIX}${taskId}`), sqlite)) {
      const waiting = parseWaiting(value)
      if (waiting?.durable) out.set(key.slice(WAITING_PREFIX.length), waiting)
    }
  } catch { /* a missing record only means «not waiting» */ }
  return out
}

/** How many times Gora itself asked the task to report (or say it waits) after a turn without a report. */
export function taskNudgeCount(taskId: string, sqlite?: BetterSqlite.Database): number {
  try { return Number(kv.get(`${NUDGE_PREFIX}${taskId}`, sqlite)) || 0 } catch { return 0 }
}

export function countTaskNudge(taskId: string, sqlite?: BetterSqlite.Database): void {
  try { kv.set(`${NUDGE_PREFIX}${taskId}`, String(taskNudgeCount(taskId, sqlite) + 1), sqlite) } catch { /* best effort */ }
}

export function resetTaskNudges(taskId: string, sqlite?: BetterSqlite.Database): void {
  try { if (taskNudgeCount(taskId, sqlite) > 0) kv.remove(`${NUDGE_PREFIX}${taskId}`, sqlite) } catch { /* best effort */ }
}

/** The commit a task's worktree started from (after its prerequisites were merged in): «files changed» counts from it. */
export function saveTaskBaseCommit(taskId: string, commit: string, sqlite?: BetterSqlite.Database): void {
  try { kv.set(`${BASE_COMMIT_PREFIX}${taskId}`, commit, sqlite) } catch { /* without it the base branch is used */ }
}

export function loadTaskBaseCommit(taskId: string, sqlite?: BetterSqlite.Database): string | null {
  try { return kv.get(`${BASE_COMMIT_PREFIX}${taskId}`, sqlite) } catch { return null }
}

/** A held task (its prerequisite was cancelled) whose lead has already been told, per prerequisite. */
export function markHeldNotified(taskId: string, dependencyId: string, sqlite?: BetterSqlite.Database): boolean {
  try {
    const key = `${HELD_PREFIX}${taskId}:${dependencyId}`
    if (kv.get(key, sqlite) !== null) return false
    kv.set(key, String(Date.now()), sqlite)
    return true
  } catch { return false }
}

/** What a project-folder task started from (see git.ts `TaskBaseline`), kept so a resumed run counts only its own changes. */
export function saveTaskBaseline(taskId: string, baseline: unknown, sqlite?: BetterSqlite.Database): void {
  try { kv.set(`${BASELINE_PREFIX}${taskId}`, JSON.stringify(baseline), sqlite) } catch { /* without it every modified file counts */ }
}

export function loadTaskBaseline<T>(taskId: string, sqlite?: BetterSqlite.Database): T | null {
  try {
    const raw = kv.get(`${BASELINE_PREFIX}${taskId}`, sqlite)
    return raw ? JSON.parse(raw) as T : null
  } catch { return null }
}

export function markTaskDismissed(taskId: string, at = Date.now(), sqlite?: BetterSqlite.Database): void {
  kv.set(`${DISMISSED_PREFIX}${taskId}`, String(at), sqlite)
}

/** The project's main agent cancelled the task itself (action=cancel): it may start it again; a task the owner stopped is not its to restart. */
export function markTaskCancelledByAgent(taskId: string, sqlite?: BetterSqlite.Database): void {
  try { kv.set(`${AGENT_CANCELLED_PREFIX}${taskId}`, String(Date.now()), sqlite) } catch { /* the mark only widens what the agent may retry */ }
}

export function isTaskCancelledByAgent(taskId: string, sqlite?: BetterSqlite.Database): boolean {
  try { return kv.get(`${AGENT_CANCELLED_PREFIX}${taskId}`, sqlite) !== null } catch { return false }
}

/** The task runs again (retry): it is no longer a hidden one. */
export function clearTaskDismissed(taskId: string, sqlite?: BetterSqlite.Database): void {
  kv.remove(`${DISMISSED_PREFIX}${taskId}`, sqlite)
}

/** Dismissed task ids among `taskIds`. */
export function dismissedTaskIds(taskIds: readonly string[], sqlite?: BetterSqlite.Database): Set<string> {
  if (!taskIds.length) return new Set()
  const found = kv.getMany(taskIds.map((taskId) => `${DISMISSED_PREFIX}${taskId}`), sqlite)
  return new Set([...found.keys()].map((key) => key.slice(DISMISSED_PREFIX.length)))
}

export function markChatAttentionResolved(subChatId: string, lastAssistantMessageId: string, sqlite?: BetterSqlite.Database): void {
  kv.set(`${RESOLVED_PREFIX}${subChatId}`, lastAssistantMessageId, sqlite)
}

/** subChatId → last assistant message id the owner resolved. */
export function resolvedChatAttention(subChatIds: readonly string[], sqlite?: BetterSqlite.Database): Map<string, string> {
  if (!subChatIds.length) return new Map()
  const found = kv.getMany(subChatIds.map((subChatId) => `${RESOLVED_PREFIX}${subChatId}`), sqlite)
  const resolved = new Map<string, string>()
  for (const [key, value] of found) if (value) resolved.set(key.slice(RESOLVED_PREFIX.length), value)
  return resolved
}
