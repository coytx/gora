/**
 * Release locks. Two tasks of one project must not deploy the same target (a production site, a database, a store
 * listing) at once: the second one's rebase would be on a revision that is no longer live. A task takes a named lock
 * for a target before it deploys, holds it with a heartbeat, and releases it after; a task that asks for a lock somebody
 * holds waits in a queue (a durable wait, see waiting.ts `wake.releaseLock`) and is woken when the lock is its turn.
 *
 * General mechanism: the target is any short name the project picks («crm-prod»), nothing here knows what it is. The
 * records live in the profile's key/value store, one per project and target, so a lock survives a server restart.
 * A lock is held only while its holder lives: a finished, failed, cancelled or vanished task, or a holder that stopped
 * heart-beating for its TTL, no longer holds it.
 */
import type { KvSqlite } from "../db/kv"
import { kv } from "../db/kv"

const PREFIX = "release-lock:"

export const LOCK_DEFAULT_TTL_MS = 30 * 60_000
export const LOCK_MAX_TTL_MS = 4 * 3_600_000
/** The next waiter in the queue keeps its place this long after the lock was freed; then a later asker may take it. */
export const LOCK_QUEUE_GRACE_MS = 10 * 60_000

const TERMINAL = new Set(["done", "failed", "cancelled"])

export interface LockHolder {
  taskId: string
  since: number
  heartbeat: number
  ttlMs: number
  note?: string
}

/** What the last holder said it left live (so the next one rebases onto it). */
export interface LockLastRelease {
  taskId: string
  at: number
  revision?: string
  note?: string
}

export interface LockRecord {
  projectId: string
  target: string
  holder: LockHolder | null
  queue: Array<{ taskId: string; at: number }>
  /** Epoch ms the lock was last freed (the queue head's grace starts there). */
  freedAt?: number
  last?: LockLastRelease
}

export interface LockContext {
  now: number
  /** A task's status; null when it no longer exists. */
  taskStatus(taskId: string): string | null
  sqlite?: KvSqlite
}

export { normalizeLockTarget } from "./lock-target"

const keyOf = (projectId: string, target: string) => `${PREFIX}${projectId}:${target}`

function parse(raw: string | null | undefined): LockRecord | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<LockRecord>
    if (!value || typeof value.projectId !== "string" || typeof value.target !== "string") return null
    return {
      projectId: value.projectId,
      target: value.target,
      holder: value.holder && typeof value.holder.taskId === "string" ? value.holder : null,
      queue: Array.isArray(value.queue) ? value.queue.filter((entry) => entry && typeof entry.taskId === "string") : [],
      ...(typeof value.freedAt === "number" ? { freedAt: value.freedAt } : {}),
      ...(value.last ? { last: value.last } : {}),
    }
  } catch { return null }
}

function save(record: LockRecord, sqlite?: KvSqlite): void {
  if (!record.holder && !record.queue.length && !record.last) kv.remove(keyOf(record.projectId, record.target), sqlite)
  else kv.set(keyOf(record.projectId, record.target), JSON.stringify(record), sqlite)
}

export function readLock(projectId: string, target: string, sqlite?: KvSqlite): LockRecord | null {
  try { return parse(kv.get(keyOf(projectId, target), sqlite)) } catch { return null }
}

const alive = (taskId: string, ctx: LockContext): boolean => {
  const status = ctx.taskStatus(taskId)
  return status !== null && !TERMINAL.has(status)
}

/** Whether the holder still holds: its task lives and it heart-beat within its TTL. */
export function holderIsLive(holder: LockHolder | null, ctx: LockContext): boolean {
  return Boolean(holder && alive(holder.taskId, ctx) && ctx.now - holder.heartbeat < holder.ttlMs)
}

/** A record with the dead holder and dead waiters taken out (not saved). */
function settle(record: LockRecord, ctx: LockContext): LockRecord {
  const next: LockRecord = { ...record, queue: record.queue.filter((entry) => alive(entry.taskId, ctx)) }
  if (next.holder && !holderIsLive(next.holder, ctx)) {
    // It ended without releasing: the lock is freed, nothing is known about what it left live.
    next.freedAt = ctx.now
    next.last = { taskId: next.holder.taskId, at: ctx.now, note: alive(next.holder.taskId, ctx) ? "the holder stopped heart-beating (lock expired)" : "the holder task ended without releasing" }
    next.holder = null
  }
  return next
}

