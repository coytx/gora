/**
 * The limits service of this runtime (the server, or the desktop in local
 * mode): the scheduler for periodic sources, the hooks engines call with what
 * a run reported, and the reaction to finished runs (limit errors, a fresh
 * Codex/Kimi reading after their runs).
 */
import { join } from "node:path"
import { RUN_STATUS_CHANGED_CHANNEL, type RunStatusChangedPayload } from "../../../shared/run-status-events"
import { parseClaudeRateLimitEvent, parseCodexRateLimits, parseLimitError, type LimitErrorInfo } from "../../../shared/usage-limits-parse"
import { isWindowCurrent, limitsForProvider, tightestLimit, type LimitWindow } from "../../../shared/usage-limits"
import { registerHeadroomSource, type EngineHeadroom } from "../project-orchestrator/concurrency"
import { getRuntime } from "../../runtime"
import { getActiveClaudeAccount } from "../claude/accounts"
import { getSqlite, isDatabaseOpen } from "../db"
import { isDemoMode } from "../demo"
import { isEngineAccessRefusal, limitedText } from "./errors"
import { createUsageEstimator } from "./estimate"
import { UsageLimitsService, type LimitsDescriptor, type LimitsUpdate } from "./service"
import { describeConfiguredProviders, HttpStatusError } from "./sources"

const TICK_MS = 15_000
const MAX_BACKOFF_MS = 6 * 3_600_000
/** Never poll one source more often than this, even when runs ask for it. */
const MIN_SPACING_MS = 90_000

export interface PollSlot { nextAt: number; lastAt: number; failures: number; running: boolean }

let service: UsageLimitsService | null = null
let timer: ReturnType<typeof setInterval> | null = null
let unsubscribe: (() => void) | null = null
const slots = new Map<string, PollSlot>()

export function getUsageLimits(): UsageLimitsService | null {
  return service
}

function recentProviders(): Set<string> {
  if (!isDatabaseOpen()) return new Set()
  // Asked on every tick: the dates come from an index, so no run's stored input (before created_at in the row) is read.
  const rows = getSqlite().prepare("SELECT DISTINCT provider FROM runs WHERE rowid IN (SELECT rowid FROM runs WHERE created_at >= ?)").all(Date.now() - 7 * 86_400_000) as Array<{ provider: string }>
  return new Set(rows.map((row) => row.provider))
}

export function createRuntimeUsageLimits(): UsageLimitsService {
  return new UsageLimitsService({
    now: Date.now,
    publish: (channel, payload) => getRuntime().events.publish(channel, payload),
    describe: () => describeConfiguredProviders({ recentProviders }),
    estimate: createUsageEstimator(() => (isDatabaseOpen() ? getSqlite() : null)),
    statePath: join(getRuntime().host.paths.data, "usage-limits.json"),
    log: (line) => console.log(line),
  })
}

/** The wait before a source is read again: its interval, doubled per consecutive failure, and never shorter than the provider's `Retry-After`. */
export function nextPollDelay(baseMs: number, failures: number, retryAfterMs?: number | null): number {
  const backoff = failures ? Math.min(baseMs * 2 ** failures, MAX_BACKOFF_MS) : baseMs
  return Math.max(backoff, Math.min(retryAfterMs ?? 0, MAX_BACKOFF_MS))
}

/** One reading of a periodic source into `sink`, and when the next one is due. */
export async function runPoll(
  sink: Pick<UsageLimitsService, "record">,
  descriptor: LimitsDescriptor,
  slot: PollSlot,
  now: () => number = Date.now,
): Promise<void> {
  if (!descriptor.poll || slot.running) return
  slot.running = true
  slot.lastAt = now()
  const base = descriptor.pollEveryMs ?? 10 * 60_000
  let retryAfterMs: number | null = null
  try {
    const update = await descriptor.poll()
    sink.record(descriptor.key, update)
    slot.failures = update.error ? slot.failures + 1 : 0
  } catch (error) {
    // 429 / 403: the usage endpoint will not answer now (asked too often, or this
    // credential may not read usage). The source is not broken: what is known
    // stays without the "error" note, and run events keep feeding the windows.
    const unreadable = error instanceof HttpStatusError && (error.status === 429 || error.status === 403)
    if (unreadable) retryAfterMs = error.retryAfterMs
    sink.record(descriptor.key, { source: "poll", note: unreadable ? "percent-unavailable" : "error", error: error instanceof Error ? error.message : String(error) })
    slot.failures += 1
  } finally {
    slot.running = false
    slot.nextAt = now() + nextPollDelay(base, slot.failures, retryAfterMs)
  }
}

