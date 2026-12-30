/**
 * The latest known limits per provider/account. Sources write into it (run
 * events, errors, polls); `overview()` merges that with what is configured
 * right now and Gora's own token estimate. Every change is published on
 * `limits:changed`; a window crossing 80 % / 95 % is published once per
 * window period on `limits:alert`. State and the fired alerts survive a
 * restart in one small JSON file.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import {
  detectThresholdCrossings,
  isAlertKeyStale,
  isWindowCurrent,
  LIMITS_ALERT_CHANNEL,
  LIMITS_CHANGED_CHANNEL,
  type LimitAlert,
  type LimitCredits,
  type LimitEstimate,
  type LimitFamily,
  type LimitNote,
  type LimitSource,
  type LimitsOverview,
  type LimitWindow,
  type ProviderLimits,
} from "../../../shared/usage-limits"

/** A provider/account Gora can run on right now (from the current configuration). */
export interface LimitsDescriptor {
  key: string
  family: LimitFamily
  label: string
  account: string | null
  providerIds: string[]
  /** Fixed note when the provider never reports limits ("local", "unsupported"). */
  note?: LimitNote | null
  /** Periodic source; absent when the provider has no limits API. */
  poll?: () => Promise<LimitsUpdate>
  pollEveryMs?: number
}

/** What a source learned. `windows` merge by id unless `replaceWindows`. */
export interface LimitsUpdate {
  windows?: LimitWindow[]
  replaceWindows?: boolean
  credits?: LimitCredits | null
  plan?: string | null
  account?: string | null
  source: LimitSource
  /** Set when the source could not read anything new; real numbers are kept. */
  note?: LimitNote | null
  /** A run failed on the limit (ms; 0 = unknown reset); null clears it. */
  blockedUntil?: number | null
  /** Error text of a failed poll (logged, never shown raw). */
  error?: string | null
  /** Window ids the source reports as allowed with nothing to warn about: a remembered 100 % of theirs is not carried. */
  belowWarning?: string[]
}

interface StoredLimits {
  windows: LimitWindow[]
  credits: LimitCredits | null
  plan: string | null
  account: string | null
  updatedAt: number | null
  source: LimitSource | null
  note: LimitNote | null
  blockedUntil: number | null
  /** When the block was recorded (a later successful run lifts it). */
  blockedAt?: number | null
  /**
   * Window id → the reset time of the period in which a run went through
   * although the window read as used up (paid extra usage): that reading does
   * not stop runs until the window resets.
   */
  passed?: Record<string, number>
}

export interface UsageLimitsDeps {
  now: () => number
  publish: (channel: string, payload: unknown) => void
  describe: () => Promise<LimitsDescriptor[]>
  estimate: (now: number) => Map<string, LimitEstimate> | Promise<Map<string, LimitEstimate>>
  /** JSON file for state and fired alerts; null keeps everything in memory. */
  statePath: string | null
  log?: (line: string) => void
  /** Delay before a change is published (coalesces bursts). */
  publishDelayMs?: number
}

const MINUTE = 60_000
const EMPTY = (): StoredLimits => ({ windows: [], credits: null, plan: null, account: null, updatedAt: null, source: null, note: null, blockedUntil: null })
const MAX_FIRED = 500
/** A window is considered the same period while its reset moves by less than this. */
const SAME_PERIOD_MS = 10 * 60_000
/** A block whose reset the provider did not name is tried again after this long. */
const UNKNOWN_RESET_BLOCK_MS = 6 * 3_600_000

export class UsageLimitsService {
  private readonly state = new Map<string, StoredLimits>()
  private readonly fired = new Set<string>()
  private publishTimer: ReturnType<typeof setTimeout> | null = null
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private lastDescriptors: LimitsDescriptor[] = []
  private lastPublished = ""
  private readonly lastError = new Map<string, string>()

  constructor(private readonly deps: UsageLimitsDeps) {
    this.load()
  }

