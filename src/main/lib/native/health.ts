/** What `gora-core` did for each feature since the server started, and the pause of one that keeps failing. */
export interface FeatureHealth {
  calls: number
  failures: number
  /** Times TypeScript did the work although the switch asked for `gora-core`. */
  fallbacks: number
  totalMs: number
  maxMs: number
  lastFailure: { code: string; at: number } | null
  pausedUntil: number
}

/** Failures of the process or the pipe; a refusal such as a board that is not valid is an ordinary answer. */
const BROKEN = new Set(["UNAVAILABLE", "VERSION", "CRASHED", "TIMEOUT", "PANIC", "INTERNAL", "TOO_LARGE"])
const BREAK_AFTER = 5
export const PAUSE_MS = 10 * 60_000

const features = new Map<string, FeatureHealth & { inARow: number; incident?: object }>()

const of = (feature: string) => {
  let health = features.get(feature)
  if (!health) features.set(feature, (health = { calls: 0, failures: 0, fallbacks: 0, totalMs: 0, maxMs: 0, lastFailure: null, pausedUntil: 0, inARow: 0 }))
  return health
}

/** The feature a method counts for, when the caller does not say. */
export const featureOf = (method: string): string => {
  const prefix = method.split(".", 1)[0]!
  return prefix === "canvas_tool" ? "canvas" : prefix
}

/**
 * `code` when the call failed. `incident` is what took the call down with it: every call of one end of the process
 * carries the same, and they count once towards the pause.
 */
export function noteCall(feature: string, ms: number, code?: string, now = Date.now(), log: (line: string) => void = console.warn, incident?: object): void {
  const health = of(feature)
  health.calls++
  health.totalMs += ms
  health.maxMs = Math.max(health.maxMs, ms)
  if (code === undefined) {
    health.inARow = 0
    return
  }
  // the caller gave up: nothing is wrong with the process
  if (code === "ABORTED" || code === "NO_METHOD") return
  health.failures++
  health.lastFailure = { code, at: now }
  if (!BROKEN.has(code) || (incident && incident === health.incident)) return
  health.incident = incident
  if (++health.inARow < BREAK_AFTER) return
  health.inARow = 0
  health.pausedUntil = now + PAUSE_MS
  log(`[native] ${feature}: ${BREAK_AFTER} failures in a row (${code}), TypeScript does it for ${PAUSE_MS / 60_000} min`)
}

export function noteFallback(feature: string): void {
  of(feature).fallbacks++
}

/** `canvas` and `design` write the same files: one paused without the other would be two writing processes. */
const WITH: Record<string, string[]> = { canvas: ["canvas", "design"], design: ["canvas", "design"] }

export const paused = (feature: string, now = Date.now()): boolean =>
  (WITH[feature] ?? [feature]).some((name) => (features.get(name)?.pausedUntil ?? 0) > now)

export function featureHealth(): Record<string, FeatureHealth> {
  return Object.fromEntries([...features].map(([name, { inARow: _, incident: __, ...health }]) => [name, { ...health, totalMs: Math.round(health.totalMs), maxMs: Math.round(health.maxMs) }]))
}

/** Tests. */
export function resetNativeHealth(): void {
  features.clear()
}