/**
 * Pull a source's next reading forward (after a run of that provider). A
 * source that is failing keeps its back-off: asking a rate-limited usage
 * endpoint again after every run is what keeps it answering 429.
 */
export function requestPollSoon(slot: PollSlot, now: number, delayMs: number): void {
  if (slot.failures > 0) return
  const at = Math.max(now + delayMs, slot.lastAt + MIN_SPACING_MS)
  if (at < slot.nextAt) slot.nextAt = at
}

async function tick(force = false): Promise<void> {
  if (!service) return
  const descriptors = await service.refreshDescriptors()
  const now = Date.now()
  await Promise.all(descriptors.map((descriptor) => {
    if (!descriptor.poll) return undefined
    let slot = slots.get(descriptor.key)
    if (!slot) {
      slot = { nextAt: now, lastAt: 0, failures: 0, running: false }
      slots.set(descriptor.key, slot)
    }
    if (!force && slot.nextAt > now) return undefined
    if (force && now - slot.lastAt < 10_000) return undefined
    return service ? runPoll(service, descriptor, slot) : undefined
  }))
}

/** Read a source again soon (after a run of that provider). */
export function pollLimitsSoon(key: string, delayMs = 3000): void {
  const slot = slots.get(key)
  if (slot) requestPollSoon(slot, Date.now(), delayMs)
}

/**
 * Read the source behind one provider again now (the scheduler does it while that provider's limit only READS as used
 * up, so a stale reading cannot keep holding work back). Never more often than `MIN_SPACING_MS` per source, and a source
 * that is failing keeps its own back-off: asking a refused endpoint again is what keeps it refusing.
 */
export async function reprobeProviderLimit(providerId: string, now: () => number = Date.now): Promise<void> {
  if (!service) return
  await service.refreshDescriptors()
  const descriptor = service.descriptors().find((item) => item.providerIds.includes(providerId))
  if (!descriptor?.poll) return
  let slot = slots.get(descriptor.key)
  if (!slot) {
    slot = { nextAt: now(), lastAt: 0, failures: 0, running: false }
    slots.set(descriptor.key, slot)
  }
  if (now() - slot.lastAt < MIN_SPACING_MS || (slot.failures > 0 && slot.nextAt > now())) return
  await runPoll(service, descriptor, slot, now)
}

/** Settings «Обновить»: every source now (at most once per 10 s each). */
export async function refreshUsageLimits(): Promise<void> {
  await tick(true)
  await service?.publishNow(true)
}

function keyForProvider(providerId: string): string | null {
  return service?.descriptors().find((descriptor) => descriptor.providerIds.includes(providerId))?.key ?? null
}

function onRunStatus(payload: RunStatusChangedPayload): void {
  if (!service || (payload.status !== "failed" && payload.status !== "completed")) return
  if (!isDatabaseOpen()) return
  const row = getSqlite().prepare("SELECT provider, error_text AS errorText, accepted_at AS acceptedAt FROM runs WHERE id = ?").get(payload.runId) as { provider: string; errorText: string | null; acceptedAt: number } | undefined
  if (!row) return
  const key = keyForProvider(row.provider)
  if (key === "codex") pollLimitsSoon("codex")
  if (key === "kimi") pollLimitsSoon("kimi", 1000)
  if (key?.startsWith("claude:")) pollLimitsSoon(key, 5000)
  if (!key) return
  if (payload.status === "completed") {
    // A run accepted after the block was recorded went through: the block is over.
    service.clearBlock(key, row.acceptedAt)
    // Each Claude run is a fresh CLI process: a used-up window would have refused it or reported extra usage.
    if (key.startsWith("claude:")) {
      const seen = lastClaudeEventAt.get(key)
      service.dropUsedUpRunPercents(key, row.acceptedAt, (windowId) => Math.max(seen?.get(windowId) ?? 0, seen?.get(ANY_WINDOW) ?? 0))
    }
    service.schedulePublish()
    return
  }
  const limit = parseLimitError(row.errorText, { now: Date.now() })
  if (limit) recordRunLimitError(row.provider, limit)
  else if (isEngineAccessRefusal(row.errorText)) recordEngineAccessRefusal(row.provider)
}

