/**
 * Desktop auto-updater. Two sources offer signed releases: the connected Gora server (`updates.latest`,
 * `GET /updates/...`) and the GitHub Releases of the public repository (github-source.ts). The setting
 * `source` (auto, server, github) says which are asked; auto takes the highest version. This class checks, downloads into a staging directory,
 * verifies, installs through a detached helper on quit or on request, and confirms
 * or undoes the install on the next start. Everything environment-specific comes in
 * through `UpdaterDeps`, so the decision, download, staging and rollback logic is
 * unit-tested without Electron.
 */
import { chmod, mkdir, readdir, rm, statfs } from "node:fs/promises"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  compareReleases, compareVersions, decideUpdate, desktopProductFor, isUpdateChannel, isUpdateSource, parseManifest, UPDATES_PREFIX,
  type LatestAnswerWire, type OfferSource, type ReleaseManifest, type ReleaseNotes, type UpdateChannel, type UpdateProduct, type UpdateSource,
} from "../../shared/updates"
import { verifyManifestSignature } from "../lib/updates/signing"
import { MAX_ATTEMPTS_BEFORE_ROLLBACK } from "./boot-guard"
import { reasonBlocksBuild } from "./reasons"
import { downloadArtifact, DownloadError, type ResourceFetch } from "./download"
import { currentAppOf, helperPlatformOf, scheduleHelper } from "./helper-run"
import { rollbackPathFor, type HelperKind, type HelperPlatform } from "./helper-script"
import { runningSigningKind, verifyMacBundle, type Exec, type SigningKind } from "./mac-verify"
import { createGithubFetch, GithubFetchError, type GithubFetch } from "./github-fetch"
import { fetchGithubOffer, GithubSourceError, type GithubOffer } from "./github-source"
import { autoAsksGithub, chooseOffer } from "./source-select"
import {
  clearPending, helperCancelPath, loadPending, loadPersisted, quitMarkerPath, savePending, savePersisted, takeHelperRollbackReason, updatesDir,
  type InstallPending, type RollbackCopy, type StagedUpdate, type UpdaterPersisted,
} from "./state"

export type UpdaterPhase = "disabled" | "idle" | "checking" | "downloading" | "ready" | "installing"
/** The updater is off only where it cannot work at all; an install that cannot be replaced in place is `notifyOnly`. */
export type DisabledReason = "not-packaged" | "unsupported-platform"
export type CheckResult = "up-to-date" | "available" | "server-too-old" | "server-too-new" | "unreachable" | "bad-signature" | "invalid" | "blocked" | "no-releases"
  | "rate-limited" | "server-unknown" | "github-unreachable" | "not-server-mode"
/** Results that mean «could not find out» rather than «nothing to install»; a staged build stays through them. */
const ERROR_RESULTS: ReadonlySet<CheckResult> = new Set<CheckResult>(["unreachable", "bad-signature", "invalid", "github-unreachable", "rate-limited", "server-unknown", "not-server-mode"])

export interface UpdaterStatus {
  phase: UpdaterPhase
  disabledReason: DisabledReason | null
  /** The channel this app asks for; null follows the server's default channel. */
  channel: UpdateChannel | null
  /** The channel the server answered for on the last check. */
  serverChannel: UpdateChannel | null
  installOnQuit: boolean
  currentVersion: string
  currentBuild: number
  available: { version: string; build: number; notes: ReleaseNotes; size: number; source: OfferSource; releaseUrl: string | null } | null
  /** Which sources are asked: auto (the highest version of every available one), the Gora server, or GitHub. */
  source: UpdateSource
  /** This install cannot be replaced in place (a .deb, a portable exe, a Mac app outside an .app): the app only tells about the release. */
  notifyOnly: boolean
  /** Until when the GitHub API is not asked (rate limit); null when it is. */
  rateLimitedUntil: number | null
  progress: { received: number; total: number } | null
  lastCheckAt: number | null
  lastCheckResult: string | null
  lastError: string | null
  canRollback: boolean
  rollbackVersion: string | null
  /** The running build was just installed and has not yet proven itself. */
  unconfirmed: boolean
  lastRollbackReason: string | null
}

export interface UpdaterDeps {
  userData: string
  platform: string
  arch: string
  isPackaged: boolean
  serverMode: boolean
  appVersion: string
  currentBuild: number
  execPath: string
  /** Linux: `process.env.APPIMAGE`. */
  appImagePath?: string | undefined
  pid: number
  /** Pinned release public keys (src/shared/release-pubkey.ts). With none, every release is refused. */
  publicKeys: readonly string[]
  /** Pinned public keys of the GitHub release manifests (src/shared/release-pubkey.ts). With none, GitHub releases are refused. */
  githubKeys?: readonly string[]
  /** Tests and non-packaged runs: where «GitHub» is (base URLs and the fetch that talks to it). */
  github?: { webBase?: string; apiBase?: string; fetch?: GithubFetch }
  /** Windows: the app runs as the portable exe, which cannot update itself. */
  portable?: boolean
  /** Tests: how the running Mac app is signed (otherwise read with codesign). */
  runningSigning?: SigningKind | null
  query: (path: string, input: unknown) => Promise<unknown>
  fetchResource: ResourceFetch
  exec: Exec
  /** Starts the helper detached from this process. */
  spawnHelper: (command: string, args: string[]) => void
  quit: () => void
  log: (message: string) => void
  now?: () => number
  /** The window must finish loading within this long after an install's first start. Default 90 s. */
  healthTimeoutMs?: number
  /** After the window loaded, the build must run this long without its renderer dying to count as healthy. Default 20 s. */
  stableMs?: number
  /** Options of the helper's post-relaunch watch; `false` turns it off (tests). */
  helperWatch?: Partial<import("./helper-script").WatchPlan> | false
  /** The pre-swap self-test of the staged app (unix installs). On by default; `false` turns it off (tests with fake payloads). */
  selfTest?: false | { seconds?: number }
  /**
   * How long after an install or rollback asked the app to quit it may keep running before the updater concludes the
   * quit was cancelled and gives the install up (the helper's own wait is 120 s). Default 130 s.
   */
  quitTimeoutMs?: number
  intervalMs?: number
  firstCheckDelayMs?: number
  freeBytes?: (dir: string) => Promise<number>
  extractZip?: (zip: string, dest: string) => Promise<void>
}