/** Whether `taskId` may take the lock now: nobody holds it and it is first in line (or the first one gave up its turn). */
function isTurnOf(record: LockRecord, taskId: string, ctx: LockContext): boolean {
  if (record.holder) return false
  const head = record.queue[0]
  if (!head || head.taskId === taskId) return true
  return ctx.now - (record.freedAt ?? ctx.now) >= LOCK_QUEUE_GRACE_MS
}

export type AcquireResult =
  | { acquired: true; reentrant: boolean; record: LockRecord; last: LockLastRelease | null }
  | { acquired: false; holder: LockHolder | null; position: number; record: LockRecord }

export function acquireLock(
  input: { projectId: string; target: string; taskId: string; ttlMs?: number; note?: string },
  ctx: LockContext,
): AcquireResult {
  const record = settle(readLock(input.projectId, input.target, ctx.sqlite) ?? { projectId: input.projectId, target: input.target, holder: null, queue: [] }, ctx)
  const ttlMs = Math.min(Math.max(input.ttlMs ?? LOCK_DEFAULT_TTL_MS, 60_000), LOCK_MAX_TTL_MS)
  if (record.holder?.taskId === input.taskId) {
    record.holder = { ...record.holder, heartbeat: ctx.now, ttlMs, ...(input.note ? { note: input.note } : {}) }
    save(record, ctx.sqlite)
    return { acquired: true, reentrant: true, record, last: record.last ?? null }
  }
  if (isTurnOf(record, input.taskId, ctx)) {
    record.queue = record.queue.filter((entry) => entry.taskId !== input.taskId)
    record.holder = { taskId: input.taskId, since: ctx.now, heartbeat: ctx.now, ttlMs, ...(input.note ? { note: input.note } : {}) }
    delete record.freedAt
    save(record, ctx.sqlite)
    return { acquired: true, reentrant: false, record, last: record.last ?? null }
  }
  if (!record.queue.some((entry) => entry.taskId === input.taskId)) record.queue.push({ taskId: input.taskId, at: ctx.now })
  save(record, ctx.sqlite)
  return { acquired: false, holder: record.holder, position: record.queue.findIndex((entry) => entry.taskId === input.taskId) + 1, record }
}

/** The holder says it is alive (and may extend the TTL). False when it holds nothing on that target. */
export function heartbeatLock(input: { projectId: string; target: string; taskId: string; ttlMs?: number }, ctx: LockContext): boolean {
  const record = readLock(input.projectId, input.target, ctx.sqlite)
  if (!record?.holder || record.holder.taskId !== input.taskId) return false
  const ttlMs = input.ttlMs === undefined ? record.holder.ttlMs : Math.min(Math.max(input.ttlMs, 60_000), LOCK_MAX_TTL_MS)
  save({ ...record, holder: { ...record.holder, heartbeat: ctx.now, ttlMs } }, ctx.sqlite)
  return true
}

/** The holder gives the lock back, saying what it left live. False when it holds nothing on that target. */
export function releaseLock(
  input: { projectId: string; target: string; taskId: string; revision?: string; note?: string },
  ctx: LockContext,
): boolean {
  const record = readLock(input.projectId, input.target, ctx.sqlite)
  if (!record?.holder || record.holder.taskId !== input.taskId) return false
  save({
    ...record,
    holder: null,
    freedAt: ctx.now,
    last: { taskId: input.taskId, at: ctx.now, ...(input.revision ? { revision: input.revision.slice(0, 200) } : {}), ...(input.note ? { note: input.note.slice(0, 300) } : {}) },
  }, ctx.sqlite)
  return true
}

function allRecords(sqlite?: KvSqlite): LockRecord[] {
  try {
    return kv.listPrefix(PREFIX, {}, sqlite).map((entry) => parse(entry.value)).filter((record): record is LockRecord => Boolean(record))
  } catch { return [] }
}

/** Every lock `taskId` holds is freed (the task finished, failed or was cancelled) and it leaves every queue. Returns the freed targets. */
export function releaseTaskLocks(taskId: string, ctx: LockContext): string[] {
  const freed: string[] = []
  for (const record of allRecords(ctx.sqlite)) {
    const holds = record.holder?.taskId === taskId
    const queued = record.queue.some((entry) => entry.taskId === taskId)
    if (!holds && !queued) continue
    const next: LockRecord = { ...record, queue: record.queue.filter((entry) => entry.taskId !== taskId) }
    if (holds) {
      next.holder = null
      next.freedAt = ctx.now
      next.last = { taskId, at: ctx.now, note: "the holder task ended without releasing" }
      freed.push(record.target)
    }
    save(next, ctx.sqlite)
  }
  return freed
}

