/** Persistent updater state: `<userData>/updates/state.json` and `install-pending.json`. Small JSON, atomic writes. */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isUpdateChannel, isUpdateSource, type OfferSource, type ReleaseNotes, type UpdateChannel, type UpdateSource } from "../../shared/updates"
import { emptyGithubCache, type GithubCache } from "./github-source"

export interface StagedUpdate {
  version: string
  build: number
  notes: ReleaseNotes
  /** Staging directory holding the verified payload (deleted after install). */
  dir: string
  /** What the helper installs: the extracted .app (mac), the AppImage (linux) or the installer (win). */
  payload: string
  sha256: string
  verifiedAt: number
  /** Where the build came from; state files of older versions have none (they were all from the server). */
  source?: OfferSource
  /** The release page of a GitHub build (built from the signed version). */
  releaseUrl?: string | null
}

export interface RollbackCopy {
  path: string
  version: string
  build: number
}

export interface UpdaterPersisted {
  /** The channel this app asks for; null follows the server's default channel (the owner sets it in the server settings). */
  channel: UpdateChannel | null
  installOnQuit: boolean
  lastCheckAt: number | null
  lastCheckResult: string | null
  lastError: string | null
  staged: StagedUpdate | null
  rollback: RollbackCopy | null
  /** Builds that failed their health check or were rolled back by the owner: never offered again. */
  blockedBuilds: number[]
  lastRollbackReason: string | null
  /** Which sources are asked: `auto` asks every available one and takes the highest version. */
  source: UpdateSource
  /** The GitHub source's ETag, rate-limit backoff and picked tags. */
  github: GithubCache
  /** The last server version the connected server reported; lets the GitHub source check the range while the server is unreachable. */
  lastServerVersion: string | null
  /** Installs of a build that did not take effect and proved nothing about it (no reason, a transient step); at 3 the build is blocked. */
  failedInstalls: number[]
}

/** Written before the helper runs; read by the next start to confirm or undo the install. */
export interface InstallPending {
  fromVersion: string
  fromBuild: number
  toVersion: string
  toBuild: number
  installedAt: number
  /**
   * Starts of the new build that did not confirm health. Advanced by the boot guard (the first code the new
   * build runs), refunded by a clean quit; the detached helper reads it to tell «never started» from «started».
   */
  attempts: number
  /**
   * The rollback record this install replaced. The helper only discards the older rollback copy after its checks
   * pass, so when the install did not take effect that older record is still the truth and is restored.
   */
  previousRollback?: RollbackCopy | null
}

export function defaultPersisted(): UpdaterPersisted {
  return { channel: null, installOnQuit: true, lastCheckAt: null, lastCheckResult: null, lastError: null, staged: null, rollback: null, blockedBuilds: [], lastRollbackReason: null, failedInstalls: [], source: "auto", github: emptyGithubCache(), lastServerVersion: null }
}

export function updatesDir(userData: string): string {
  return join(userData, "updates")
}

function writeAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  renameSync(tmp, path)
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

export function loadPersisted(userData: string): UpdaterPersisted {
  const raw = readJson(join(updatesDir(userData), "state.json"))
  const base = defaultPersisted()
  if (!raw || typeof raw !== "object") return base
  const r = raw as Partial<UpdaterPersisted>
  return {
    channel: isUpdateChannel(r.channel) ? r.channel : null,
    installOnQuit: typeof r.installOnQuit === "boolean" ? r.installOnQuit : base.installOnQuit,
    lastCheckAt: typeof r.lastCheckAt === "number" ? r.lastCheckAt : null,
    lastCheckResult: typeof r.lastCheckResult === "string" ? r.lastCheckResult : null,
    lastError: typeof r.lastError === "string" ? r.lastError : null,
    staged: r.staged && typeof r.staged === "object" && typeof r.staged.payload === "string" && typeof r.staged.build === "number" ? (r.staged as StagedUpdate) : null,
    rollback: r.rollback && typeof r.rollback === "object" && typeof r.rollback.path === "string" ? (r.rollback as RollbackCopy) : null,
    blockedBuilds: Array.isArray(r.blockedBuilds) ? r.blockedBuilds.filter((n): n is number => typeof n === "number") : [],
    lastRollbackReason: typeof r.lastRollbackReason === "string" ? r.lastRollbackReason : null,
    failedInstalls: Array.isArray(r.failedInstalls) ? r.failedInstalls.filter((n): n is number => typeof n === "number") : [],
    source: isUpdateSource(r.source) ? r.source : "auto",
    github: loadGithubCache(r.github),
    lastServerVersion: typeof r.lastServerVersion === "string" ? r.lastServerVersion : null,
  }
}

function loadGithubCache(value: unknown): GithubCache {
  const base = emptyGithubCache()
  if (!value || typeof value !== "object") return base
  const v = value as Partial<GithubCache>
  return {
    listEtag: typeof v.listEtag === "string" ? v.listEtag : null,
    listTags: Array.isArray(v.listTags) ? v.listTags.filter((t): t is string => typeof t === "string").slice(0, 3) : [],
    backoffUntil: typeof v.backoffUntil === "number" ? v.backoffUntil : 0,
  }
}

export function savePersisted(userData: string, state: UpdaterPersisted): void {
  writeAtomic(join(updatesDir(userData), "state.json"), state)
}

export function loadPending(userData: string): InstallPending | null {
  const raw = readJson(pendingPath(userData)) as Partial<InstallPending> | null
  if (!raw || typeof raw.toBuild !== "number" || typeof raw.fromBuild !== "number" || typeof raw.toVersion !== "string" || typeof raw.fromVersion !== "string") return null
  const prev = raw.previousRollback as Partial<RollbackCopy> | null | undefined
  const previousRollback = prev && typeof prev === "object" && typeof prev.path === "string" && typeof prev.version === "string" && typeof prev.build === "number" ? { path: prev.path, version: prev.version, build: prev.build } : null
  return { fromVersion: raw.fromVersion, fromBuild: raw.fromBuild, toVersion: raw.toVersion, toBuild: raw.toBuild, installedAt: typeof raw.installedAt === "number" ? raw.installedAt : 0, attempts: typeof raw.attempts === "number" ? raw.attempts : 0, previousRollback }
}

export function savePending(userData: string, pending: InstallPending): void {
  writeAtomic(pendingPath(userData), pending)
}

export function clearPending(userData: string): void {
  rmSync(pendingPath(userData), { force: true })
}

/** Why the detached helper swapped back (it cannot edit state.json; the next start reads and removes this). */
export function helperRollbackReasonPath(userData: string): string {
  return join(updatesDir(userData), "helper-rollback-reason")
}

export function takeHelperRollbackReason(userData: string): string | null {
  const path = helperRollbackReasonPath(userData)
  try {
    const text = readFileSync(path, "utf8").trim()
    rmSync(path, { force: true })
    return text || null
  } catch {
    return null
  }
}

/** The app writes this when a scheduled quit did not happen; the waiting helper then exits without swapping. */
export function helperCancelPath(userData: string): string {
  return join(updatesDir(userData), "helper-cancel")
}

export function pendingPath(userData: string): string {
  return join(updatesDir(userData), "install-pending.json")
}

/** Written by the app on a normal quit while a new install is unconfirmed: the helper then leaves the decision to the next start. */
export function quitMarkerPath(userData: string): string {
  return join(updatesDir(userData), "clean-quit")
}