const SIX_HOURS = 6 * 60 * 60_000
const STABLE_MS = 20_000
const HEALTH_TIMEOUT_MS = 90_000
const QUIT_TIMEOUT_MS = 130_000
/** An install that changed nothing and proved nothing about the build is tried again; the third time the build is blocked. */
const MAX_UNEXPLAINED_FAILURES = 3
/** A GitHub download that gets no byte for this long is given up (the connection stalled). */
const GITHUB_IDLE_TIMEOUT_MS = 60_000
/** The whole GitHub check (manifest, signature, API list) may never hold the server's answer for longer than this. */
const GITHUB_CHECK_DEADLINE_MS = 60_000

function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new GithubSourceError("unreachable", message)), ms) })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

/** Directory name of a staged release. */
function stageDirName(manifest: Pick<ReleaseManifest, "version" | "build">): string {
  return `${manifest.version}-${manifest.build}`
}

export class Updater {
  private persisted: UpdaterPersisted
  private phase: UpdaterPhase = "idle"
  private available: UpdaterStatus["available"] = null
  private progress: UpdaterStatus["progress"] = null
  private unconfirmed = false
  private busy: Promise<void> | null = null
  /** Source or channel changed while a check ran: run once more. */
  private rerun = false
  /** The server source failed in the last check (a healthy GitHub answer can hide that in the summary). */
  private serverFailedLastCheck = false
  private abort: AbortController | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private firstTimer: ReturnType<typeof setTimeout> | null = null
  private healthTimer: ReturnType<typeof setTimeout> | null = null
  private stableTimer: ReturnType<typeof setTimeout> | null = null
  private windowLoaded = false
  private serverChannel: UpdateChannel | null = null
  private installStarted = false
  /** What to put back when the quit that should have run the helper never happens. */
  private undo: { kind: "install" | "rollback"; staged?: StagedUpdate; previousRollback?: RollbackCopy | null; blockedBuild?: number; hadBlocked?: boolean; previousReason?: string | null } | null = null
  private quitTimer: ReturnType<typeof setTimeout> | null = null
  private signing: SigningKind | null | undefined
  private ghFetch: GithubFetch | null = null
  private rateLimitedUntil: number | null = null
  private readonly listeners = new Set<(status: UpdaterStatus) => void>()
  private readonly product: UpdateProduct | null
  private readonly helperPlatform: HelperPlatform | null
  /** The installed app: Gora.app, the AppImage or the exe. Null when the install is not updatable. */
  private readonly currentApp: string | null
  readonly disabledReason: DisabledReason | null