  /** Merge what a source learned into `key`, announce crossings, schedule a publish. */
  record(key: string, update: LimitsUpdate): void {
    const now = this.deps.now()
    const previous = this.state.get(key) ?? EMPTY()
    const next: StoredLimits = { ...previous }
    const learned = Boolean(update.windows?.length || update.credits !== undefined || update.blockedUntil !== undefined)
    if (update.windows) {
      const fresh = new Set(update.belowWarning ?? [])
      next.windows = update.replaceWindows ? update.windows.map((w) => this.carry(w, previous.windows, fresh)) : this.mergeWindows(previous.windows, update.windows, fresh)
    }
    if (update.credits !== undefined) next.credits = update.credits
    if (update.plan) next.plan = update.plan
    if (update.account) next.account = update.account
    if (update.blockedUntil !== undefined) {
      next.blockedUntil = update.blockedUntil
      next.blockedAt = update.blockedUntil == null ? null : now
    }
    if (learned) {
      next.updatedAt = now
      next.source = update.source
      // A run event does not make the refused endpoint answer: keep saying the percents are missing until a poll succeeds.
      next.note = update.source !== "poll" && previous.note === "percent-unavailable" && update.note == null ? previous.note : update.note ?? null
    } else if (update.note !== undefined) {
      next.note = update.note
    }
    // A source that keeps failing the same way is logged once, not on every attempt.
    if (update.error) {
      if (this.lastError.get(key) !== update.error) this.deps.log?.(`[limits] ${key}: ${update.error}`)
      this.lastError.set(key, update.error)
    } else if (update.source === "poll") {
      this.lastError.delete(key)
    }
    this.state.set(key, next)
    this.announce(key, next, now)
    this.schedulePersist()
    this.schedulePublish()
  }

  /**
   * A run accepted at `since` went through, and the provider said nothing about these windows since then. A window
   * remembered as used up (100 %) from run events is not used up any more: a used-up window refuses the run or reports
   * paid extra usage on the first answer of every new session (Anthropic resets limits early without moving the reset
   * time). Lower percents stay: the CLI warns about them only early in a window, so silence proves nothing there.
   * Healthy poll readings are left alone.
   */
  dropUsedUpRunPercents(key: string, since: number, lastEventAt: (windowId: string) => number): void {
    const current = this.state.get(key)
    if (!current || (current.source === "poll" && current.note !== "percent-unavailable")) return
    const stale = (w: LimitWindow) => w.usedPercent != null && w.usedPercent >= 100 && lastEventAt(w.id) < since
    if (!current.windows.some(stale)) return
    this.state.set(key, { ...current, windows: current.windows.map((w) => (stale(w) ? { ...w, usedPercent: null, exhausted: false } : w)) })
    this.schedulePersist()
    this.schedulePublish()
  }

  /** A run accepted at `since` succeeded: a block recorded before it is over, and windows read as used up do not stop runs. */
  clearBlock(key: string, since: number = this.deps.now()): void {
    const current = this.state.get(key)
    if (!current) return
    const spent = current.windows.filter((w) => w.exhausted)
    if (current.blockedUntil == null && !spent.length) return
    if (current.blockedAt != null && current.blockedAt > since) return
    const passed = { ...current.passed }
    for (const window of spent) if (window.resetsAt != null) passed[window.id] = window.resetsAt
    this.state.set(key, { ...current, blockedUntil: null, blockedAt: null, passed, windows: current.windows.map((w) => (w.exhausted ? { ...w, exhausted: false } : w)) })
    this.schedulePersist()
    this.schedulePublish()
  }

  /**
   * Whether a chat provider is stopped on its limit right now, and until when
   * (null: the provider did not say). A run that failed on the limit, or a
   * plan-wide window the provider reports as used up (`advisory`: no run has
   * failed on it, so work may still start); both end at the reset time or
   * with the next run that goes through (`clearBlock`).
   */
  limited(providerId: string): { until: number | null; advisory?: true } | null {
    const descriptor = this.lastDescriptors.find((d) => d.providerIds.includes(providerId))
    const stored = descriptor ? this.state.get(descriptor.key) : undefined
    if (!stored) return null
    const now = this.deps.now()
    const blockedUntil = this.activeBlock(stored, now)
    if (blockedUntil != null) return { until: blockedUntil || null }
    const spent = stored.windows.find((w) => {
      if (!w.exhausted || w.scope || w.resetsAt == null || w.resetsAt <= now) return false
      const passed = stored.passed?.[w.id]
      return passed == null || Math.abs(passed - w.resetsAt) >= SAME_PERIOD_MS
    })
    if (!spent) return null
    // A window reading is not a refusal where the plan may carry paid extra usage (and only a run that fails tells): advisory.
    // A provider that names its plan and shows no credits (Codex free) has nothing to fall back on: used up means blocked.
    const noExtraUsage = stored.plan != null && !(stored.credits && (stored.credits.unlimited || (stored.credits.remaining ?? 0) > 0))
    return noExtraUsage ? { until: spent.resetsAt } : { until: spent.resetsAt, advisory: true }
  }

