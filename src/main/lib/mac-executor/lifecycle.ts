import type { BrowserWindow } from "electron"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { existsSync, lstatSync, readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { tm, currentIntlLocale } from "../i18n"
import { isUserFacingError, userFacingError } from "../user-facing-error"
import { getRuntime } from "../../runtime"
import type { SecretStore } from "../../runtime/secret-store"
import type { ExecutorLocalState, ExecutorOwnerDecision, ExecutorServiceView, ExecutorStandingView } from "../../../shared/executor-protocol/local-api"
import { executorScopeLabel, executorStandingScopeShort } from "../../../shared/executor-protocol/local-api"
import { EXECUTOR_PREVIEW_PROTOCOL, iosModeFields, isBroadScope, isStandingGrant, TASK_GRANT_DURATION_MS, scopeSchema, STANDING_DURATION_OPTIONS, STANDING_SCOPES, standingDurationMs, type Scope, type StandingDuration } from "../../../shared/executor-protocol"
import { setLocalExecutorControls, type LocalExecutorControls } from "./local-controls"
import { LocalExecutorAuditLog } from "./audit"
import { ExecutorApprovalBroker } from "./approval-broker"
import { createExecutorClock } from "./clock"
import { MacExecutorConnection } from "./connection"
import { LocalDelegationVerifier } from "./delegation"
import { GrantStore, type GrantTombstone } from "./grant-store"
import { loadExecutorSecret, saveExecutorSecret } from "./identity"
import { protectedFilesPresent, readExecutorPlainState, writeExecutorPlainState, PROTECTED_FILES, type ExecutorPlainSummary } from "./plain-state"
import { startupStep } from "../perf/startup-steps"
import { createNativeExecutorIndicator, type ExecutorIndicator } from "./indicator"
import { registerExecutorIpc } from "./ipc"
import { ExecutorLocalAuthority } from "./local-authority"
import { PairingStore } from "./pairing-store"
import { DefaultVaultGate, isVaultQuiescent, type VaultGate } from "./vault-gate"
import { BrowserCapability, createElectronExecutorBrowserPane } from "./capabilities/browser"
import { FilesCapability } from "./capabilities/files"
import { runFilesSelfTest, type SelfTestReport } from "./files-selftest"
import { InstallCapability, type InstallCapabilityOptions } from "./capabilities/install"
import { createNativeInstallAdapters } from "./capabilities/native-install"
import { createNativeMacUiAdapter } from "./capabilities/native-ui"
import { MacPermissions, type MacPermission } from "./capabilities/permissions"
import { PreviewCapability } from "./capabilities/preview"
import { IosCapability } from "./capabilities/ios"
import { getIosSimulator, setIosAccessibilityProbe } from "../ios-simulator"
import { registerIosSimulatorIpc } from "../ios-simulator/ipc"
import { createDesktopPreviewDriver } from "../preview-tools"
import { TerminalCapability, type TerminalCapabilityOptions } from "./capabilities/terminal"
import { ServiceLedger } from "./service-ledger"
import { visibleText, type ServiceStopReason } from "./capabilities/managed-services"
import { UiCapability } from "./capabilities/ui"
import { OwnerInstallHandoffs } from "./owner-install-handoffs"
import { OwnerControlPauses } from "./owner-control-pauses"
import { probeScreenLocked, type ScreenLockMonitor } from "./screen-lock"

export interface ExecutorConnectionConfiguration { baseUrl: string; deviceToken: string; ownerId: string; profileId: string; label: string }
export interface InitializeMacExecutorOptions {
  dataDirectory: string; userDataDirectory: string; homeDirectory: string
  vaultPolicy: { cacheDirectory: string; privateVolumeMountPoint: string }
  getConnection(): Promise<ExecutorConnectionConfiguration | null>
  getWindow(): BrowserWindow | null
  secrets?: SecretStore
  vaultGate?: VaultGate & { lockFromOwner?(): Promise<void> }
  installAdapters?: Partial<InstallCapabilityOptions>
  /** Default true; production always installs sender-checked IPC and native Stop. */
  registerNativeSurfaces?: boolean
  /** Whether the screen is locked, asked WITHOUT touching the Keychain (a locked screen makes a Keychain read hang the main process). true: locked; undefined: unknown. Default: ioreg on macOS when native surfaces are on. */
  screenLocked?(): Promise<boolean | undefined>
  /** Lock/unlock events. Default: Electron's powerMonitor when native surfaces are on. */
  powerMonitor?: ScreenLockMonitor
  /** Tests: the platform the launch-time Keychain gate assumes (default process.platform). The gate only applies on darwin. */
  platform?: NodeJS.Platform
  /** Tests: how often a waiting restore looks at the idle state (default 20 s). */
  idlePollMs?: number
  /** Tests: a fake process layer for the terminal and its services. */
  /** Tests: a fake process table for the launch look at the ledger (the default reads `ps`). */
  ledgerOptions?: Partial<Omit<import("./service-ledger").ServiceLedgerOptions, "filePath">>
  terminalOptions?: Partial<Pick<TerminalCapabilityOptions, "spawn" | "kill" | "listProcesses" | "sleep" | "serviceSettleMs" | "ledger" | "realpath" | "access" | "path">>
}
const standingSchema = z.object({
  scopes: z.array(scopeSchema).min(1).max(STANDING_SCOPES.length).refine(scopes => new Set(scopes).size === scopes.length && scopes.every(scope => STANDING_SCOPES.includes(scope))),
  duration: z.enum(STANDING_DURATION_OPTIONS), startedAt: z.number().int().nonnegative(), deadlineAt: z.number().int().nonnegative().nullable(),
  /** The pairing the owner confirmed standing mode for. Another server, profile
   * or a re-pairing never inherits it: the pairing dialog promises that pairing
   * alone grants nothing. */
  serverId: z.string().min(1).max(256), profileId: z.string().min(1).max(256), fingerprint: z.string().min(1).max(512),
}).strict()
type StoredStanding = z.infer<typeof standingSchema>
// `standing` is parsed on its own: an unreadable or unbound record only drops
// standing mode and never switches the whole executor off.
const settingsSchema = z.object({ enabled: z.boolean(), standing: z.unknown().optional() }).passthrough()
/** Written while the launch-time read of the protected files is in progress (see #previousRestoreHung). */
const RESTORE_MARKER = "restore-attempt.json"
const RESTORE_MARKER_TTL_MS = 15 * 60_000
/** The owner counts as «at the Mac» when the system saw input within this many seconds. */
const ACTIVE_WITHIN_SECONDS = 30
const IDLE_POLL_MS = 20_000
type DeferReason = "idle" | "locked" | "unknown" | "marker"
type RestoreTrigger = "launch" | "unlock" | "active" | "poll" | "focus"
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60000))
function formatDeadline(deadlineAt: number | null): string {
  if (deadlineAt === null) return tm("srvVault.lifecycle.untilOff")
  return tm("srvVault.lifecycle.until", { when: new Date(deadlineAt).toLocaleString(currentIntlLocale(), { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }) })
}
const tombstoneSchema = z.object({ grantId: z.string(), requestId: z.string(), approvalId: z.string(), serverId: z.string(), deviceId: z.string(), profileId: z.string(), taskId: z.string(), runId: z.string(), chatId: z.string(), endedAt: z.number(), endReason: z.enum(["EXPIRED", "REVOKED", "COMPLETED", "DISCONNECTED", "RESTART", "CLOCK_INCONSISTENT"]) }).strict()