  constructor(private readonly deps: UpdaterDeps) {
    this.persisted = loadPersisted(deps.userData)
    this.product = desktopProductFor(deps.platform, deps.arch)
    this.helperPlatform = helperPlatformOf(deps.platform)
    this.currentApp = deps.portable ? null : currentAppOf(deps.platform, deps.execPath, deps.appImagePath)
    this.disabledReason = !deps.isPackaged ? "not-packaged" : !this.product || !this.helperPlatform ? "unsupported-platform" : null
    if (this.disabledReason) this.phase = "disabled"
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private log(message: string): void {
    this.deps.log(`[updater] ${message}`)
  }

  getStatus(): UpdaterStatus {
    const p = this.persisted
    return {
      phase: this.phase, disabledReason: this.disabledReason, channel: p.channel, serverChannel: this.serverChannel, installOnQuit: p.installOnQuit,
      currentVersion: this.deps.appVersion, currentBuild: this.deps.currentBuild,
      available: this.available, source: p.source, notifyOnly: !this.disabledReason && !this.currentApp, rateLimitedUntil: this.rateLimitedUntil, progress: this.progress, lastCheckAt: p.lastCheckAt, lastCheckResult: p.lastCheckResult, lastError: p.lastError,
      canRollback: this.rollbackAvailable(), rollbackVersion: this.rollbackAvailable() ? p.rollback!.version : null,
      unconfirmed: this.unconfirmed, lastRollbackReason: p.lastRollbackReason,
    }
  }

  onStatus(listener: (status: UpdaterStatus) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(): void {
    const status = this.getStatus()
    for (const listener of this.listeners) {
      try { listener(status) } catch { /* a broken listener must not stop the updater */ }
    }
  }

  private save(): void {
    try { savePersisted(this.deps.userData, this.persisted) } catch (error) { this.log(`could not save state: ${error instanceof Error ? error.message : String(error)}`) }
  }

  private rollbackAvailable(): boolean {
    const r = this.persisted.rollback
    return this.helperPlatform !== "windows" && !!r && existsSync(r.path)
  }

  /** Start-up: settle a pending install (health check), drop stale staging, schedule checks. */
  start(): void {
    if (this.disabledReason) { this.log(`disabled (${this.disabledReason})`); return }
    this.settlePending()
    this.dropStaleStaging()
    if (this.persisted.rollback && !existsSync(this.persisted.rollback.path)) { this.persisted.rollback = null; this.save() }
    const interval = this.deps.intervalMs ?? SIX_HOURS
    this.firstTimer = setTimeout(() => { void this.check({ manual: false }) }, this.deps.firstCheckDelayMs ?? 30_000)
    this.timer = setInterval(() => { void this.check({ manual: false }) }, interval)
    this.firstTimer.unref?.()
    this.timer.unref?.()
    this.emit()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.firstTimer) clearTimeout(this.firstTimer)
    if (this.healthTimer) clearTimeout(this.healthTimer)
    if (this.stableTimer) clearTimeout(this.stableTimer)
    if (this.quitTimer) clearTimeout(this.quitTimer)
    this.timer = this.firstTimer = this.healthTimer = this.stableTimer = this.quitTimer = null
    this.abort?.abort()
  }

  // ---- health of a just-installed build -------------------------------------------------
  //
  // A new build is healthy when its main window loaded and it then ran for `stableMs`
  // without its renderer dying. Whether the server is reachable is deliberately not part of
  // it: an offline laptop, a restarting server or a VPN that is down says nothing about the
  // build, and rolling back a good build for that would also block it forever.

  private settlePending(): void {
    const pending = loadPending(this.deps.userData)
    if (!pending) return
    const helperReason = takeHelperRollbackReason(this.deps.userData)
    if (pending.toBuild !== this.deps.currentBuild || pending.toVersion !== this.deps.appVersion) {
      // The swap never happened or the helper put the old app back. Only evidence about the build blocks it: a failed
      // self-test, a bundle the helper refused, a failed health check. «The app did not quit» and failed moves say
      // nothing about the build, so it stays offered (a build that keeps failing for no stated reason is blocked at the third try).
      this.log(`install of build ${pending.toBuild} did not take effect (running ${this.deps.currentBuild})${helperReason ? `: ${helperReason}` : ""}`)
      this.restoreRollbackRecord(pending.previousRollback ?? null)
      if (reasonBlocksBuild(helperReason)) {
        this.persisted.lastError = `${pending.toVersion} was rolled back: ${helperReason}`
        this.persisted.lastRollbackReason = `health: ${helperReason}`
        if (!this.persisted.blockedBuilds.includes(pending.toBuild)) this.persisted.blockedBuilds.push(pending.toBuild)
      } else {
        this.persisted.lastError = helperReason ? `install of ${pending.toVersion} did not happen: ${helperReason}` : `install of ${pending.toVersion} did not take effect`
        this.persisted.failedInstalls.push(pending.toBuild)
        if (this.persisted.failedInstalls.filter((b) => b === pending.toBuild).length >= MAX_UNEXPLAINED_FAILURES && !this.persisted.blockedBuilds.includes(pending.toBuild)) {
          this.persisted.blockedBuilds.push(pending.toBuild)
          this.persisted.lastRollbackReason = "install-failed"
        }
      }
      clearPending(this.deps.userData)
      this.save()
      return
    }
    // The boot guard (first code of the build) counted this start; without it (tests, a guard that failed) count here.
    this.unconfirmed = true
    this.log(`running ${pending.toVersion} build ${pending.toBuild} for the first time (start ${pending.attempts}), waiting for health`)
    if (pending.attempts >= MAX_ATTEMPTS_BEFORE_ROLLBACK) { this.failHealth(`start ${pending.attempts} without confirmation`); return }
    this.healthTimer = setTimeout(() => this.failHealth("the main window did not load"), this.deps.healthTimeoutMs ?? HEALTH_TIMEOUT_MS)
    this.healthTimer.unref?.()
    if (this.windowLoaded) this.armStableTimer()
  }

  /** The main window finished loading. */
  reportWindowLoaded(): void {
    this.windowLoaded = true
    if (this.unconfirmed) this.armStableTimer()
  }

  /** The window's renderer crashed or was killed: a build that does that right after install is not healthy. */
  reportRendererGone(reason: string): void {
    if (!this.unconfirmed || reason === "clean-exit") return
    this.failHealth(`the window's renderer died (${reason})`)
  }

  /** The server connection is up. Only schedules an update check; it is not a health signal. */
  reportServerConnected(): void {
    void this.maybeCheckOnConnect()
  }

  private armStableTimer(): void {
    if (this.stableTimer || !this.unconfirmed) return
    this.stableTimer = setTimeout(() => this.confirmHealthy(), this.deps.stableMs ?? STABLE_MS)
    this.stableTimer.unref?.()
  }

  private confirmHealthy(): void {
    if (!this.unconfirmed) return
    if (this.healthTimer) clearTimeout(this.healthTimer)
    if (this.stableTimer) clearTimeout(this.stableTimer)
    this.healthTimer = this.stableTimer = null
    this.unconfirmed = false
    clearPending(this.deps.userData)
    this.log(`build ${this.deps.currentBuild} confirmed healthy`)
    this.emit()
  }

  private failHealth(reason: string): void {
    const pending = loadPending(this.deps.userData)
    this.log(`health check failed: ${reason}`)
    this.unconfirmed = false
    if (this.healthTimer) clearTimeout(this.healthTimer)
    if (this.stableTimer) clearTimeout(this.stableTimer)
    this.healthTimer = this.stableTimer = null
    clearPending(this.deps.userData)
    if (pending && !this.persisted.blockedBuilds.includes(pending.toBuild)) this.persisted.blockedBuilds.push(pending.toBuild)
    this.persisted.lastRollbackReason = `health: ${reason}`
    this.save()
    if (this.rollbackAvailable()) { if (this.runHelper("rollback", { relaunch: true })) this.deps.quit() }
    else { this.persisted.lastError = `new build is unhealthy (${reason}) and there is no rollback copy`; this.save(); this.emit() }
  }

  private async maybeCheckOnConnect(): Promise<void> {
    if (this.disabledReason || this.busy) return
    const p = this.persisted
    const stale = p.lastCheckAt === null || this.now() - p.lastCheckAt > 60 * 60_000 || p.lastCheckResult === "unreachable" || this.serverFailedLastCheck
    if (stale && !this.unconfirmed) await this.check({ manual: false })
  }

  // ---- preferences -----------------------------------------------------------------------

  /** `null` follows the server's default channel. */
  setChannel(channel: UpdateChannel | null): void {
    if (channel !== null && !isUpdateChannel(channel)) return
    if (channel === this.persisted.channel) return
    this.persisted.channel = channel
    this.persisted.lastCheckResult = null
    this.available = null
    this.save()
    this.emit()
    void this.check({ manual: true, restart: true })
  }

  /** Which sources are asked. Checks again at once. */
  setSource(source: UpdateSource): void {
    if (!isUpdateSource(source) || source === this.persisted.source) return
    this.persisted.source = source
    this.persisted.lastCheckResult = null
    this.available = null
    this.save()
    this.emit()
    void this.check({ manual: true, restart: true })
  }

  setInstallOnQuit(value: boolean): void {
    this.persisted.installOnQuit = value === true
    this.save()
    this.emit()
  }

  // ---- check and download ----------------------------------------------------------------

  /** Ask the server for the latest release; downloads it in the background when newer. Single flight. */
  check(options: { manual: boolean; restart?: boolean }): Promise<UpdaterStatus> {
    if (this.disabledReason || this.phase === "installing") return Promise.resolve(this.getStatus())
    if (this.busy) {
      // The running check works with the source and channel it captured when it started. When those changed meanwhile
      // (`restart`), its answer is stale: stop its download and run once more with the new settings.
      if (options.restart) { this.rerun = true; this.abort?.abort() }
      return this.busy.then(() => this.getStatus())
    }
    this.busy = (async () => { do { this.rerun = false; await this.runCheck() } while (this.rerun && this.phase !== "installing") })().finally(() => { this.busy = null })
    return this.busy.then(() => this.getStatus())
  }

  private async runCheck(): Promise<void> {
    const override = this.persisted.channel
    const setting = this.persisted.source
    this.phase = "checking"
    this.persisted.lastError = null
    this.emit()
    let result: CheckResult = "up-to-date"
    let lastOutcomes: SourceOutcome[] = []
    try {
      const signing = await this.runningSigning()
      const serverMode = this.deps.serverMode
      const askGithub = setting === "github" || (setting === "auto" && autoAsksGithub(this.deps.platform, signing))
      // In server mode the server is always asked: its version gates the GitHub offer (minServerVersion), and its own offer
      // counts when the setting allows it. Both sources are asked at the same time and each one is isolated.
      const [server, github] = await Promise.all([
        serverMode ? this.askServer(override, setting !== "github") : Promise.resolve(null),
        askGithub ? this.askGithub(override) : Promise.resolve(null),
      ])
      const outcomes: SourceOutcome[] = []
      if (server && setting !== "github") outcomes.push(server.outcome)
      if (github) outcomes.push(this.decideGithub(github, server?.serverVersion ?? null))
      if (setting === "server" && !serverMode) outcomes.push({ source: "server", result: "not-server-mode", error: "this app is not connected to a Gora server" })
      lastOutcomes = outcomes
      for (const o of outcomes) if (o.error) this.log(`${o.source} source: ${o.result}: ${o.error}`)
      const chosen = chooseOffer(outcomes.flatMap((o) => (o.candidate ? [o.candidate] : [])), setting)
      this.rateLimitedUntil = this.persisted.github.backoffUntil > this.now() ? this.persisted.github.backoffUntil : null
      if (chosen) {
        result = "available"
        const m = chosen.manifest
        this.available = { version: m.version, build: m.build, notes: m.notes, size: m.size, source: chosen.source, releaseUrl: chosen.releaseUrl }
        this.log(`update available from ${chosen.source}: ${m.version} build ${m.build} (${m.size} bytes)`)
        if (this.currentApp) await this.stage(chosen)
      } else {
        this.available = null
        result = summarize(outcomes)
        this.persisted.lastError = outcomes.every((o) => ERROR_RESULTS.has(o.result)) && outcomes.length > 0 ? outcomes.map((o) => o.error).filter(Boolean).join("; ") || null : null
      }
    } catch (error) {
      if (error instanceof CheckFailure) { result = error.result; this.persisted.lastError = error.message } else { result = "invalid"; this.persisted.lastError = error instanceof Error ? error.message : String(error) }
      this.log(`check failed (${result}): ${this.persisted.lastError}`)
    }
    // A staged build is dropped only when every source that could have produced it answered and no longer offers it:
    // a failing GitHub (or server) says nothing about a build the other source staged.
    const stagedSource: OfferSource = this.persisted.staged?.source ?? "server"
    if (result !== "available" && !ERROR_RESULTS.has(result) && !lastOutcomes.some((o) => o.source === stagedSource && ERROR_RESULTS.has(o.result))) await this.discardStaged()
    this.serverFailedLastCheck = this.deps.serverMode && lastOutcomes.some((o) => o.source === "server" && ERROR_RESULTS.has(o.result))
    this.persisted.lastCheckAt = this.now()
    this.persisted.lastCheckResult = result
    if ((this.phase as UpdaterPhase) === "installing") { this.progress = null; this.save(); this.emit(); return }
    this.phase = this.persisted.staged && this.available && this.persisted.staged.build === this.available.build && this.persisted.staged.version === this.available.version ? "ready" : "idle"
    this.progress = null
    this.save()
    this.emit()
  }

  /** How the running Mac app is signed (read once); null elsewhere or when codesign cannot tell. */
  private async runningSigning(): Promise<SigningKind | null> {
    if (this.signing !== undefined) return this.signing
    if (this.deps.runningSigning !== undefined) return (this.signing = this.deps.runningSigning)
    this.signing = this.deps.platform === "darwin" && this.currentApp ? await runningSigningKind(this.deps.exec, this.currentApp) : null
    return this.signing
  }

  /** The Gora server source: `updates.latest`, verified with the server's pinned keys. */
  private async askServer(override: UpdateChannel | null, wantOffer: boolean): Promise<{ outcome: SourceOutcome; serverVersion: string | null }> {
    let serverVersion: string | null = null
    try {
      let answer: LatestAnswerWire
      try {
        // No channel: the server answers for its own default channel unless this app was told to follow another.
        answer = parseAnswer(await this.deps.query("updates.latest", {
          product: this.product, ...(override ? { channel: override } : {}), currentVersion: this.deps.appVersion, currentBuild: this.deps.currentBuild,
        }))
      } catch (error) {
        throw new CheckFailure("unreachable", error instanceof Error ? error.message : String(error))
      }
      serverVersion = answer.serverVersion
      this.persisted.lastServerVersion = answer.serverVersion
      this.serverChannel = answer.channel
      if (!wantOffer) return { outcome: { source: "server", result: "no-releases" }, serverVersion }
      const channel = override ?? answer.channel
      if (!answer.release) {
        if (answer.status === "unavailable") this.log("the server has no release store or release key")
        return { outcome: { source: "server", result: "no-releases" }, serverVersion }
      }
      if (this.deps.publicKeys.length === 0) throw new CheckFailure("invalid", "no release public key is pinned in this app")
      if (!verifyManifestSignature(Buffer.from(answer.release.manifestText, "utf8"), answer.release.signature, this.deps.publicKeys)) {
        throw new CheckFailure("bad-signature", "manifest signature does not verify against the pinned release key")
      }
      let manifest: ReleaseManifest
      try { manifest = parseManifest(answer.release.manifestText) } catch (error) { throw new CheckFailure("invalid", error instanceof Error ? error.message : "bad manifest") }
      if (!artifactPathMatches(answer.release.artifactPath, manifest)) throw new CheckFailure("invalid", "artifact path does not match the signed manifest")
      const decision = decideUpdate({ current: { version: this.deps.appVersion, build: this.deps.currentBuild }, product: this.product!, channel, serverVersion: answer.serverVersion, candidate: manifest })
      if (decision.kind === "none") {
        this.log(`no update from the server: ${decision.reason} (release ${manifest.version} build ${manifest.build}, running ${this.deps.appVersion} build ${this.deps.currentBuild}, server ${answer.serverVersion}, status ${answer.status})`)
        const r = decision.reason === "server-too-old" || decision.reason === "server-too-new" ? decision.reason : decision.reason === "same" || decision.reason === "older" ? "up-to-date" : "invalid"
        return { outcome: { source: "server", result: r }, serverVersion }
      }
      if (this.persisted.blockedBuilds.includes(manifest.build)) {
        this.log(`build ${manifest.build} is blocked (failed before or rolled back)`)
        return { outcome: { source: "server", result: "blocked" }, serverVersion }
      }
      return { outcome: { source: "server", result: "available", candidate: { source: "server", manifest, artifactPath: answer.release.artifactPath, fetch: this.deps.fetchResource, releaseUrl: null } }, serverVersion }
    } catch (error) {
      return { outcome: failureOutcome("server", error), serverVersion }
    }
  }

  /** The GitHub source: the signed manifest of the newest release, found without or with the API (beta). */
  private async askGithub(override: UpdateChannel | null): Promise<{ offer: GithubOffer | null } | { error: unknown }> {
    try {
      const offer = await withDeadline(fetchGithubOffer({
        product: this.product!, channel: override ?? "stable", keys: this.deps.githubKeys ?? [], fetch: this.githubFetch(), cache: this.persisted.github,
        now: () => this.now(), log: (m) => this.log(m), ...(this.deps.github?.webBase ? { webBase: this.deps.github.webBase } : {}), ...(this.deps.github?.apiBase ? { apiBase: this.deps.github.apiBase } : {}),
}), GITHUB_CHECK_DEADLINE_MS, "the GitHub check took too long")
      return { offer }
    } catch (error) {
      return { error }
    }
  }

  private decideGithub(answer: { offer: GithubOffer | null } | { error: unknown }, serverVersion: string | null): SourceOutcome {
    if ("error" in answer) return failureOutcome("github", answer.error)
    const offer = answer.offer
    if (!offer) return { source: "github", result: "no-releases" }
    const manifest = offer.manifest
    // Builds of the two worlds are not comparable (an internal build counts unix seconds, a GitHub build is its own run):
    // GitHub offers only a strictly higher version. A build 0 would break the install bookkeeping, so it is refused.
    if (manifest.build < 1) return { source: "github", result: "invalid", error: "the release manifest has no build number" }
    let range: string | null
    if (!this.deps.serverMode) range = null // standalone: the update brings its own bundled server
    else range = serverVersion ?? this.persisted.lastServerVersion
    if (this.deps.serverMode && range === null) return { source: "github", result: "server-unknown", error: "the version of the connected server is not known yet" }
    const decision = decideUpdate({ current: { version: this.deps.appVersion, build: this.deps.currentBuild }, product: this.product!, channel: manifest.channel, serverVersion: range, candidate: manifest, strictVersion: true })
    if (decision.kind === "none") {
      this.log(`no update from GitHub: ${decision.reason} (release ${manifest.version}, running ${this.deps.appVersion}, server ${range ?? "n/a"})`)
      const r = decision.reason === "server-too-old" || decision.reason === "server-too-new" ? decision.reason : decision.reason === "same" || decision.reason === "older" ? "up-to-date" : "invalid"
      return { source: "github", result: r }
    }
    if (this.persisted.blockedBuilds.includes(manifest.build)) return { source: "github", result: "blocked" }
    return { source: "github", result: "available", candidate: { source: "github", manifest, artifactPath: offer.artifactUrl, fetch: this.githubFetch(), releaseUrl: offer.releaseUrl } }
  }

  private githubFetch(): GithubFetch {
    return this.deps.github?.fetch ?? (this.ghFetch ??= createGithubFetch())
  }

  /** A staged build the server no longer offers (withdrawn, blocked, out of range) must not install on quit. */
  private async discardStaged(): Promise<void> {
    const staged = this.persisted.staged
    if (!staged) return
    this.log(`discarding staged build ${staged.build}: no longer offered`)
    this.persisted.staged = null
    await rm(staged.dir, { recursive: true, force: true }).catch(() => {})
  }

  private dropStaleStaging(): void {
    const staged = this.persisted.staged
    if (!staged) return
    const current = { version: this.deps.appVersion, build: this.deps.currentBuild }
    const newer = staged.source === "github" ? compareVersions(staged.version, current.version) > 0 : compareReleases(staged, current) > 0
    if (!newer || !existsSync(staged.payload)) {
      void rm(staged.dir, { recursive: true, force: true }).catch(() => {})
      this.persisted.staged = null
      this.save()
      return
    }
    this.available = { version: staged.version, build: staged.build, notes: staged.notes, size: 0, source: staged.source ?? "server", releaseUrl: staged.releaseUrl ?? null }
    this.phase = "ready"
  }

  private async freeBytes(dir: string): Promise<number> {
    if (this.deps.freeBytes) return this.deps.freeBytes(dir)
    const s = await statfs(dir)
    return Number(s.bavail) * Number(s.bsize)
  }

  private async stage(candidate: Candidate): Promise<void> {
    const { manifest } = candidate
    if (this.installStarted) return // an install is under way: its payload lives in the staging directory, which this would clean
    const staged = this.persisted.staged
    if (staged && staged.build === manifest.build && staged.version === manifest.version && existsSync(staged.payload)) { this.phase = "ready"; return }
    const ext = this.helperPlatform === "mac" ? ".zip" : this.helperPlatform === "linux" ? ".AppImage" : ".exe"
    if (!manifest.artifact.toLowerCase().endsWith(ext.toLowerCase())) throw new CheckFailure("invalid", `artifact ${manifest.artifact} is not a ${ext} file`)
    const root = join(updatesDir(this.deps.userData), "staging")
    await mkdir(root, { recursive: true })
    // One staged build at a time: a half-finished or older one is dropped first.
    for (const name of await readdir(root).catch(() => [] as string[])) if (name !== stageDirName(manifest)) await rm(join(root, name), { recursive: true, force: true })
    const dir = join(root, stageDirName(manifest))
    const free = await this.freeBytes(root)
    // Zip plus extracted app (macOS), or one file; leave headroom for the rollback copy.
    const needed = manifest.size * (this.helperPlatform === "mac" ? 3 : 2)
    if (free < needed) throw new CheckFailure("invalid", `not enough disk space for the update (${Math.ceil(needed / 1e6)} MB needed, ${Math.floor(free / 1e6)} MB free)`)
    this.phase = "downloading"
    this.abort = new AbortController()
    this.progress = { received: 0, total: manifest.size }
    this.emit()
    const file = join(dir, manifest.artifact)
    let lastEmit = 0
    try {
      await downloadArtifact({
        fetchResource: candidate.fetch, path: candidate.artifactPath, dest: file, size: manifest.size, sha256: manifest.sha256, signal: this.abort.signal,
        ...(candidate.source === "github" ? { idleTimeoutMs: GITHUB_IDLE_TIMEOUT_MS } : {}),
        onProgress: (received, total) => {
          this.progress = { received, total }
          const t = this.now()
          if (t - lastEmit > 500 || received === total) { lastEmit = t; this.emit() }
        },
      })
    } catch (error) {
      const unreachable: CheckResult = candidate.source === "github" ? "github-unreachable" : "unreachable"
      if (error instanceof DownloadError) throw new CheckFailure(error.code === "http" ? unreachable : "invalid", error.message)
      if (error instanceof GithubFetchError && error.code === "redirect") throw new CheckFailure("invalid", error.message)
      throw new CheckFailure(unreachable, error instanceof Error ? error.message : String(error))
    } finally {
      this.abort = null
    }

    let payload = file
    if (this.helperPlatform === "mac") {
      const extracted = join(dir, "extracted")
      await rm(extracted, { recursive: true, force: true })
      await mkdir(extracted, { recursive: true })
      await (this.deps.extractZip ?? ((zip, dest) => this.deps.exec("/usr/bin/ditto", ["-x", "-k", zip, dest]).then(() => undefined)))(file, extracted)
      const app = (await readdir(extracted)).find((n) => n.endsWith(".app"))
      if (!app) throw new CheckFailure("invalid", "the archive holds no .app")
      payload = join(extracted, app)
      const verdict = await verifyMacBundle(this.deps.exec, this.currentApp!, payload)
      if (!verdict.ok) {
        await rm(dir, { recursive: true, force: true })
        // A build this install can never take (another signing level, from either source) is not downloaded again and again.
        // Only a verdict on the bundle blocks the build, not a codesign that failed to run.
        if (verdict.definitive && !this.persisted.blockedBuilds.includes(manifest.build)) this.persisted.blockedBuilds.push(manifest.build)
        throw new CheckFailure("invalid", `new bundle refused: ${verdict.reason}`)
      }
      await rm(file, { force: true })
    } else if (this.helperPlatform === "linux") {
      await chmod(file, 0o755)
    }
    this.persisted.staged = { version: manifest.version, build: manifest.build, notes: manifest.notes, dir, payload, sha256: manifest.sha256, verifiedAt: this.now(), source: candidate.source, releaseUrl: candidate.releaseUrl }
    this.log(`staged ${manifest.version} build ${manifest.build} at ${payload}`)
  }

  // ---- install and rollback --------------------------------------------------------------

  /** Put back the rollback record an install replaced; a record whose copy is gone is dropped. */
  private restoreRollbackRecord(previous: RollbackCopy | null): void {
    this.persisted.rollback = previous && existsSync(previous.path) ? previous : null
  }

  /** Install the staged build. `relaunch` true: restart now («Перезапустить»); false: swap after the app has quit. */
  install(options: { restartNow: boolean }): boolean {
    const staged = this.persisted.staged
    if (this.disabledReason || !staged || this.installStarted || !this.currentApp || !this.helperPlatform || this.phase === "downloading") return false
    if (!existsSync(staged.payload)) { this.log("staged payload is gone"); this.persisted.staged = null; this.save(); this.emit(); return false }
    const previousRollback = this.persisted.rollback
    const pending: InstallPending = { fromVersion: this.deps.appVersion, fromBuild: this.deps.currentBuild, toVersion: staged.version, toBuild: staged.build, installedAt: this.now(), attempts: 0, previousRollback }
    try { savePending(this.deps.userData, pending) } catch (error) { this.log(`cannot write pending file: ${String(error)}`); return false }
    this.persisted.rollback = this.helperPlatform === "windows" ? null : { path: rollbackPathFor(this.currentApp), version: this.deps.appVersion, build: this.deps.currentBuild }
    this.persisted.staged = null
    this.save()
    const started = this.runHelper("install", { relaunch: options.restartNow, stagingDir: staged.dir, payload: staged.payload, selfTest: { version: staged.version, build: staged.build } })
    if (!started) {
      clearPending(this.deps.userData)
      this.persisted.staged = staged
      this.restoreRollbackRecord(previousRollback)
      this.save()
      return false
    }
    this.undo = { kind: "install", staged, previousRollback }
    this.armQuitWatch()
    if (options.restartNow) this.deps.quit()
    return true
  }

  /**
   * The quit that should have let the helper swap did not happen (the before-quit handler cancelled it, a document
   * could not be saved, nothing quit within `quitTimeoutMs`). Nothing was installed and the build is not at fault:
   * stop the helper, put the pending install, the staged build and the rollback record back, and let the updater
   * work again. Safe to call at any time; it does nothing unless an install or rollback is waiting for the quit.
   */
  reportQuitCancelled(): void {
    const undo = this.undo
    if (!undo || !this.installStarted) return
    this.undo = null
    this.installStarted = false
    if (this.quitTimer) clearTimeout(this.quitTimer)
    this.quitTimer = null
    this.log(`the quit did not happen, giving up the ${undo.kind}`)
    try { writeFileSync(helperCancelPath(this.deps.userData), String(this.now()), { mode: 0o600 }) } catch { /* the helper also gives up after its own wait */ }
    if (undo.kind === "install") {
      clearPending(this.deps.userData)
      takeHelperRollbackReason(this.deps.userData)
      if (undo.staged && existsSync(undo.staged.payload)) this.persisted.staged = undo.staged
      this.restoreRollbackRecord(undo.previousRollback ?? null)
    } else {
      // The rollback was blocking the running build before it happened; take that back.
      if (undo.blockedBuild !== undefined && !undo.hadBlocked) this.persisted.blockedBuilds = this.persisted.blockedBuilds.filter((b) => b !== undo.blockedBuild)
      this.persisted.lastRollbackReason = undo.previousReason ?? null
    }
    this.phase = this.persisted.staged ? "ready" : "idle"
    const st = this.persisted.staged
    this.available = st ? { version: st.version, build: st.build, notes: st.notes, size: this.available?.size ?? 0, source: st.source ?? "server", releaseUrl: st.releaseUrl ?? null } : this.available
    this.save()
    this.emit()
  }

  private armQuitWatch(): void {
    if (this.quitTimer) clearTimeout(this.quitTimer)
    this.quitTimer = setTimeout(() => { this.quitTimer = null; this.reportQuitCancelled() }, this.deps.quitTimeoutMs ?? QUIT_TIMEOUT_MS)
    this.quitTimer.unref?.()
  }

  /** Called on the app's will-quit: swap in a staged update the owner did not restart for. */
  onWillQuit(): void {
    this.markCleanQuit()
    if (this.disabledReason || this.installStarted || !this.persisted.installOnQuit || !this.persisted.staged) return
    this.log("installing the staged update on quit")
    this.install({ restartNow: false })
  }

  /**
   * A normal quit before the install was confirmed: tell the helper not to treat the exit as a crash and give
   * back this start (a user who opens and closes the app quickly must not use up the attempts).
   */
  private markCleanQuit(): void {
    if (!this.unconfirmed) return
    try {
      writeFileSync(quitMarkerPath(this.deps.userData), String(this.now()), { mode: 0o600 })
      const pending = loadPending(this.deps.userData)
      if (pending && pending.toBuild === this.deps.currentBuild && pending.attempts > 0) savePending(this.deps.userData, { ...pending, attempts: pending.attempts - 1 })
    } catch { /* best effort */ }
  }

  /** Swap back to the previous version kept by the last install; that build is never offered again. */
  rollback(): boolean {
    if (this.disabledReason || this.installStarted || !this.rollbackAvailable()) return false
    const current = this.deps.currentBuild
    const hadBlocked = this.persisted.blockedBuilds.includes(current)
    const previousReason = this.persisted.lastRollbackReason
    if (!hadBlocked) this.persisted.blockedBuilds.push(current)
    this.persisted.lastRollbackReason = "manual"
    this.save()
    const started = this.runHelper("rollback", { relaunch: true })
    if (started) {
      this.undo = { kind: "rollback", blockedBuild: current, hadBlocked, previousReason }
      this.armQuitWatch()
      this.deps.quit()
    } else {
      if (!hadBlocked) this.persisted.blockedBuilds = this.persisted.blockedBuilds.filter((b) => b !== current)
      this.persisted.lastRollbackReason = previousReason
      this.save()
    }
    return started
  }

  private runHelper(kind: HelperKind, options: { relaunch: boolean; stagingDir?: string; payload?: string; selfTest?: { version: string; build: number } }): boolean {
    if (!this.helperPlatform || !this.currentApp) return false
    try {
      scheduleHelper({
        userData: this.deps.userData, platform: this.helperPlatform, kind, pid: this.deps.pid, current: this.currentApp, relaunch: options.relaunch,
        rollback: this.persisted.rollback?.path, payload: options.payload, stagingDir: options.stagingDir, spawn: this.deps.spawnHelper, watch: this.deps.helperWatch,
        adhoc: this.signing === "adhoc",
        selfTest: options.selfTest && this.deps.selfTest !== false ? { ...options.selfTest, ...(this.deps.selfTest?.seconds ? { seconds: this.deps.selfTest.seconds } : {}) } : false,
      })
      this.installStarted = true
      this.phase = "installing"
      this.log(`${kind} helper scheduled (relaunch=${options.relaunch})`)
      this.emit()
      return true
    } catch (error) {
      this.log(`could not prepare the ${kind} helper: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }
}

/** An offer of one source that passed its signature, parse and decision checks. */
interface Candidate {
  source: OfferSource
  manifest: ReleaseManifest
  /** A server path (`/updates/...`) for the server source, an absolute https URL for GitHub. */
  artifactPath: string
  fetch: ResourceFetch
  releaseUrl: string | null
}

interface SourceOutcome {
  source: OfferSource
  result: CheckResult
  error?: string
  candidate?: Candidate
}

function failureOutcome(source: OfferSource, error: unknown): SourceOutcome {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof CheckFailure) return { source, result: error.result, error: message }
  if (error instanceof GithubSourceError) return { source, result: error.code === "unreachable" ? "github-unreachable" : error.code, error: message }
  if (error instanceof GithubFetchError) return { source, result: "invalid", error: message }
  return { source, result: source === "github" ? "github-unreachable" : "unreachable", error: message }
}

/** What to tell the user when no source has an update. Errors show only when every source failed. */
const RESULT_PRIORITY: readonly CheckResult[] = ["blocked", "server-too-old", "server-too-new", "up-to-date", "no-releases"]
function summarize(outcomes: readonly SourceOutcome[]): CheckResult {
  if (outcomes.length === 0) return "no-releases"
  const healthy = outcomes.filter((o) => !ERROR_RESULTS.has(o.result))
  if (healthy.length === 0) return outcomes[0]!.result
  for (const r of RESULT_PRIORITY) if (healthy.some((o) => o.result === r)) return r
  return healthy[0]!.result
}

class CheckFailure extends Error {
  constructor(readonly result: CheckResult, message: string) {
    super(message)
  }
}

const ANSWER_STATUSES = new Set(["available", "up-to-date", "blocked", "none", "unavailable"])

/**
 * The server's `updates.latest` reply (src/main/lib/updates/service.ts `LatestAnswer`): `status`, `channel`, `serverVersion`
 * and, when it names a release, `release.{manifestText, signature, artifactPath}` (other fields are ignored).
 */
export function parseAnswer(value: unknown): LatestAnswerWire {
  const v = value as { status?: unknown; channel?: unknown; serverVersion?: unknown; release?: unknown } | null
  if (!v || typeof v !== "object" || typeof v.status !== "string" || !ANSWER_STATUSES.has(v.status) || !isUpdateChannel(v.channel) || typeof v.serverVersion !== "string") throw new Error("unexpected answer from the server")
  const r = v.release as { manifestText?: unknown; signature?: unknown; artifactPath?: unknown } | null | undefined
  let release: LatestAnswerWire["release"] = null
  if (r !== null && r !== undefined) {
    if (typeof r !== "object" || typeof r.manifestText !== "string" || typeof r.signature !== "string" || typeof r.artifactPath !== "string") throw new Error("unexpected release shape")
    release = { manifestText: r.manifestText, signature: r.signature, artifactPath: r.artifactPath }
  }
  return { status: v.status as LatestAnswerWire["status"], channel: v.channel, serverVersion: v.serverVersion, release }
}

/**
 * The download path must be the signed manifest's artifact inside one release directory of its own product and channel:
 * `/updates/<product>/<channel>/<version>-<build>/<artifact>` (the release directory of the contract), all from the
 * signed manifest.
 */
export function artifactPathMatches(path: string, manifest: Pick<ReleaseManifest, "product" | "channel" | "version" | "build" | "artifact">): boolean {
  const prefix = `${UPDATES_PREFIX}/${manifest.product}/${manifest.channel}/`
  if (!path.startsWith(prefix)) return false
  const rest = path.slice(prefix.length).split("/")
  if (rest.length !== 2) return false
  const [dir, file] = rest as [string, string]
  return file === manifest.artifact && dir === `${manifest.version}-${manifest.build}` && !dir.includes("..")
}
