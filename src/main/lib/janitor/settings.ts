/**
 * The janitor's knobs (Settings → Агенты → «Уборка»). One JSON document in the profile's key/value store; every value
 * is clamped on read, so a hand-edited or old document can never turn into something unsafe. Defaults are the
 * conservative ones the owner asked for (task resources 2 h idle, stopped containers 24 h, local model 30 min,
 * worktrees of finished tasks 3 days, task-artifacts 14 days).
 */
import { getJson, setJson, type KvSqlite } from "../db/kv"

export interface JanitorSettings {
  /** The nightly run and the self-cleaning agent's schedule. «На запрос» (on demand) always works. */
  nightly: boolean
  /** Hour of the night (server time) the nightly run starts. */
  nightlyHour: number
  /** Stop containers a task started when it ends or sits idle; remove stopped ones later. */
  taskResources: boolean
  /** Hours a task may sit without work before its containers are stopped; 0 = only when the task ends. */
  taskIdleHours: number
  /** Hours a stopped task container is kept before it is removed. */
  stoppedRemoveHours: number
  /** Minutes the local model may sit unused before it is stopped; 0 = never. */
  localModelIdleMinutes: number
  worktrees: boolean
  worktreeIdleDays: number
  artifacts: boolean
  artifactDays: number
  dockerPrune: boolean
  /** Build cache and dangling images younger than this are kept. */
  dockerKeepHours: number
  caches: boolean
  cacheCapGb: number
  zombies: boolean
}

export const DEFAULT_JANITOR_SETTINGS: JanitorSettings = {
  nightly: true,
  nightlyHour: 3,
  taskResources: true,
  taskIdleHours: 2,
  stoppedRemoveHours: 24,
  localModelIdleMinutes: 30,
  worktrees: true,
  worktreeIdleDays: 3,
  artifacts: true,
  artifactDays: 14,
  dockerPrune: true,
  dockerKeepHours: 72,
  caches: true,
  cacheCapGb: 10,
  zombies: true,
}

/** The choices the settings page offers (a stored value outside is clamped into the range, not rejected). */
export const JANITOR_OPTIONS = {
  taskIdleHours: [0, 1, 2, 4, 8, 24],
  stoppedRemoveHours: [1, 6, 24, 72],
  localModelIdleMinutes: [0, 5, 15, 30, 60, 180],
  worktreeIdleDays: [1, 3, 7, 14, 30],
  artifactDays: [3, 7, 14, 30, 90],
  dockerKeepHours: [24, 72, 168],
  cacheCapGb: [1, 5, 10, 20, 50],
} as const

const KEY = "janitor.settings"

function num(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback
}
function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

/** Pure: turn whatever was stored into valid settings. Floors keep a bad value from deleting things at once. */
export function normalizeJanitorSettings(raw: unknown): JanitorSettings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const d = DEFAULT_JANITOR_SETTINGS
  return {
    nightly: bool(s.nightly, d.nightly),
    nightlyHour: num(s.nightlyHour, d.nightlyHour, 0, 23),
    taskResources: bool(s.taskResources, d.taskResources),
    taskIdleHours: num(s.taskIdleHours, d.taskIdleHours, 0, 168),
    stoppedRemoveHours: num(s.stoppedRemoveHours, d.stoppedRemoveHours, 1, 24 * 30),
    localModelIdleMinutes: num(s.localModelIdleMinutes, d.localModelIdleMinutes, 0, 24 * 60),
    worktrees: bool(s.worktrees, d.worktrees),
    // At least one day: a worktree touched today is never swept.
    worktreeIdleDays: num(s.worktreeIdleDays, d.worktreeIdleDays, 1, 365),
    artifacts: bool(s.artifacts, d.artifacts),
    artifactDays: num(s.artifactDays, d.artifactDays, 1, 365),
    dockerPrune: bool(s.dockerPrune, d.dockerPrune),
    dockerKeepHours: num(s.dockerKeepHours, d.dockerKeepHours, 1, 24 * 90),
    caches: bool(s.caches, d.caches),
    cacheCapGb: num(s.cacheCapGb, d.cacheCapGb, 1, 500),
    zombies: bool(s.zombies, d.zombies),
  }
}

export function readJanitorSettings(sqlite?: KvSqlite): JanitorSettings {
  try {
    return normalizeJanitorSettings(getJson<unknown>(KEY, sqlite))
  } catch {
    return { ...DEFAULT_JANITOR_SETTINGS }
  }
}

export function writeJanitorSettings(patch: Partial<JanitorSettings>): JanitorSettings {
  const next = normalizeJanitorSettings({ ...readJanitorSettings(), ...patch })
  setJson(KEY, next)
  return next
}