export class DesktopMacExecutor implements LocalExecutorControls {
  readonly grants: GrantStore
  readonly pairings: PairingStore
  readonly #options: InitializeMacExecutorOptions
  readonly #secrets: SecretStore
  readonly #audit: LocalExecutorAuditLog
  readonly #authority: ExecutorLocalAuthority
  readonly #listeners = new Set<(state: ExecutorLocalState) => void>()
  readonly #handoffs = new OwnerInstallHandoffs(() => this.#changed())
  #vault: VaultGate & { lockFromOwner?(): Promise<void> }
  #broker?: ExecutorApprovalBroker
  #connection?: MacExecutorConnection
  #permissions?: MacPermissions
  #install?: InstallCapability
  #ui?: UiCapability
  #terminal?: TerminalCapability
  /** Service stops in flight: quitting waits for them. */
  readonly #serviceStops = new Set<Promise<unknown>>()
  /** Service process groups still running, kept in a file so a crash or force-quit cannot leave them invisible: the next launch stops the ones it can prove are the same processes. */
  #serviceLedger?: ServiceLedger
  /** Services Gora stopped at this launch because a crash left them running: said to the owner in the Mac panel until they press OK. */
  /** Processes of an earlier launch were found still running: the owner sees one calm line until they press OK. */
  #launchNotice = false
  #permissionTimer?: ReturnType<typeof setTimeout>
  readonly #ownerPauses = new OwnerControlPauses()
  #ownerPauseCounter = 0
  #indicator?: ExecutorIndicator
  #disposeIpc?: () => void
  #disposePower?: () => void
  #timer?: ReturnType<typeof setInterval>
  #enabled = false
  #standing?: StoredStanding
  #vaultPaused = false
  /** Bumped by every switch-off and «Стоп»; a confirmation dialog opened before it is void. */
  #stops = 0
  #serverFeatures: readonly string[] = []
  #serverCapabilities: readonly string[] = []
  #closed = false
  #error?: string
  #state: ExecutorLocalState = { enabled: false, connection: "stopped", grants: [], requests: [], handoffs: [] }
  #queue: Promise<unknown> = Promise.resolve()
  /** False while launch skipped the protected files (plain-state.ts); the first owner action that needs them reads them. */
  #secretsLoaded = false
  #secretsLoading?: Promise<void>
  /** The plain state file said access was on at the last launch: the window offers «restore» and nothing is read before the owner asks. */
  #plainEnabled = false
  /** The plain state file describes the pairing (false: unknown until the protected files are read). */
  #plainKnown = false
  #plainAllowed = false
  #plainKey = ""
  #plainChain: Promise<void> = Promise.resolve()
  /** The launch-time restore of access (resolved when there was none). */
  #autoRestore: Promise<void> = Promise.resolve()
  /** True from the moment launch decided to restore until that restore has finished. */
  #autoRestoring = false
  /** A restore is waiting for the screen to unlock (launched while it was locked, or after a restore that hung). Consumed once. */
  #awaitUnlock = false
  /** powerMonitor reported «lock-screen» and not «unlock-screen» since: the answer when the probe cannot tell. */
  #screenLockSeen = false
  #unlockEpoch = 0
  #monitor?: ScreenLockMonitor
  #pollTimer?: ReturnType<typeof setInterval>
  #disposeFocus?: () => void
  /** A hung-marker younger than its TTL was found at launch (it stays until a read completes). */
  #priorMarker = false
  #checking = false
  #lastDeferLog = ""
  #disposeLockWatch?: () => void
  constructor(options: InitializeMacExecutorOptions) {
    this.#options = options; this.#secrets = options.secrets ?? getRuntime().secrets
    this.#vault = options.vaultGate ?? new DefaultVaultGate()
    const directory = join(options.dataDirectory, "mac-executor"), tombstonesPath = join(directory, "tombstones.json")
    this.pairings = new PairingStore({ filePath: join(directory, "pairing.bin"), secrets: this.#secrets })
    this.#audit = new LocalExecutorAuditLog({ filePath: join(directory, "audit.jsonl") })
    this.grants = new GrantStore({ audit: event => this.#audit.record(event), onCleanup: report => {
      const grant = this.grants.peek(report.grantId)?.grant
      if (!grant) return
      return this.#audit.record({ event: report.outcome === "ABORTED" ? "cmd.cancelled" : "cmd.uncancellable", serverId: grant.serverId, profileId: grant.profileId, deviceId: grant.deviceId, grantId: grant.grantId, taskId: grant.taskId, runId: grant.runId, chatId: grant.chatId, outcome: report.outcome === "ABORTED" ? "cancelled" : "unknown", ...(report.outcome === "UNCANCELLABLE" ? { reasonCode: "UNCANCELLABLE" as import("../../../shared/executor-protocol").RejectionCode } : {}) })
    }, cleanup: {
      load: () => { const path = join(directory, "unresolved-cleanup.json"); if (!existsSync(path)) return []; return z.array(z.object({ grantId: z.string().max(256), workId: z.string().max(512), pending: z.boolean() }).strict()).max(10000).parse(JSON.parse(readFileSync(path, "utf8"))) },
      save: records => { mkdirSync(directory, { recursive: true, mode: 0o700 }); const path = join(directory, "unresolved-cleanup.json"); writeFileSync(`${path}.tmp`, JSON.stringify(records), { mode: 0o600 }); renameSync(`${path}.tmp`, path) },
    }, onEnded: g => { this.#connection?.notifyGrantEnded(g.grant.grantId); this.#changed() }, tombstones: {
      load: () => { if (!existsSync(tombstonesPath)) return []; return z.array(tombstoneSchema).max(10000).parse(JSON.parse(readFileSync(tombstonesPath, "utf8"))) },
      save: async (records: readonly GrantTombstone[]) => { await mkdir(directory, { recursive: true, mode: 0o700 }); const temporary = `${tombstonesPath}.tmp`; await writeFile(temporary, JSON.stringify(records.slice(-10000)), { mode: 0o600 }); await rename(temporary, tombstonesPath) },
    } })
    this.#authority = new ExecutorLocalAuthority(this.grants, id => this.#connection?.notifyGrantEnded(id))
  }
  getState(): ExecutorLocalState { return structuredClone(this.#state) }
  onState(listener: (state: ExecutorLocalState) => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener) }
  setVaultGate(vault: VaultGate & { lockFromOwner?(): Promise<void> }): void {
    this.#vault = vault
    // After a Gora restart the vault service starts "unknown": lock it again
    // once, so restored standing access can use the terminal and apps.
    if (this.#standingBroad() && !this.#vaultPaused) void this.#relock()
  }
  /** Read by the private vault: while the owner paused standing access for the
   * vault, live standing grants do not block opening it (admission refuses
   * their broad commands instead); running work must still have stopped. */
  hasBroadGrant(): boolean { return !this.broadControlQuiescent() }
  /** Standing mode with terminal/app control keeps the vault closed even
   * between grants, until the owner pauses it for the vault. */
  broadControlQuiescent(): boolean {
    // A service that outlived its task still runs with the terminal's rights: it blocks the private vault like any broad command,
    // until the owner stops it (the panel) or the vault pause stops it.
    if (this.#terminal?.hasRunningServices() || (this.#serviceLedger?.leftovers().length ?? 0) > 0) return false
    return !(this.#standingBroad() && !this.#vaultPaused) && this.grants.broadControlQuiescent({ ignoreStanding: this.#vaultPaused })
  }
  async initialize(): Promise<void> {
    const directory = join(this.#options.dataDirectory, "mac-executor")
    await mkdir(join(directory, "staging"), { recursive: true, mode: 0o700 })
    this.#serviceLedger = new ServiceLedger({ filePath: join(directory, "services.json"), ...this.#options.ledgerOptions })
    // In the background, never on the launch path: every `ps` inside is bounded. Nothing is signalled: what a previous run left is only shown.
    void this.#serviceLedger.loadLeftovers().then(found => {
      for (const row of found) void this.#audit.record({ event: "service.leftover", serverId: "unknown", deviceId: "unknown", profileId: "unknown", outcome: "unknown", pathSummary: row.program }).catch(() => {})
      if (found.length) this.#launchNotice = true
      this.#changed()
    }).catch(() => {})
    // Launch itself never decrypts anything (the macOS Keychain prompt would freeze the whole app, see
    // plain-state.ts). It starts with the display taken from state.json and, when access was on and paired,
    // restores it right after, off the startup path (#restoreAtLaunch). With no state file and an old
    // settings.bin it starts off, until the owner touches the feature.
    const present = await startupStep("mac-executor.files", () => protectedFilesPresent(directory))
    let restoreAtLaunch = false, skippedForHang = false
    if (!present) await startupStep("mac-executor.secrets", () => this.#loadSecrets()) // nothing saved: nothing to decrypt
    else {
      const plain = await startupStep("mac-executor.state", () => readExecutorPlainState(directory))
      if (plain) {
        this.#plainKnown = true
        this.#plainEnabled = plain.enabled
        this.#state.pairedServer = plain.paired ?? undefined
        this.#plainKey = this.#summaryKey()
        // Access that was on and paired comes back by itself, for any term (not only «Навсегда»): the owner never opens
        // the access screen after a restart or an update. It is read after the window is up, see #restoreAtLaunch.
        const wantsRestore = plain.enabled && plain.paired !== null
        skippedForHang = wantsRestore && await this.#previousRestoreHung(directory)
        restoreAtLaunch = wantsRestore && !skippedForHang
      }
    }
    if (this.#options.registerNativeSurfaces !== false) {
      this.#indicator = await startupStep("mac-executor.indicator", () => createNativeExecutorIndicator({ stop: id => this.stop(id), stopStanding: () => { void this.setStanding(null).catch(() => {}) }, pauseForVault: () => { void this.pauseForVault().catch(() => {}) }, resumeAfterVault: () => { void this.resumeAfterVault().catch(error => { this.#error = error instanceof Error ? error.message : tm("srvVault.lifecycle.restoreFailed"); this.#changed() }) }, open: place => { void this.#openWindow(place) } }))
      const disposeExecutorIpc = await startupStep("mac-executor.ipc", () => registerExecutorIpc(this, this.#options.getWindow))
      // The Preview panel's iPhone mode talks to the Simulator through its own owner-only door (no grant: the owner is the one acting).
      const disposeIosIpc = await startupStep("mac-executor.ios-ipc", async () => {
        const { app, ipcMain, systemPreferences } = await import("electron")
        setIosAccessibilityProbe(() => systemPreferences.isTrustedAccessibilityClient(false))
        const ios = getIosSimulator(this.#options.userDataDirectory)
        return registerIosSimulatorIpc({ ipcMain, app, getWindow: this.#options.getWindow, devRendererUrl: process.env.ELECTRON_RENDERER_URL, service: ios.service, frames: ios.frames, setup: ios.setup })
      })
      this.#disposeIpc = () => { disposeIosIpc(); disposeExecutorIpc() }
      const { powerMonitor } = await import("electron")
      const sleep = () => { this.grants.suspendForSleep(); this.#connection?.stop(); this.#changed() }, wake = () => { this.grants.wake(); void this.#connection?.start() }
      powerMonitor.on("suspend", sleep); powerMonitor.on("resume", wake)
      this.#disposePower = () => { powerMonitor.removeListener("suspend", sleep); powerMonitor.removeListener("resume", wake) }
    }
    this.#timer = setInterval(() => { this.#expireStanding(); this.#changed() }, 1000); this.#timer.unref?.()
    this.#changed()
    // Access returns without the owner's click. Not awaited, so launch is as fast as before; the protected files
    // are read with the window already up (this service starts after the first paint).
    await this.#watchScreenLock(directory)
    // A restore skipped because the last one hung is tried again at the next unlock, without waiting for the owner's click.
    if (skippedForHang) { this.#priorMarker = true; this.#defer(directory, "marker") }
    else if (restoreAtLaunch) void this.#attemptRestore(directory, "launch")
  }
  async #watchScreenLock(directory: string): Promise<void> {
    let monitor: ScreenLockMonitor | undefined
    try { monitor = this.#options.powerMonitor ?? (this.#options.registerNativeSurfaces === false ? undefined : (await import("electron")).powerMonitor) } catch { monitor = undefined }
    if (!monitor || typeof monitor.on !== "function") return
    this.#monitor = monitor
    const lock = () => { this.#screenLockSeen = true }
    const unlock = () => { this.#screenLockSeen = false; this.#unlockEpoch++; this.#onTrigger(directory, "unlock") }
    const active = () => this.#onTrigger(directory, "active")
    monitor.on("lock-screen", lock); monitor.on("unlock-screen", unlock)
    // macOS only (Electron: «user-did-become-active»); a monitor that does not know the event never emits it.
    try { monitor.on("user-did-become-active", active) } catch { /* Not available here. */ }
    this.#disposeLockWatch = () => { try { monitor!.removeListener("lock-screen", lock); monitor!.removeListener("unlock-screen", unlock); monitor!.removeListener("user-did-become-active", active) } catch { /* Shutting down. */ } }
  }
  /** The strict launch gate: macOS with a monitor that can tell the idle state. Anything else keeps the plain lock probe. */
  #strictGate(): boolean { return (this.#options.platform ?? process.platform) === "darwin" && typeof this.#monitor?.getSystemIdleState === "function" }
  /** Is the owner demonstrably at the Mac right now? «ok» only when the system saw input within 30 s AND the screen is not locked.
   * The idle state is read last, so nothing but synchronous code stands between this answer and the caller. */
  async #presence(trigger: RestoreTrigger): Promise<"ok" | "idle" | "locked" | "unknown"> {
    if (!this.#strictGate()) return trigger === "unlock" || !(await this.#screenIsLocked()) ? "ok" : "locked"
    const probe = this.#options.screenLocked ?? (this.#options.registerNativeSurfaces === false ? undefined : probeScreenLocked)
    const epoch = this.#unlockEpoch
    let answer: boolean | undefined
    try { answer = await probe?.() } catch { answer = undefined }
    if (answer === true && this.#unlockEpoch !== epoch) answer = false // unlocked while the probe ran: the answer is old
    let idle: string
    try { idle = this.#monitor!.getSystemIdleState!(ACTIVE_WITHIN_SECONDS) } catch { idle = "unknown" }
    if (idle === "locked" || answer === true || this.#screenLockSeen) return "locked"
    if (idle === "idle") return "idle"
    if (idle !== "active" || answer === undefined) return "unknown"
    return "ok"
  }
  #log(line: string): void { try { console.log(`[mac-executor] ${line}`) } catch { /* Logging never matters. */ } }
  /** Nothing is read now; the plain state stays and the triggers below try again (first one wins, once). */
  #defer(directory: string, reason: DeferReason): void {
    this.#awaitUnlock = true
    this.#secretsLoaded = false; this.#plainEnabled = true
    if (reason !== "marker") this.#error = tm("srvVault.lifecycle.screenLocked")
    this.#changed()
    if (this.#lastDeferLog !== reason) { this.#lastDeferLog = reason; this.#log(`launch restore: deferred (${reason})`) }
    if (this.#closed) return
    if (this.#strictGate() && !this.#pollTimer) { this.#pollTimer = setInterval(() => this.#onTrigger(directory, "poll"), this.#options.idlePollMs ?? IDLE_POLL_MS); this.#pollTimer.unref?.() }
    if (!this.#disposeFocus) {
      try {
        const window = this.#options.getWindow()
        if (window && typeof window.on === "function") {
          const focus = () => this.#onTrigger(directory, "focus")
          window.on("focus", focus)
          this.#disposeFocus = () => { try { window.removeListener("focus", focus) } catch { /* Window is gone. */ } }
        }
      } catch { /* No window yet: the other triggers still work. */ }
    }
  }
  #disarm(): void {
    if (this.#pollTimer) { clearInterval(this.#pollTimer); this.#pollTimer = undefined }
    this.#disposeFocus?.(); this.#disposeFocus = undefined
  }
  #onTrigger(directory: string, trigger: RestoreTrigger): void {
    if (this.#closed) { this.#disarm(); return }
    if (this.#secretsLoaded) { this.#awaitUnlock = false; this.#disarm(); return }
    if (!this.#awaitUnlock) return
    void this.#attemptRestore(directory, trigger)
  }
  /** Locked screen: a Keychain read would never come back and would freeze the whole main process, so nothing is read; the window shows
   * «Восстановить доступ» with a calm reason and access returns by itself at the unlock. */
  async #screenIsLocked(): Promise<boolean> {
    const probe = this.#options.screenLocked ?? (this.#options.registerNativeSurfaces === false ? undefined : probeScreenLocked)
    const epoch = this.#unlockEpoch
    let answer: boolean | undefined
    try { answer = await probe?.() } catch { answer = undefined }
    // The screen was unlocked while the probe ran: its answer is already old.
    if (answer === true && this.#unlockEpoch !== epoch) return false
    return answer === undefined ? this.#screenLockSeen : answer
  }
  /** One automatic read at most, started only when both presence checks pass right before it; otherwise deferred again. */
  #attemptRestore(directory: string, trigger: RestoreTrigger): Promise<void> {
    if (this.#secretsLoaded || this.#closed || this.#autoRestoring || this.#checking) return Promise.resolve()
    this.#checking = true; this.#autoRestoring = true
    this.#autoRestore = this.#doAttempt(directory, trigger).finally(() => { this.#autoRestoring = false; this.#checking = false })
    return this.#autoRestore
  }
  async #doAttempt(directory: string, trigger: RestoreTrigger): Promise<void> {
    const stale = () => this.#secretsLoaded || this.#closed
    const first = await this.#presence(trigger)
    if (stale()) return
    if (first !== "ok") { this.#defer(directory, first); return }
    const markerPath = join(directory, RESTORE_MARKER)
    try { await writeFile(markerPath, JSON.stringify({ startedAt: Date.now() }), { mode: 0o600 }) } catch { /* the marker only protects the next launch */ }
    // The screen can lock or the owner can walk away while the marker is written: look again right before the read.
    if (this.#strictGate()) {
      const again = await this.#presence(trigger)
      if (stale()) return
      if (again !== "ok") { if (!this.#priorMarker) await rm(markerPath, { force: true }).catch(() => {}); this.#defer(directory, again); return }
    }
    this.#awaitUnlock = false; this.#disarm()
    if (this.#error === tm("srvVault.lifecycle.screenLocked")) this.#error = undefined
    const started = Date.now()
    this.#log("launch restore: started")
    try { await this.#readAndRestore() } finally { await rm(markerPath, { force: true }).catch(() => {}); this.#priorMarker = false; this.#log(`launch restore: done in ${Date.now() - started} ms`) }
  }
  /** Resolves when the launch-time restore of access has finished (tests). */
  whenAutoRestored(): Promise<void> { return this.#autoRestore }
  /** The first read of the protected files may raise the macOS Keychain prompt, and safeStorage is synchronous on the main
   * thread: until the owner answers, the app stands still. A marker file is written before that read and removed after it.
   * A marker left behind by a launch that began minutes ago means that read never came back (a prompt nobody answered, a
   * crash): do not read again at this launch, show «Восстановить доступ» and let the owner's click do it. */
  async #previousRestoreHung(directory: string): Promise<boolean> {
    try {
      const marker = JSON.parse(await readFile(join(directory, RESTORE_MARKER), "utf8")) as { startedAt?: unknown }
      return typeof marker.startedAt === "number" && Date.now() - marker.startedAt < RESTORE_MARKER_TTL_MS && Date.now() >= marker.startedAt
    } catch { return false }
  }
  async #readAndRestore(): Promise<void> {
    try {
      await this.restoreAccess()
      // A read that failed (the Keychain said no, the file is unreadable) is not «access is off»: the window keeps the
      // «Восстановить доступ» line with the reason, and the owner's click reads the files again.
      if (this.#error && !this.#enabled) { this.#secretsLoaded = false; this.#plainEnabled = true; this.#changed() }
    } catch { this.#secretsLoaded = false; this.#plainEnabled = true; this.#error = tm("srvVault.lifecycle.restoreFailed"); this.#changed() }
  }
  /** Reads settings.bin and pairing.bin (this is where the Keychain is asked) once; every serialized action starts here. */
  #loadSecrets(): Promise<void> {
    if (this.#secretsLoaded) return Promise.resolve()
    return this.#secretsLoading ??= this.#readSecrets().finally(() => { this.#secretsLoading = undefined })
  }
  async #readSecrets(): Promise<void> {
    const directory = join(this.#options.dataDirectory, "mac-executor")
    // A retry after a failed read (the owner's «Восстановить доступ») starts clean: the old reason is replaced by the new result.
    if (this.#error === tm("srvVault.lifecycle.settingsUnavailable") || this.#error === tm("srvVault.lifecycle.pairingUnreadable")) this.#error = undefined
    // An unconfigured, disabled executor has nothing to decrypt. Only ENOENT
    // means absent; unreadable entries and dangling links keep the saved-state path.
    const hasSavedFile = (name: string): boolean => {
      try { lstatSync(join(directory, name)); return true }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error }
    }
    try {
      const raw = hasSavedFile("settings.bin") ? await loadExecutorSecret<unknown>(join(directory, "settings.bin"), this.#secrets) : null
      const state = raw === null ? null : settingsSchema.safeParse(raw)
      this.#enabled = state?.success === true && state.data.enabled === true
      // Standing mode survives a Gora restart until its own deadline; grants
      // themselves never do and are issued again on the next request.
      const saved = state?.success ? state.data.standing : undefined, parsed = saved === undefined ? undefined : standingSchema.safeParse(saved)
      const standing = parsed?.success ? parsed.data : undefined
      if (this.#enabled && standing && (standing.deadlineAt === null || standing.deadlineAt > Date.now())) this.#standing = standing
      else if (saved !== undefined) await this.#saveSettings()
    } catch { this.#error = tm("srvVault.lifecycle.settingsUnavailable") }
    try { const paired = hasSavedFile("pairing.bin") || hasSavedFile("identity.bin") ? await this.pairings.getPairing() : null; if (paired) this.#state.pairedServer = { serverId: paired.serverId, profileId: paired.profileId, label: paired.label, fingerprint: paired.fingerprint } } catch { this.#error = tm("srvVault.lifecycle.pairingUnreadable"); this.#enabled = false; this.#standing = undefined }
    // Standing mode confirmed for another pairing never carries over.
    if (this.#standing && !this.#boundToPairing(this.#standing)) { this.#standing = undefined; try { await this.#saveSettings() } catch { /* Memory is already safe. */ } }
    this.#secretsLoaded = true
    this.#plainKnown = true
    // Only a clean read may be summarised: an unreadable file must be read (and reported) again later.
    this.#plainAllowed = !this.#error
    // A profile with nothing saved leaves no state file until something is saved.
    const saved = await protectedFilesPresent(directory).catch(() => true)
    if (saved) this.#schedulePlainState(true); else this.#plainKey = this.#summaryKey()
  }
  /** The non-secret summary for the next launch (plain-state.ts); a failure here never matters. */
  #summaryKey(): string { return JSON.stringify([this.#enabled, !!this.#standing, this.#standing?.duration === "forever", this.#state.pairedServer ?? null]) }
  #schedulePlainState(force = false): void {
    if (!this.#secretsLoaded || !this.#plainAllowed || this.#closed) return
    const key = this.#summaryKey()
    if (!force && key === this.#plainKey) return
    this.#plainKey = key
    this.#writePlainState()
  }
  #writePlainState(): void {
    const paired = this.#state.pairedServer
    const summary: ExecutorPlainSummary = { version: 1, enabled: this.#enabled, standing: !!this.#standing, ...(this.#standing?.duration === "forever" ? { forever: true } : {}), paired: paired ? { serverId: paired.serverId, profileId: paired.profileId, label: paired.label, fingerprint: paired.fingerprint } : null }
    this.#plainChain = this.#plainChain.then(async () => {
      try { await writeExecutorPlainState(join(this.#options.dataDirectory, "mac-executor"), summary) } catch { /* the next launch starts off and the owner's action reads the files */ }
    })
  }
  /** Resolves when state.json reflects the latest summary (tests, shutdown). */
  whenPlainStateWritten(): Promise<void> { return this.#plainChain }
  /** From the menu bar: the window comes up (made anew if it was closed), on the access settings when asked. */
  async #openWindow(place: "window" | "settings"): Promise<void> {
    const { app } = await import("electron")
    if (!this.#options.getWindow()) app.emit("activate")
    const window = this.#options.getWindow()
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show(); app.focus({ steal: true })
    if (place === "settings") window.webContents.send("executor:open-settings")
  }
  stop(grantId?: string): void { this.#stopServices("owner-stop", grantId ? service => service.grantId === grantId : undefined); this.#authority.stop(grantId); this.#changed() }
  /** The terminal capability once connected (tests and the services panel read services from it). */
  get terminalCapability(): TerminalCapability | undefined { return this.#terminal }
  /** The owner's «Стоп» on one running service. */
  async stopService(serviceId: string): Promise<{ ok: boolean; pids?: number[] }> {
    const leftover = /^left-(\d+)$/.exec(serviceId)
    if (leftover) {
      // A leftover of an earlier launch is display-only: the button looks at the process list again and signals nothing.
      const pending = this.#serviceLedger?.recheckLeftover(Number(leftover[1]))
      if (!pending) return { ok: false }
      this.#track(pending)
      const result = await pending
      this.#changed()
      return result
    }
    const pending = this.#terminal?.stopService(serviceId, "owner-stop")
    if (!pending) return { ok: false }
    this.#track(pending)
    const result = await pending
    this.#changed()
    return { ok: result.ok }
  }
  /** The owner's «Убрать из списка» on a display-only row, or OK on the launch line. Kills nothing. */
  async dismissService(serviceId: string): Promise<{ ok: boolean }> {
    if (serviceId === "launch-notice") { this.#launchNotice = false; this.#changed(); return { ok: true } }
    const leftover = /^left-(\d+)$/.exec(serviceId)
    let ok: boolean
    if (leftover) {
      ok = !!(await this.#serviceLedger?.dismissLeftover(Number(leftover[1])))
      if (ok) void this.#audit.record({ event: "service.leftover.dismissed", serverId: "unknown", deviceId: "unknown", profileId: "unknown", outcome: "success", pathSummary: "leftover" }).catch(() => {})
    } else ok = !!(await this.#terminal?.dismissService(serviceId))
    this.#changed()
    return { ok }
  }
  #track(promise: Promise<unknown>): void { this.#serviceStops.add(promise); void promise.finally(() => this.#serviceStops.delete(promise)).catch(() => {}) }
  /** Stops managed services now and remembers the stop so quitting can wait for it. The first reason given sticks. */
  #stopServices(reason: ServiceStopReason, filter?: Parameters<TerminalCapability["stopServices"]>[1]): void {
    const pending = this.#terminal?.stopServices(reason, filter)
    if (pending) this.#track(pending.then(() => this.#changed(), () => {}))
  }
  /** Standing access is on for this paired server, not paused for the vault, not past its deadline. */
  #standingCarriesServices(): boolean {
    const standing = this.#standing
    return this.#enabled && !this.#closed && !!standing && !this.#vaultPaused && this.#boundToPairing(standing) && (standing.deadlineAt === null || standing.deadlineAt > Date.now())
  }
  decide(input: ExecutorOwnerDecision): Promise<{ ok: boolean; code?: string }> { return this.#broker?.decide(input) ?? Promise.resolve({ ok: false, code: "INVALID_APPROVAL" }) }
  async setEnabled(enabled: boolean): Promise<void> {
    // Switching off needs no secret: with the files unread it removes settings.bin (absent means off)
    // instead of reading the Keychain just to write «off» into it.
    if (!enabled && !this.#secretsLoaded) return this.#switchOffUnread()
    return this.#serialize(async () => {
      this.#enabled = enabled
      // Switching access off also ends standing mode.
      if (!enabled) { this.#standing = undefined; this.#vaultPaused = false }
      await this.#saveSettings()
      if (!enabled) this.#disconnect(); else if (!this.#connection) await this.#connect()
      this.#changed()
    })
  }
  async #switchOffUnread(): Promise<void> {
    const directory = join(this.#options.dataDirectory, "mac-executor")
    return this.#queued(async () => {
      if (this.#secretsLoaded) { this.#enabled = false; this.#standing = undefined; this.#vaultPaused = false; await this.#saveSettings(); this.#disconnect(); this.#changed(); return }
      await rm(join(directory, PROTECTED_FILES.settings), { force: true })
      this.#enabled = false; this.#standing = undefined; this.#vaultPaused = false; this.#plainEnabled = false
      this.#disconnect()
      // The pairing is only known from the plain file; without it the files are left to be read on the next action.
      if (this.#plainKnown) { this.#plainAllowed = true; this.#plainKey = this.#summaryKey(); this.#writePlainState() }
      this.#changed()
    })
  }
  /** «Нажмите, чтобы восстановить доступ к Маку»: the owner's action that reads the protected files
   * (the Keychain may ask now, with the window up) and reconnects when access was on. */
  restoreAccess(): Promise<void> { return this.#serialize(async () => { this.#changed() }) }
  /** «Постоянный доступ»: confirmed ONCE in a native dialog, then stored in
   * settings.bin until its deadline. Broad scopes lock the private vault now.
   * null switches it off and ends every standing grant immediately. */
  #selfTest: Promise<SelfTestReport> | undefined
  /** One run at a time; the scratch folder lives in the app's own data directory and is removed afterwards. */
  filesSelfTest(): Promise<SelfTestReport> {
    if (!this.#selfTest) {
      this.#selfTest = (async () => {
        const { shell } = await import("electron")
        return runFilesSelfTest({ dataDirectory: this.#options.dataDirectory, trashItem: path => shell.trashItem(path) })
      })().finally(() => { this.#selfTest = undefined })
    }
    return this.#selfTest
  }
  async setStanding(input: { scopes: Scope[]; duration: StandingDuration } | null): Promise<void> {
    // Switching off takes effect at once, even while a dialog or another
    // change waits in the queue; only the save is queued.
    if (!input) { this.#endStandingNow(); return this.#serialize(async () => { await this.#saveSettings(); this.#changed() }) }
    const stops = this.#stops
    return this.#serialize(async () => {
      if (!this.#enabled) throw userFacingError(tm("srvVault.lifecycle.enableFirst"))
      const pairing = this.#state.pairedServer
      if (!pairing) throw userFacingError(tm("srvVault.lifecycle.pairFirst"))
      const parsed = standingSchema.shape.scopes.safeParse(input.scopes), duration = z.enum(STANDING_DURATION_OPTIONS).parse(input.duration)
      if (!parsed.success) throw userFacingError(tm("srvVault.lifecycle.pickScope"))
      const scopes = parsed.data, lengthMs = standingDurationMs(duration)
      const { dialog } = await import("electron"), window = this.#options.getWindow()
      const options = { type: "warning" as const, buttons: [tm("common.cancel"), tm("srvVault.lifecycle.standing.enable")], defaultId: 0, cancelId: 0, title: tm("srvVault.lifecycle.standing.title"),
        message: tm("srvVault.lifecycle.standing.message", { deadline: duration === "forever" ? tm("srvVault.lifecycle.forever") : formatDeadline(lengthMs === null ? null : Date.now() + lengthMs), scopes: scopes.map(scope => `• ${executorStandingScopeShort(scope, tm)}`).join("\n") }),
        detail: tm("srvVault.lifecycle.standing.detail") + (duration === "forever" ? tm("srvVault.lifecycle.standing.detailForever") : "") + (scopes.some(isBroadScope) ? tm("srvVault.lifecycle.standing.detailVault") : "") }
      const answer = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
      if (answer.response !== 1 || this.#closed) return
      // «Стоп» or a switch-off arrived while the dialog was open: it wins.
      if (stops !== this.#stops) throw userFacingError(tm("srvVault.lifecycle.stoppedDuringConfirm"))
      const current = this.#state.pairedServer
      if (!current || current.serverId !== pairing.serverId || current.profileId !== pairing.profileId || current.fingerprint !== pairing.fingerprint) throw userFacingError(tm("srvVault.lifecycle.pairingChanged"))
      if (scopes.some(isBroadScope)) {
        try { await this.#vault.lockFromOwner?.() } catch (error) { throw userFacingError(isUserFacingError(error) ? error.message : tm("srvVault.lifecycle.vaultCloseFailed")) }
      }
      if (stops !== this.#stops) throw userFacingError(tm("srvVault.lifecycle.stoppedDuringConfirm"))
      const startedAt = Date.now()
      this.#standing = { scopes, duration, startedAt, deadlineAt: lengthMs === null ? null : startedAt + lengthMs, serverId: pairing.serverId, profileId: pairing.profileId, fingerprint: pairing.fingerprint }
      this.#vaultPaused = false
      await this.#saveSettings()
      this.#publishMode(); this.#changed()
    })
  }
  /** «Всегда для этого набора прав» on the approval card: the same macOS confirmation and the same stored mode as
   * «Постоянный доступ» in Settings, with the «Навсегда» term, for the asked scopes plus those already on. */
  /** Public for the approval broker's option and for tests; only the broker (owner-sender-checked IPC) calls it. */
  async enableStandingFromCard(scopes: Scope[]): Promise<boolean> {
    const kept = this.#standing && this.#boundToPairing(this.#standing) ? this.#standing.scopes : []
    await this.setStanding({ scopes: [...new Set([...kept, ...scopes])], duration: "forever" })
    const standing = this.#standing
    return !!standing && standing.duration === "forever" && scopes.every(scope => standing.scopes.includes(scope))
  }
  /** Lets the owner open the private vault while standing mode stays on:
   * admission refuses broad commands at once, then running broad work stops. */
  async pauseForVault(): Promise<void> {
    if (!this.#standing || this.#vaultPaused) return
    this.#vaultPaused = true
    // Every service goes, also one a finished task left running: nothing keeps the terminal's rights while the vault is open.
    this.#stopServices("access-ended")
    for (const snapshot of this.grants.snapshots()) if (snapshot.state !== "ended" && isStandingGrant(snapshot.grant) && snapshot.grant.scopes.some(isBroadScope)) this.grants.interruptOwnedWork(snapshot.grant.grantId)
    this.#publishMode(); this.#changed()
  }
  /** Locks the private vault again; terminal and app control resume. Also
   * the retry when the vault could not be closed (open private files). */
  async resumeAfterVault(): Promise<void> {
    if (!this.#standing) return
    try { await this.#vault.lockFromOwner?.() } catch (error) { throw userFacingError(isUserFacingError(error) ? error.message : tm("srvVault.lifecycle.vaultCloseFailed")) }
    this.#vaultPaused = false
    this.#publishMode(); this.#changed()
  }
  /** «Стоп» pressed on the phone or another device, relayed by the server.
   * Ends every grant and switches standing mode off; turning it on again
   * remains possible only here on the Mac. */
  async ownerStop(): Promise<void> {
    // Synchronous: no queued dialog or save may keep standing mode alive.
    this.stop()
    this.#error = tm("srvVault.lifecycle.stoppedElsewhere")
    this.#endStandingNow()
    return this.#serialize(async () => { await this.#saveSettings(); this.#changed() })
  }
  async pair(): Promise<void> {
    return this.#serialize(async () => {
      const config = await this.#options.getConnection(); if (!config) throw new Error(tm("srvVault.lifecycle.connectFirst"))
      const identity = await this.pairings.loadOrCreateIdentity(), origin = new URL(config.baseUrl)
      if (!["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) || !["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/") throw new Error(tm("srvVault.lifecycle.pairingInsecure"))
      const response = await fetch(new URL("/executor/pairings", origin), { method: "POST", headers: { Authorization: `Bearer ${config.deviceToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ deviceId: identity.deviceId, signingPublicKey: identity.signingPublicKey, agreementPublicKey: identity.agreementPublicKey, profileId: config.profileId }), redirect: "error", signal: AbortSignal.timeout(20000) })
      if (!response.ok) throw new Error(tm("srvVault.lifecycle.pairingRejected"))
      const hello = { ...await response.json() as object, label: config.label }, pending = await this.pairings.beginPairing(hello)
      const { dialog } = await import("electron"), window = this.#options.getWindow()
      // «Навсегда» stays on only when this is the very same server key, profile and Mac identity (the fingerprint
      // covers all three); the dialog says so before the owner confirms.
      const standing = this.#standing, serverId = (hello as { serverId?: unknown }).serverId
      const keepsForever = !!standing && standing.duration === "forever" && standing.serverId === serverId && standing.profileId === config.profileId && standing.fingerprint === pending.fingerprint
      const options = { type: "warning" as const, buttons: [tm("common.cancel"), tm("srvVault.lifecycle.pair.button")], defaultId: 0, cancelId: 0, title: tm("srvVault.lifecycle.pair.title"), message: tm("srvVault.lifecycle.pair.message", { label: config.label, profile: config.profileId, server: (hello as any).serverId, fingerprint: pending.fingerprint }), detail: tm("srvVault.lifecycle.pair.detail") + (keepsForever ? tm("srvVault.lifecycle.pair.detailForever") : "") }
      const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
      if (result.response !== 1 || this.#closed) return
      // A new or renewed pairing starts without standing mode: it needs its own consent. The one exception is
      // «Навсегда» with the same server, which the dialog above announced.
      this.#disconnect(); if (this.#standing && !(keepsForever && this.#standing === standing)) { this.#endStandingNow(); await this.#saveSettings() }
      try {
        await this.pairings.confirmPairing(pending.token)
        const confirmed = await this.pairings.getPairing()
        if (confirmed) this.#state.pairedServer = { serverId: confirmed.serverId, profileId: confirmed.profileId, label: confirmed.label, fingerprint: confirmed.fingerprint }
        // The stored pairing is the authority: anything else than the same binding ends the kept mode.
        if (this.#standing && !this.#boundToPairing(this.#standing)) { this.#endStandingNow(); await this.#saveSettings() }
        if (this.#enabled) await this.#connect()
        this.#changed()
      } catch (error) {
        // A pairing that did not complete never keeps standing mode.
        if (this.#standing) { this.#endStandingNow(); await this.#saveSettings().catch(() => {}) }
        throw error
      } finally {
        // pairing.bin was rewritten (new pairingId, pairedAt) even when the summary is unchanged: state.json must carry the new file signature.
        this.#schedulePlainState(true)
      }
    })
  }
  async unpair(): Promise<void> { return this.#serialize(async () => { this.#disconnect(); if (this.#standing) { this.#endStandingNow(); await this.#saveSettings() }; try { await this.pairings.unpair(); this.#state.pairedServer = undefined } finally { this.#schedulePlainState(true) }; this.#changed() }) }
  /** Server-connection changes call this; while the files are unread (nothing read at launch) there is nothing to reconnect, and reading them would raise the Keychain prompt. */
  async reconnect(): Promise<void> {
    // The launch-time restore may have run before the server link was up (it then stayed «stopped»): wait for it, then connect.
    if (!this.#secretsLoaded && this.#autoRestoring) await this.#autoRestore
    if (!this.#secretsLoaded) return
    return this.#serialize(async () => { this.#disconnect(); if (this.#enabled) await this.#connect(); this.#changed() })
  }
  async checkPermissions() { if (!this.#permissions) { const { systemPreferences, shell } = await import("electron"); this.#permissions = new MacPermissions({ systemPreferences, shell }) }; return this.#permissions.probeAll() }
  async openPermission(permission: string): Promise<{ ok: boolean }> {
    if (!this.#permissions) await this.checkPermissions()
    await this.#pauseOwnerControl("permission")
    this.#state.permissionHandoff = { permission, endsAt: Date.now() + 120000 }
    if (this.#permissionTimer) clearTimeout(this.#permissionTimer)
    this.#permissionTimer = setTimeout(() => { void this.finishPermission() }, 120000); this.#permissionTimer.unref?.()
    this.#changed(); const result = await this.#permissions!.openSettingsFromOwner(permission as MacPermission, { ownerInitiated: true }); if (!result.ok) await this.finishPermission(); return result
  }
  async finishPermission(): Promise<void> { if (this.#permissionTimer) clearTimeout(this.#permissionTimer); this.#permissionTimer = undefined; this.#state.permissionHandoff = undefined; await this.#resumeOwnerControl("permission"); this.#changed() }
  async acknowledgeStoppedWork(grantId: string, workId: string): Promise<{ ok: boolean }> {
    const record = this.grants.unresolvedCleanup().find(r => r.grantId === grantId && r.workId === workId)
    if (!record || record.pending) return { ok: false }
    const { dialog } = await import("electron"), options = { type: "warning" as const, title: tm("srvVault.lifecycle.handoff.title"), message: tm("srvVault.lifecycle.handoff.message", { grant: grantId, work: workId }), detail: tm("srvVault.lifecycle.handoff.detail"), buttons: [tm("srvVault.lifecycle.handoff.keep"), tm("srvVault.lifecycle.handoff.confirm")], defaultId: 0, cancelId: 0 }, window = this.#options.getWindow()
    const answer = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
    if (answer.response !== 1) return { ok: false }
    this.grants.confirmOwnedWorkQuiescent(grantId, workId); this.#changed(); return { ok: true }
  }
  async runHandoff(id: string): Promise<unknown> { const result = await this.#handoffs.run(id); return result ? { ok: result.ok, ...(!result.ok ? { code: result.code } : {}) } : { ok: false } }
  async finishHandoff(id: string): Promise<unknown> { await this.#handoffs.dismiss(id); return { ok: true } }
  async shutdown(): Promise<void> { this.#closed = true; this.#disposeLockWatch?.(); this.#disarm(); this.#stopServices("app-quit"); this.#disconnect(); this.grants.close(); if (this.#timer) clearInterval(this.#timer); if (this.#permissionTimer) clearTimeout(this.#permissionTimer); this.#ownerPauses.close(); this.#disposeIpc?.(); this.#disposePower?.(); this.#indicator?.dispose(); await this.grants.whenIdle(); while (this.#serviceStops.size) await Promise.all([...this.#serviceStops]); await this.#serviceLedger?.close(); this.#listeners.clear() }
  async #connect(): Promise<void> {
    if (this.#closed || !this.#enabled) return
    const [config, pairing] = await Promise.all([this.#options.getConnection(), this.pairings.getPairing()])
    if (!config || !pairing) { this.#state.connection = "stopped"; return }
    if (config.profileId !== pairing.profileId) { this.#error = tm("srvVault.lifecycle.otherProfile"); return }
    const identity = await this.pairings.loadOrCreateIdentity(), { systemPreferences, shell, dialog } = await import("electron")
    const clock = createExecutorClock(), vault: VaultGate & { lockFromOwner(): Promise<void> } = {
      // While standing access is paused for the vault, broad commands are refused.
      state: () => this.#vaultPaused ? { state: "unknown" } : this.#vault.state(),
      // Locking the vault for any broad approval also ends that pause.
      lockFromOwner: async () => { await this.#vault.lockFromOwner?.(); if (this.#vaultPaused) { this.#vaultPaused = false; this.#publishMode(); this.#changed() } },
    }
    this.#permissions = new MacPermissions({ systemPreferences, shell })
    const delegations = new LocalDelegationVerifier({ clock, serverId: pairing.serverId, serverSigningPublicKey: pairing.serverSigningPublicKey, audit: this.#audit })
    const ui = new UiCapability({ grants: this.grants, delegations, permissions: this.#permissions, native: createNativeMacUiAdapter(), audit: this.#audit })
    this.#ui = ui
    const browser = new BrowserCapability({ grants: this.grants, delegations, createPane: createElectronExecutorBrowserPane, isPaused: () => ui.paused, audit: this.#audit })
    const preview = new PreviewCapability({ grants: this.grants, delegations, driver: createDesktopPreviewDriver(), isPaused: () => ui.paused, audit: this.#audit })
    const ios = new IosCapability({ grants: this.grants, delegations, service: getIosSimulator(this.#options.userDataDirectory).service, isPaused: () => ui.paused, audit: this.#audit })
    const ownerControl = {
      pause: async (context: { grantId: string; commandId: string }) => { await Promise.all([ui.pause(context), browser.pause(context)]) },
      resume: async (context: { grantId: string; commandId: string; resumeAllowed: boolean }) => { await Promise.all([ui.resume(context), browser.resume(context)]) },
    }
    await this.#ownerPauses.attach(ownerControl)
    const terminal = new TerminalCapability({ grantStore: this.grants, delegations, homeDirectory: this.#options.homeDirectory, audit: this.#audit, ...(this.#serviceLedger ? { ledger: this.#serviceLedger } : {}), ...this.#options.terminalOptions,
      // Standing access carries a standing grant's services through a reconnect, Mac sleep and renewal; anything else ends them with their grant.
      standingActive: () => this.#standingCarriesServices(), onServicesChanged: () => this.#changed() })
    this.#terminal = terminal
    const files = new FilesCapability({ homeDirectory: this.#options.homeDirectory, userDataDirectory: this.#options.userDataDirectory, vaultPolicy: this.#options.vaultPolicy, trashItem: path => shell.trashItem(path), audit: { serverId: pairing.serverId, deviceId: identity.deviceId, profileId: pairing.profileId, sink: this.#audit } })
    const nativeInstall = createNativeInstallAdapters()
    this.#install = new InstallCapability({ ...nativeInstall, ...this.#options.installAdapters,
      masSignedIn: async () => { const key = `store-sign-in:${++this.#ownerPauseCounter}`; await this.#pauseOwnerControl(key); try { return await (this.#options.installAdapters?.masSignedIn ?? nativeInstall.masSignedIn)!() } finally { await this.#resumeOwnerControl(key) } },
      confirmResolvedIdentity: async details => {
        const key = `install-identity:${++this.#ownerPauseCounter}`
        await this.#pauseOwnerControl(key)
        try {
          const options = { type: "warning" as const, title: tm("srvVault.lifecycle.install.title"), buttons: [tm("srvVault.lifecycle.deny"), tm("srvVault.lifecycle.install.confirm")], defaultId: 0, cancelId: 0, message: tm("srvVault.lifecycle.install.message", { name: details.identity.displayName, kind: details.identity.kind, identifier: details.identity.identifier, bundleId: details.bundleId ?? "", teamId: details.teamId ?? tm("srvVault.lifecycle.install.noDeveloperId"), sha: details.sha256, version: details.version ?? tm("srvVault.lifecycle.install.publisherPackage") }), detail: tm("srvVault.lifecycle.install.detail", { source: details.source }) }
          const window = this.#options.getWindow(), answer = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
          return answer.response === 1
        } finally { await this.#resumeOwnerControl(key) }
      }, grantStore: this.grants, delegations, terminal, homeDirectory: this.#options.homeDirectory, audit: this.#audit, stagingParent: join(this.#options.dataDirectory, "mac-executor", "staging"), ownerHandoff: { pause: context => this.#pauseOwnerControl(`native-install:${context.grantId}:${context.commandId}`), resume: context => this.#resumeOwnerControl(`native-install:${context.grantId}:${context.commandId}`) } })
    this.#broker = new ExecutorApprovalBroker({ grants: this.grants, clock, identity, standing: () => this.#standingForBroker(),
      canEnableStanding: () => this.#enabled && !this.#closed && !!this.#state.pairedServer && this.#serverFeatures.includes("standing"),
      enableStanding: scopes => this.enableStandingFromCard(scopes), peer: { serverId: pairing.serverId, profileId: pairing.profileId, ownerId: config.ownerId, signingPublicKey: pairing.serverSigningPublicKey, label: pairing.label }, vault, audit: this.#audit, permissions: request => request.scopes.some(s => s === "ui.app" || s === "computer.full") ? this.#permissions!.probeAll(request.uiTargets).filter(p => p.permission === "accessibility" || p.permission === "screen-recording") : [], publish: view => { if (view) void ownerControl.pause({ grantId: "owner-ui", commandId: "approval" }); else if (!this.#broker?.views().length) void ownerControl.resume({ grantId: "owner-ui", commandId: "approval", resumeAllowed: true }); const window = this.#options.getWindow(); if (view && window && !window.isDestroyed()) { window.show(); window.focus() }; this.#changed() }, nativeConfirm: async (view, scopes, duration) => {
      const options = { type: "warning" as const, title: tm("srvVault.lifecycle.grant.title"), buttons: [tm("srvVault.lifecycle.deny"), tm("srvVault.lifecycle.grant.allow")], defaultId: 0, cancelId: 0, message: tm(duration === TASK_GRANT_DURATION_MS ? "srvVault.lifecycle.grant.messageTask" : "srvVault.lifecycle.grant.message", { server: view.serverLabel, agent: view.request.agent.name, engine: view.request.agent.engine, scopes: scopes.map(s => executorScopeLabel(s, tm)).join("\n"), minutes: String(minutes(duration)) }), detail: tm("srvVault.lifecycle.grant.detail") }
      const window = this.#options.getWindow(), result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
      return result.response === 1
    } })
    const install = this.#install
    this.#connection = new MacExecutorConnection({ ...config, pairings: this.pairings, grants: this.grants, homeDirectory: this.#options.homeDirectory, delegations, audit: this.#audit, permissions: this.#permissions, vaultGate: vault, approvalBroker: (request, context) => this.#broker!.request(request, context), capabilities: { files, terminal, browser, preview, ios, ui, install: { execute: async (command, scope, context) => { const result = await install.execute(command, scope, context); if (!result.ok && result.handoff) { context?.emit({ type: "owner-action-required", code: result.code }); return this.#handoffs.wait({ id: result.handoff.id, grantId: command.grantId, application: scope.install?.displayName ?? "Application", owner: install, signal: context?.signal ?? new AbortController().signal }) }; return result } } }, onState: state => { this.#state.connection = state; if (state === "connected") { this.#error = undefined; this.#retireSuspendedStanding() }; this.#changed() }, onError: () => { this.#error = tm("srvVault.lifecycle.connectionLost"); this.#changed() },
      onServerFeatures: features => { this.#serverFeatures = [...features]; this.#changed() },
      onServerCapabilities: capabilities => { this.#serverCapabilities = [...capabilities] },
      onOwnerStop: () => { void this.ownerStop().catch(() => {}) },
      mode: () => this.#modeMessage() })
    this.#state.deviceId = identity.deviceId; this.#state.pairedServer = { serverId: pairing.serverId, profileId: pairing.profileId, label: pairing.label, fingerprint: pairing.fingerprint }
    await this.#connection.start()
  }
  #standingBroad(): boolean { return this.#enabled && !!this.#standing && this.#standing.scopes.some(isBroadScope) }
  async #relock(): Promise<void> {
    try { await this.#vault.lockFromOwner?.(); if (this.#error === tm("srvVault.lifecycle.relockFailed")) this.#error = undefined }
    catch { this.#error = tm("srvVault.lifecycle.relockFailed") }
    this.#publishMode(); this.#changed()
  }
  #standingForBroker(): { scopes: readonly Scope[]; deadlineAt: number | null; homeDirectory: string } | null {
    const standing = this.#standing
    if (!this.#enabled || !standing || !this.#serverFeatures.includes("standing") || !this.#boundToPairing(standing)) return null
    if (standing.deadlineAt !== null && standing.deadlineAt <= Date.now()) return null
    return { scopes: standing.scopes, deadlineAt: standing.deadlineAt, homeDirectory: this.#options.homeDirectory }
  }
  #modeMessage() {
    const standing = this.#standing && this.#enabled ? this.#standing : undefined
    return { mode: standing ? "standing" as const : "on-request" as const, scopes: standing ? [...standing.scopes] : [], deadlineAt: standing ? standing.deadlineAt : null, vaultPaused: this.#vaultPaused || this.#standingView()?.vaultBlocked === true, homeDirectory: this.#options.homeDirectory, previewProtocol: EXECUTOR_PREVIEW_PROTOCOL, ...iosModeFields(process.platform, this.#serverCapabilities) }
  }
  #publishMode(): void { try { this.#connection?.publishMode() } catch { /* Status only. */ } }
  #boundToPairing(standing: StoredStanding): boolean {
    const pairing = this.#state.pairedServer
    return !!pairing && pairing.serverId === standing.serverId && pairing.profileId === standing.profileId && pairing.fingerprint === standing.fingerprint
  }
  /** Ends standing mode in memory right now and tells the server; the caller saves. */
  #endStandingNow(): void { this.#stops++; this.#endStanding(); this.#publishMode(); this.#changed() }
  /** End the mode and every standing grant at once (no dialog: safe direction). */
  #endStanding(): void {
    this.#standing = undefined
    this.#vaultPaused = false
    this.#stopServices("access-ended", service => service.standing)
    this.#authority.stop(undefined, isStandingGrant)
  }
  #expireStanding(): void {
    const standing = this.#standing
    if (!standing || standing.deadlineAt === null || standing.deadlineAt > Date.now()) return
    void this.#serialize(async () => { if (this.#standing !== standing) return; this.#endStanding(); await this.#saveSettings(); this.#publishMode(); this.#changed() }).catch(() => {})
  }
  /** After sleep or a dropped tunnel the old standing grant cannot resume (a
   * fresh session never reopens it). End it now so the server asks again and
   * standing mode re-issues a new grant straight away. */
  #retireSuspendedStanding(): void {
    for (const snapshot of this.grants.snapshots()) if (snapshot.state === "suspended" && isStandingGrant(snapshot.grant)) this.grants.end(snapshot.grant.grantId, "DISCONNECTED")
  }
  async #saveSettings(): Promise<void> {
    await saveExecutorSecret(join(this.#options.dataDirectory, "mac-executor", "settings.bin"), this.#secrets, { enabled: this.#enabled, ...(this.#standing ? { standing: this.#standing } : {}) })
    this.#schedulePlainState(true)
  }
  #standingView(): ExecutorStandingView | undefined {
    const standing = this.#standing
    if (!standing || !this.#enabled) return undefined
    let vaultBlocked = false
    try { vaultBlocked = !this.#vaultPaused && standing.scopes.some(isBroadScope) && !isVaultQuiescent(this.#vault.state()) } catch { vaultBlocked = true }
    return { scopes: [...standing.scopes], duration: standing.duration, startedAt: standing.startedAt, deadlineAt: standing.deadlineAt, vaultPaused: this.#vaultPaused, ...(vaultBlocked ? { vaultBlocked: true } : {}) }
  }
  /** What an earlier launch left running that Gora could not prove gone: one display-only row each (look again, remove). */
  #leftoverViews(): ExecutorServiceView[] {
    // The file is plain JSON on disk: whatever is in it is made visible text before it reaches the panel.
    return (this.#serviceLedger?.leftovers() ?? []).map(row => ({ ...row, name: visibleText(row.name), command: visibleText(row.command), cwd: visibleText(row.cwd) })).map(row => ({
      serviceId: `left-${row.pid}`, name: row.name, summary: row.command.length > 120 ? `${row.command.slice(0, 119)}…` : row.command, command: row.command, cwd: row.cwd,
      pid: row.pid, startedAt: 0, state: "stopped" as const, tail: "", leftover: true as const, canDismiss: true, leftoverPids: row.pids,
      survivors: row.pids.length ? row.pids.map(pid => ({ pid, name: row.program })) : [{ pid: row.pid, name: row.program }],
    }))
  }
  #disconnect(): void { this.#stopServices("access-ended"); this.stop(); this.#broker?.close(); this.#broker = undefined; this.#connection?.stop(); this.#connection = undefined; this.#state.connection = "stopped" }
  #changed(): void {
    if (this.#closed) return
    this.#state = { ...this.#state, enabled: this.#enabled, restoreRequired: !this.#secretsLoaded && this.#plainEnabled ? true : undefined, grants: this.#authority.grants(), requests: this.#broker?.views() ?? [], handoffs: this.#handoffs.views(), unresolvedCleanup: [...this.grants.unresolvedCleanup()], standing: this.#standingView(), services: [...(this.#terminal?.listServices() ?? []), ...this.#leftoverViews()], launchLeftovers: this.#launchNotice && (this.#serviceLedger?.leftovers().length ?? 0) > 0 ? true : undefined, serverSupportsStanding: this.#serverFeatures.includes("standing"), error: this.#error }
    this.#indicator?.update(this.#state)
    this.#schedulePlainState()
    for (const listener of this.#listeners) try { listener(this.getState()) } catch { /* Observer cannot affect authority. */ }
  }
  /** Every owner action starts by making sure the protected files were read (they may have been skipped at launch). */
  #serialize<T>(action: () => Promise<T>): Promise<T> {
    return this.#queued(async () => {
      if (!this.#secretsLoaded) {
        await this.#loadSecrets()
        // Launch read nothing; the files may say access is on: behave as a launch that had read them.
        this.#plainEnabled = false
        if (this.#enabled && !this.#connection) { this.#disconnect(); await this.#connect() }
        // Restored standing access with terminal or app control: lock the private vault again (it starts
        // "unknown" after a restart), so the access works without another click.
        if (this.#standingBroad() && !this.#vaultPaused) void this.#relock()
        this.#changed()
      }
      return action()
    })
  }
  #queued<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(action)
    this.#queue = result.catch(() => {})
    return result
  }
  #pauseOwnerControl(key: string): Promise<void> { return this.#ownerPauses.pause(key) }
  #resumeOwnerControl(key: string): Promise<void> { return this.#ownerPauses.resume(key) }

}
let instance: DesktopMacExecutor | undefined
export async function initializeMacExecutor(options: InitializeMacExecutorOptions): Promise<DesktopMacExecutor> { if (instance) return instance; const executor = new DesktopMacExecutor(options); try { await executor.initialize(); instance = executor; setLocalExecutorControls(executor); return executor } catch (error) { await executor.shutdown(); throw error } }
export function getMacExecutor(): DesktopMacExecutor | undefined { return instance }
export async function shutdownMacExecutor(): Promise<void> { const current = instance; instance = undefined; setLocalExecutorControls(undefined); await current?.shutdown() }