/**
 * Whether a durable wait still counts as the holder working: it waits for something that really ends (tasks, sub-agents, its own
 * background job, a file, a pid, a lock). A wait for the owner or a bare timer is parked, not working: its heartbeat is not
 * refreshed, so the TTL frees the lock.
 */
export function holdsLockWhileWaiting(waiting: { wake?: { tasks?: string[]; subagents?: boolean; backgroundJob?: boolean; untilFile?: string; untilPid?: number; releaseLock?: string; owner?: boolean; afterMinutes?: number } } | null | undefined): boolean {
  const wake = waiting?.wake
  if (!waiting || !wake || wake.owner) return false
  return Boolean(wake.tasks?.length || wake.subagents || wake.backgroundJob || wake.untilFile || wake.untilPid !== undefined || wake.releaseLock)
}

/**
 * The runner's sweep: holders whose task is alive and is working or durably waiting keep their lock (their heartbeat is
 * refreshed: a task parked on a long deploy watch is not silent), dead or expired holders are freed, dead waiters leave.
 * Returns the targets that were freed.
 */
export function sweepLocks(ctx: LockContext, isWorking: (taskId: string) => boolean): string[] {
  const freed: string[] = []
  for (const record of allRecords(ctx.sqlite)) {
    let next = record
    if (record.holder && alive(record.holder.taskId, ctx) && isWorking(record.holder.taskId)) next = { ...record, holder: { ...record.holder, heartbeat: ctx.now } }
    next = settle(next, ctx)
    if (record.holder && !next.holder) freed.push(record.target)
    if (JSON.stringify(next) !== JSON.stringify(record)) save(next, ctx.sqlite)
    else if (!next.holder && !next.queue.length && next.last && ctx.now - next.last.at > 7 * 24 * 3_600_000) kv.remove(keyOf(next.projectId, next.target), ctx.sqlite)
  }
  return freed
}

/** The wake probe: the lock on `target` is this task's to take (free, and it is first in line or nobody is). */
export function lockIsFreeFor(projectId: string, target: string, taskId: string, ctx: LockContext): boolean {
  const record = readLock(projectId, target, ctx.sqlite)
  if (!record) return true
  return isTurnOf(settle(record, ctx), taskId, ctx)
}

/** The target `taskId` is queued for in its project, if any (a waiting report is then woken by that lock). */
export function queuedLockTarget(projectId: string, taskId: string, sqlite?: KvSqlite): string | null {
  return allRecords(sqlite).find((record) => record.projectId === projectId && record.queue.some((entry) => entry.taskId === taskId))?.target ?? null
}

export interface LockView {
  target: string
  holder: (LockHolder & { live: boolean }) | null
  queue: Array<{ taskId: string; at: number }>
  last: LockLastRelease | null
}

/** The project's locks that are held or have waiters (held ones first), dead holders already dropped. */
export function listProjectLocks(projectId: string, ctx: LockContext): LockView[] {
  return allRecords(ctx.sqlite)
    .filter((record) => record.projectId === projectId)
    .map((record) => settle(record, ctx))
    .filter((record) => record.holder || record.queue.length)
    .map((record) => ({
      target: record.target,
      holder: record.holder ? { ...record.holder, live: true } : null,
      queue: record.queue,
      last: record.last ?? null,
    }))
    .sort((a, b) => Number(Boolean(b.holder)) - Number(Boolean(a.holder)) || a.target.localeCompare(b.target))
}

/** The held locks as lines for the main agent's task context. */
export function describeLocks(views: readonly LockView[], titleOf: (taskId: string) => string, now: number): string[] {
  const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000))
  return views.map((view) => {
    const holder = view.holder ? `held by ${view.holder.taskId} «${titleOf(view.holder.taskId)}» for ${minutes(now - view.holder.since)} min${view.holder.note ? ` (${view.holder.note})` : ""}` : "free"
    const waiting = view.queue.length ? `; waiting: ${view.queue.map((entry) => `${entry.taskId} «${titleOf(entry.taskId)}»`).join(", ")}` : ""
    const last = view.last?.revision ? `; last released at revision ${view.last.revision}` : ""
    return `- ${view.target}: ${holder}${waiting}${last}`
  })
}
