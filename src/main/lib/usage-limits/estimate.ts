/**
 * Gora's own estimate of what each provider consumed: the usage metadata its
 * runs recorded (`message-metadata` run events: totalTokens / input+output,
 * Claude's totalCostUsd), summed over the last 5 hours, today and 7 days.
 * A fallback for providers that report no limits, never a quota by itself.
 *
 * Read run by run through the event log (runs/event-log.ts), newest event
 * first: the week's events are never scanned (run_events is gigabytes), and a
 * finished run is read once.
 */
import type Database from "better-sqlite3"
import type { LimitEstimate } from "../../../shared/usage-limits"
import { isPromise, runEventLog } from "../runs/event-log"
import type { RunUsage as Usage } from "../runs/run-usage"

interface SqliteLike {
  prepare(sql: string): { iterate(...params: unknown[]): Iterable<unknown>; all(...params: unknown[]): unknown[] }
}

type Reader = (runId: string) => Usage | null

const HOUR = 3_600_000

function startOfLocalDay(now: number): number {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/**
 * The computation, pausing before each run it has to read; `finished` keeps what finished runs used. It yields a promise
 * when the event log has to be asked first and takes the reader back.
 */
function* estimateSteps(sqlite: SqliteLike, now: number, finished: Map<string, Usage | null>): Generator<Promise<Reader> | void, Map<string, LimitEstimate>, Reader | void> {
  const weekAgo = now - 7 * 24 * HOUR
  const fiveHoursAgo = now - 5 * HOUR
  const dayStart = startOfLocalDay(now)
  const out = new Map<string, LimitEstimate>()
  const entry = (provider: string) => {
    let value = out.get(provider)
    if (!value) {
      value = { tokens5h: 0, tokensDay: 0, tokensWeek: 0, costUsdWeek: null, runsWeek: 0 }
      out.set(provider, value)
    }
    return value
  }
  // created_at comes from an index: in the row it sits after the run's stored input, which would be read to reach it.
  const runs = sqlite.prepare(
    `SELECT r.id AS id, r.provider AS provider, r.status AS status, recent.createdAt AS createdAt
       FROM (SELECT rowid AS rid, created_at AS createdAt FROM runs WHERE created_at >= ?) AS recent
      CROSS JOIN runs r ON r.rowid = recent.rid`,
  ).all(weekAgo) as Array<{ id: string; provider: string; status: string; createdAt: number }>
  const unread = runs.filter((run) => !finished.has(run.id)).map((run) => run.id)
  const asked = runEventLog(sqlite as unknown as Database.Database).usageReader(unread)
  const read = isPromise(asked) ? ((yield asked) as Reader) : asked
  const listed = new Set<string>()
  for (const run of runs) {
    listed.add(run.id)
    const value = entry(run.provider)
    value.runsWeek += 1
    let usage = finished.get(run.id)
    if (usage === undefined) {
      yield
      usage = read(run.id)
      // A run still going may report more.
      if (run.status !== "accepted" && run.status !== "running") finished.set(run.id, usage)
    }
    if (!usage) continue
    value.tokensWeek += usage.tokens
    if (run.createdAt >= dayStart) value.tokensDay += usage.tokens
    if (run.createdAt >= fiveHoursAgo) value.tokens5h += usage.tokens
    if (usage.cost != null) value.costUsdWeek = (value.costUsdWeek ?? 0) + usage.cost
  }
  for (const id of finished.keys()) if (!listed.has(id)) finished.delete(id)
  return out
}

/** Per chat provider id (`runs.provider`), all at once. */
export function estimateUsageByProvider(sqlite: SqliteLike, now: number): Map<string, LimitEstimate> {
  const steps = estimateSteps(sqlite, now, new Map())
  let step = steps.next()
  while (!step.done) {
    if (step.value) throw new Error("This estimate needs the asynchronous estimator")
    step = steps.next()
  }
  return step.value
}

/** The running service recomputes the estimate at most this often. */
export const ESTIMATE_TTL_MS = 5 * 60_000
/** How long the computation holds the thread before it lets other work in. */
const SLICE_MS = 20

/**
 * `estimateUsageByProvider` for a long-lived service: cached for `ESTIMATE_TTL_MS`, computed in short slices,
 * one computation at a time, reading each finished run once.
 */
export function createUsageEstimator(open: () => SqliteLike | null): (now: number) => Promise<Map<string, LimitEstimate>> {
  const finished = new Map<string, Usage | null>()
  let cached: { at: number; value: Map<string, LimitEstimate> } | null = null
  let pending: Promise<Map<string, LimitEstimate>> | null = null

  const compute = async (now: number) => {
    const sqlite = open()
    if (!sqlite) return new Map<string, LimitEstimate>()
    const steps = estimateSteps(sqlite, now, finished)
    let sliceStart = Date.now()
    let step = steps.next()
    while (!step.done) {
      if (step.value) {
        step = steps.next(await step.value)
        sliceStart = Date.now()
        continue
      }
      if (Date.now() - sliceStart >= SLICE_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        sliceStart = Date.now()
      }
      step = steps.next()
    }
    cached = { at: now, value: step.value }
    return step.value
  }

  return (now) => {
    if (cached && now - cached.at < ESTIMATE_TTL_MS) return Promise.resolve(cached.value)
    pending ??= compute(now).finally(() => { pending = null })
    return pending
  }
}