/** How long an engine that refused the owner's account is left out of automatic selection. */
export const ACCESS_REFUSAL_BLOCK_MS = 3_600_000

/**
 * A run of `providerId` was refused for the account (no subscription access, not logged in): the engine is marked
 * unavailable for automatic selection for a while, the same way a run that stopped on a usage limit is. The next run
 * that goes through (`clearBlock`) lifts it earlier.
 */
export function recordEngineAccessRefusal(providerId: string, now: number = Date.now()): void {
  if (!service) return
  const key = keyForProvider(providerId)
  if (!key) return
  service.record(key, { source: "error", blockedUntil: now + ACCESS_REFUSAL_BLOCK_MS })
}

/** A run of `providerId` stopped on the provider's limit. */
export function recordRunLimitError(providerId: string, limit: LimitErrorInfo): void {
  if (!service) return
  const key = keyForProvider(providerId)
  if (!key) return
  if (limit.scope && key.startsWith("claude:")) {
    // Only Opus (or Sonnet) is used up: its own weekly window is marked, the provider and the other model keep working.
    const id = limit.scope === "opus" ? "seven_day_opus" : "seven_day_sonnet"
    const scope = limit.scope === "opus" ? "Opus" : "Sonnet"
    service.record(key, { source: "error", windows: [{ id, kind: "week", minutes: 10080, scope, usedPercent: 100, exhausted: true, resetsAt: limit.resetsAt ?? Date.now() + 6 * 3_600_000 }] })
    return
  }
  const update: LimitsUpdate = { source: "error", blockedUntil: limit.resetsAt ?? 0 }
  if (limit.windowKind) {
    const known = service.windowOfKind(key, limit.windowKind)
    const window = known ?? (key.startsWith("claude:") && (limit.windowKind === "session" || limit.windowKind === "week")
      ? { id: limit.windowKind === "session" ? "five_hour" : "seven_day", kind: limit.windowKind, minutes: limit.windowKind === "session" ? 300 : 10080, usedPercent: null, resetsAt: null }
      : null)
    if (window) update.windows = [{ ...window, usedPercent: 100, exhausted: true, resetsAt: limit.resetsAt ?? window.resetsAt }]
  }
  service.record(key, update)
}

/** A provider stopped on its limit: when it lifts (null: unknown) and the line agents read. */
export interface ProviderLimit { until: number | null; text: string; /** Only a window reading: no run failed on it. */ advisory?: boolean }

/** The owner's time zone (the phone's, else a reminder's); loaded when the runtime starts, the process zone until then. */
let ownerZone: () => string | null = () => null

/** "limited until 10 Nov, 20:00 (Europe/Moscow): usage limit reached", the reset in the owner's time zone. */
export function limitedTextForOwner(until: number | null): string {
  let zone: string | null = null
  try { zone = ownerZone() } catch { /* the process zone */ }
  return limitedText(until, zone)
}

/**
 * The limit a chat provider is stopped on right now, or null. What the engine
 * catalog shows the project's main agent and Task parents, so no task or
 * child is started on a provider that would refuse it.
 */
export function providerLimit(providerId: string): ProviderLimit | null {
  const limited = service?.limited(providerId)
  return limited ? { until: limited.until, text: limitedTextForOwner(limited.until), ...(limited.advisory ? { advisory: true } : {}) } : null
}

/**
 * The limit of one model alone: a scoped window (Claude weekly Opus / Sonnet) that is used up stops the models its
 * scope names while the provider and its other models keep taking work. Null when the provider as a whole is
 * limited (`providerLimit` says that) or nothing scoped applies.
 */
export function modelLimit(providerId: string, modelId: string | null | undefined): ProviderLimit | null {
  if (!service || !modelId) return null
  const id = modelId.toLowerCase()
  const hit = service.modelLimits(providerId).find((item) => id.includes(item.scope.toLowerCase()))
  return hit ? { until: hit.until, text: limitedTextForOwner(hit.until) } : null
}

/**
 * How much room each of `providers` has now, for the task scheduler: limited
 * (a run failed on its limit, or its plan window reads as used up) and how much
 * of its tightest window is used. Providers nothing is known about are absent.
 */
