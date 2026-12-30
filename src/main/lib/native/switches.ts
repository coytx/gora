/**
 * Which features go to `gora-core`: `off` TypeScript, `shadow` both with the differences logged and the TypeScript result
 * used, `on` the sidecar. One row of `hub_runtime`, changed while the server runs (`runtime.native.*`); `GORA_NATIVE`
 * overrides all of them. A store that already moved into the sidecar does not come back because its switch is off.
 */
import { isDatabaseOpen } from "../db"
import { kv, type KvSqlite } from "../db/kv"

export const NATIVE_FEATURES = ["scan", "canvas", "design", "files", "jobs", "events", "transcripts", "paint"] as const
export type NativeFeature = (typeof NATIVE_FEATURES)[number]
export const NATIVE_MODES = ["off", "shadow", "on"] as const
export type NativeMode = (typeof NATIVE_MODES)[number]
export type NativeSwitches = Record<NativeFeature, NativeMode>
/** A run event could only be compared by writing it a second time, and a write is never shadowed. */
const NO_SHADOW: ReadonlySet<NativeFeature> = new Set<NativeFeature>(["events"])
const allowed = (feature: NativeFeature, mode: unknown): mode is NativeMode =>
  NATIVE_MODES.includes(mode as NativeMode) && !(mode === "shadow" && NO_SHADOW.has(feature))

export const NATIVE_SWITCHES_KEY = "native.switches"
/** The row is read at most this often. */
const REFRESH_MS = 3_000

let cache: { at: number; value: NativeSwitches } | null = null

const clean = (stored: unknown): NativeSwitches => {
  const row = (stored ?? {}) as Record<string, unknown>
  return Object.fromEntries(NATIVE_FEATURES.map((f) => [f, allowed(f, row[f]) ? row[f] : "off"])) as NativeSwitches
}

/** `canvas` and `design` write the same files (`.gora/design`): one `on` without the other would be two writing processes. */
const halfMoved = (switches: NativeSwitches): boolean => (switches.canvas === "on") !== (switches.design === "on")

export function nativeOverride(env: NodeJS.ProcessEnv = process.env): NativeMode | null {
  return NATIVE_MODES.find((mode) => mode === env.GORA_NATIVE) ?? null
}

/** The stored switches, without the override. */
export function nativeSwitches(sqlite?: KvSqlite, now = Date.now()): NativeSwitches {
  if (cache && now - cache.at < REFRESH_MS) return cache.value
  let value = cache?.value ?? clean(null)
  try {
    // a read must not open the database
    if (!sqlite && !isDatabaseOpen()) return value
    value = clean(kv.getJson(NATIVE_SWITCHES_KEY, sqlite))
    if (halfMoved(value)) value = { ...value, canvas: value.canvas === "on" ? "off" : value.canvas, design: value.design === "on" ? "off" : value.design }
  } catch { /* the row cannot be read now: the last known stays, a switch never flips by itself */ }
  cache = { at: now, value }
  return value
}

export function nativeMode(feature: NativeFeature, env: NodeJS.ProcessEnv = process.env): NativeMode {
  if (feature === "paint") return paintMode(env)
  return nativeOverride(env) ?? nativeSwitches()[feature]
}

/**
 * `paint` draws boards in `gora-core` instead of the browser, so it acts only while `canvas` is on. `GORA_NATIVE` can turn it
 * off with the rest but not on: which pictures are drawn is a choice of its own.
 */
function paintMode(env: NodeJS.ProcessEnv): NativeMode {
  const override = nativeOverride(env)
  return override === "off" || nativeMode("canvas", env) !== "on" ? "off" : nativeSwitches().paint
}

export function setNativeSwitches(patch: Partial<NativeSwitches>, sqlite?: KvSqlite): NativeSwitches {
  for (const feature of NO_SHADOW) {
    if (patch[feature] === "shadow") throw new Error(`${feature} has no shadow mode: a run event cannot be compared without being written a second time`)
  }
  const next = clean({ ...clean(kv.getJson(NATIVE_SWITCHES_KEY, sqlite)), ...patch })
  if (halfMoved(next)) throw new Error("canvas and design write the same files: switch both to on, or neither")
  // switching the canvas back is never refused: the painter then rests until the canvas is on again
  if (patch.paint && patch.paint !== "off" && next.canvas !== "on") throw new Error("paint draws the boards of a canvas that is on")
  kv.setJson(NATIVE_SWITCHES_KEY, next, sqlite)
  cache = { at: Date.now(), value: next }
  return next
}

/** Tests: read the row again. */
export function forgetNativeSwitches(): void {
  cache = null
}