  /**
   * The scoped windows (Claude weekly Opus / Sonnet, a Codex model limit) of a provider that are used up now:
   * each stops only the models its scope names, not the provider.
   */
  modelLimits(providerId: string): Array<{ scope: string; until: number }> {
    const descriptor = this.lastDescriptors.find((d) => d.providerIds.includes(providerId))
    const stored = descriptor ? this.state.get(descriptor.key) : undefined
    if (!stored) return []
    const now = this.deps.now()
    return stored.windows
      .filter((w) => {
        if (!w.exhausted || !w.scope || w.resetsAt == null || w.resetsAt <= now) return false
        const passed = stored.passed?.[w.id]
        return passed == null || Math.abs(passed - w.resetsAt) >= SAME_PERIOD_MS
      })
      .map((w) => ({ scope: w.scope!, until: w.resetsAt! }))
  }

  /** The stored block while it holds: until its reset, or (reset unknown, 0) for a few hours after it was recorded. */
  private activeBlock(stored: StoredLimits, now: number): number | null {
    if (stored.blockedUntil == null) return null
    const holds = stored.blockedUntil === 0
      ? now - (stored.blockedAt ?? stored.updatedAt ?? 0) < UNKNOWN_RESET_BLOCK_MS
      : stored.blockedUntil > now
    return holds ? stored.blockedUntil : null
  }

  descriptors(): LimitsDescriptor[] {
    return this.lastDescriptors
  }

  /** Re-read what is configured (accounts, keys, logins); the last good answer on failure. */
  async refreshDescriptors(): Promise<LimitsDescriptor[]> {
    try {
      this.lastDescriptors = await this.deps.describe()
    } catch (error) {
      this.deps.log?.(`[limits] describe failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return this.lastDescriptors
  }

  /** The stored window of a kind (a limit error names "weekly", not an id). */
  windowOfKind(key: string, kind: LimitWindow["kind"]): LimitWindow | null {
    const windows = this.state.get(key)?.windows ?? []
    return windows.find((w) => w.kind === kind && !w.scope) ?? windows.find((w) => w.kind === kind) ?? null
  }

  /**
   * Every configured provider with its latest state, estimate and freshness.
   * `estimate: false` for readers of the limits alone (the task scheduler): counting tokens reads run events.
   */
  async overview(options: { estimate?: boolean } = {}): Promise<LimitsOverview> {
    const descriptors = await this.refreshDescriptors()
    let estimates = new Map<string, LimitEstimate>()
    if (options.estimate !== false) {
      try {
        estimates = await this.deps.estimate(this.deps.now())
      } catch (error) {
        this.deps.log?.(`[limits] estimate failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const now = this.deps.now()
    const providers: ProviderLimits[] = descriptors.map((descriptor) => {
      const stored = this.state.get(descriptor.key) ?? EMPTY()
      const windows = stored.windows
        // A window that reset more than a whole period ago and was never reported again says nothing (a 5-hour window from last week).
        .filter((w) => !(w.resetsAt != null && w.minutes && now - w.resetsAt > w.minutes * MINUTE))
        .map((w) => (isWindowCurrent(w, now) ? w : { ...w, usedPercent: null, exhausted: false }))
      const blockedUntil = this.activeBlock(stored, now)
      const estimate = descriptor.providerIds.map((id) => estimates.get(id)).find(Boolean) ?? null
      const hasData = windows.some((w) => w.usedPercent != null || w.resetsAt != null) || stored.credits != null
      return {
        key: descriptor.key,
        family: descriptor.family,
        label: descriptor.label,
        account: stored.account ?? descriptor.account,
        plan: stored.plan,
        providerIds: descriptor.providerIds,
        windows,
        credits: stored.credits,
        updatedAt: stored.updatedAt,
        source: stored.source,
        // Percents the endpoint refused to refresh are only worth a note when no window still carries one.
        note: descriptor.note ?? (stored.note === "percent-unavailable" && windows.some((w) => w.usedPercent != null) ? null : stored.note) ?? (hasData ? null : "no-data"),
        blockedUntil,
        estimate,
      }
    })
    return { providers, at: now }
  }

  /** Publish the overview now when it differs from the last one published (`force`: always). */
  async publishNow(force = false): Promise<LimitsOverview> {
    if (this.publishTimer) { clearTimeout(this.publishTimer); this.publishTimer = null }
    const overview = await this.overview()
    const fingerprint = JSON.stringify(overview.providers)
    if (!force && fingerprint === this.lastPublished) return overview
    this.lastPublished = fingerprint
    try { this.deps.publish(LIMITS_CHANGED_CHANNEL, overview) } catch { /* a viewer notification never fails a source */ }
    return overview
  }

  schedulePublish(): void {
    if (this.publishTimer) return
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null
      void this.publishNow()
    }, this.deps.publishDelayMs ?? 500)
    this.publishTimer.unref?.()
  }