export async function engineHeadroom(providers: readonly string[]): Promise<Map<string, EngineHeadroom>> {
  const result = new Map<string, EngineHeadroom>()
  if (!service) return result
  const overview = await service.overview({ estimate: false }).catch(() => null)
  for (const provider of providers) {
    const limit = providerLimit(provider)
    const entry = limitsForProvider(overview, provider)
    const tightest = entry ? tightestLimit(entry, Date.now()) : null
    if (!limit && !tightest) continue
    result.set(provider, {
      limited: Boolean(limit),
      ...(limit?.advisory ? { advisory: true } : {}),
      usedPercent: tightest ? tightest.usedPercent : null,
      until: limit?.until ?? null,
      ...(entry ? { windows: entry.windows.filter(window => isWindowCurrent(window, Date.now())).map(window => ({ kind: window.kind, usedPercent: window.exhausted ? 100 : window.usedPercent, resetsAt: window.resetsAt })) } : {}),
    })
  }
  return result
}

/** Which providers are limited now and until when: a cached engine list is stale once this changes. */
export function limitedProvidersKey(): string {
  if (!service) return ""
  return service.descriptors()
    .flatMap((descriptor) => descriptor.providerIds)
    .map((id) => { const limited = service!.limited(id); return limited ? `${id}:${limited.until ?? 0}` : "" })
    .filter(Boolean)
    .join(",")
}

export function startUsageLimitsRuntime(): void {
  if (service || isDemoMode()) return
  service = createRuntimeUsageLimits()
  registerHeadroomSource(engineHeadroom)
  void import("../life/turn-context").then((module) => { ownerZone = module.ownerTimeZone }).catch(() => {})
  unsubscribe = getRuntime().events.subscribe((event) => {
    if (event.channel === RUN_STATUS_CHANGED_CHANNEL) {
      try { onRunStatus(event.payload as RunStatusChangedPayload) } catch (error) { console.warn("[limits] run outcome:", error) }
    }
  })
  // The first readings a little after startup, then every tick.
  setTimeout(() => void tick().catch((error) => console.warn("[limits] tick:", error)), 10_000).unref?.()
  timer = setInterval(() => void tick().catch((error) => console.warn("[limits] tick:", error)), TICK_MS)
  timer.unref?.()
}

export function stopUsageLimitsRuntime(): void {
  if (timer) clearInterval(timer)
  timer = null
  unsubscribe?.()
  unsubscribe = null
  service?.dispose()
  service = null
  registerHeadroomSource(null)
  slots.clear()
}

// ── Hooks for engines ─────────────────────────────────────────────────────

/**
 * When the last Claude rate-limit event about each window arrived, per account key; ANY_WINDOW for an event that named
 * none. In memory: after a restart the first run that goes through may clear a remembered 100 %, which it disproves.
 */
const lastClaudeEventAt = new Map<string, Map<string, number>>()
const ANY_WINDOW = "*"

function claudeKey(): string {
  return `claude:${getActiveClaudeAccount()?.id ?? "default"}`
}

/** A Claude Agent SDK `rate_limit_event` (subscription accounts only). */
export function recordClaudeRateLimitEvent(info: unknown): void {
  if (!service) return
  const update = parseClaudeRateLimitEvent(info)
  if (!update) return
  const key = claudeKey()
  const seen = lastClaudeEventAt.get(key) ?? new Map<string, number>()
  const at = Date.now()
  // The binding window (or the event as a whole), plus every window it gave a percent for. An unmeasured window is not
  // marked: a run that ends without news about it may still drop a remembered 100 %.
  seen.set(update.window?.id ?? ANY_WINDOW, at)
  for (const id of update.measured) seen.set(id, at)
  lastClaudeEventAt.set(key, seen)
  const windows: LimitWindow[] = update.windows
  service.record(key, {
    source: "run",
    windows,
    blockedUntil: update.blockedUntil,
    ...(update.allowedUnmeasured.length ? { belowWarning: update.allowedUnmeasured } : {}),
  })
}

/** A Codex rollout `token_count.rate_limits` (read after each Codex turn). */
export function recordCodexRolloutRateLimits(raw: unknown): void {
  if (!service || !raw) return
  const parsed = parseCodexRateLimits(raw)
  if (!parsed.windows.length && !parsed.credits) return
  service.record("codex", { source: "rollout", windows: parsed.windows, credits: parsed.credits ?? undefined, plan: parsed.plan, ...(parsed.reached ? {} : { blockedUntil: null }) })
}