  dispose(): void {
    if (this.publishTimer) clearTimeout(this.publishTimer)
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persist() }
    this.publishTimer = null
    this.persistTimer = null
  }

  /** Same window, same period: keep a percent the new reading lacks. */
  private carry(update: LimitWindow, previous: LimitWindow[], fresh: ReadonlySet<string> = new Set()): LimitWindow {
    if (update.usedPercent != null) return update
    const before = previous.find((w) => w.id === update.id)
    if (!before || before.usedPercent == null) return update
    // "Allowed" with nothing to warn about: a remembered used-up reading is over; a lower one may still hold.
    if (fresh.has(update.id) && before.usedPercent >= 100) return update
    const samePeriod = before.resetsAt != null && update.resetsAt != null && Math.abs(before.resetsAt - update.resetsAt) < SAME_PERIOD_MS
    return samePeriod ? { ...update, usedPercent: before.usedPercent } : update
  }

  private mergeWindows(previous: LimitWindow[], updates: LimitWindow[], fresh: ReadonlySet<string> = new Set()): LimitWindow[] {
    const out = previous.slice()
    for (const update of updates) {
      const merged = this.carry(update, previous, fresh)
      const index = out.findIndex((w) => w.id === update.id)
      if (index >= 0) out[index] = merged
      else out.push(merged)
    }
    return out
  }

  private announce(key: string, stored: StoredLimits, now: number): void {
    const descriptor = this.lastDescriptors.find((d) => d.key === key)
    const view: ProviderLimits = {
      key, family: descriptor?.family ?? "openai-compatible", label: descriptor?.label ?? key, account: stored.account, plan: stored.plan,
      providerIds: descriptor?.providerIds ?? [], windows: stored.windows, credits: stored.credits, updatedAt: stored.updatedAt,
      source: stored.source, note: stored.note, blockedUntil: stored.blockedUntil, estimate: null,
    }
    const { alerts, fire } = detectThresholdCrossings(view, this.fired, now)
    for (const id of fire) this.fired.add(id)
    if (this.fired.size > MAX_FIRED) {
      for (const id of this.fired) {
        if (this.fired.size <= MAX_FIRED) break
        this.fired.delete(id)
      }
    }
    for (const alert of alerts) {
      this.deps.log?.(`[limits] ${key} ${alert.windowId} crossed ${alert.threshold}% (${alert.usedPercent}%)`)
      try { this.deps.publish(LIMITS_ALERT_CHANNEL, alert satisfies LimitAlert) } catch { /* see above */ }
    }
  }

  private schedulePersist(): void {
    if (!this.deps.statePath || this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persist()
    }, 1000)
    this.persistTimer.unref?.()
  }

  private persist(): void {
    const path = this.deps.statePath
    if (!path) return
    const now = this.deps.now()
    for (const id of this.fired) if (isAlertKeyStale(id, now)) this.fired.delete(id)
    try {
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, states: Object.fromEntries(this.state), fired: [...this.fired] }), { mode: 0o600 })
      renameSync(tmp, path)
    } catch (error) {
      this.deps.log?.(`[limits] could not save state: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private load(): void {
    const path = this.deps.statePath
    if (!path) return
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as { version?: number; states?: Record<string, StoredLimits>; fired?: string[] }
      if (raw.version !== 1) return
      for (const [key, value] of Object.entries(raw.states ?? {})) {
        if (value && Array.isArray(value.windows)) this.state.set(key, { ...EMPTY(), ...value })
      }
      for (const id of raw.fired ?? []) if (typeof id === "string") this.fired.add(id)
    } catch {
      // First start or an unreadable file: start empty.
    }
  }
}
