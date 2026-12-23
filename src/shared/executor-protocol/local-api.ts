import { translateRu } from "../i18n/default-translate"
import type { Translate } from "../i18n"
import type { AccessRequest, Scope, StandingDuration } from "./schemas"

const SCOPE_KEYS: Record<Scope, string> = {
  "install.typed": "installTyped",
  "files.rw": "filesRw",
  "ui.browser": "uiBrowser",
  "ui.preview": "uiPreview",
  "ios.simulator": "iosSimulator",
  "ui.app": "uiApp",
  terminal: "terminal",
  "computer.full": "computerFull",
}
/** Owner-facing scope names. Plain words, no developer jargon. */
export function executorScopeLabel(scope: Scope, t: Translate = translateRu): string {
  return t(`shared.executor.scopeLabel.${SCOPE_KEYS[scope]}`)
}
/** Short names for chips, menus and activity rows. */
export function executorScopeShort(scope: Scope, t: Translate = translateRu): string {
  return t(`shared.executor.scopeShort.${SCOPE_KEYS[scope]}`)
}
/** Standing mode covers files in the home folder only; on-request grants may
 * name other folders, so the plain short label stays neutral. */
export function executorStandingScopeShort(scope: Scope, t: Translate = translateRu): string {
  return scope === "files.rw" ? t("shared.executor.standingFiles") : executorScopeShort(scope, t)
}
export interface AccessRequestView {
  requestId: string
  approvalToken: string
  serverLabel: string
  request: Omit<AccessRequest, "signature" | "nonce" | "kid" | "alg">
  vaultState: "unknown" | "locked" | "unlocked"
  blockedReason?: string
  permissions: { permission: string; status: string; settings: string; bundleId?: string }[]
  /** The card may offer «Всегда для этого набора прав»: this Mac can switch standing access on for the asked scopes (paired, server supports it). */
  alwaysAvailable?: boolean
}
export interface ExecutorGrantView {
  grantId: string; taskId: string; runId: string; chatId: string; agentPath: string[]
  scopes: Scope[]; state: "active" | "suspended" | "ended"; remainingMs: number; endReason?: string
  /** Issued by standing mode: usable by any run of this owner until its deadline. */
  standing?: boolean
}
/** One thing the agent left running on this Mac (service.start): the one-line summary and the whole command. */
export interface ExecutorServiceView {
  serviceId: string; name: string; summary: string
  /** The whole command as run, line breaks shown as ↵ (capped; `commandTruncated` says when more was cut). */
  command?: string; commandTruncated?: boolean
  cwd: string; port?: number; pid?: number
  startedAt: number; state: "running" | "exited" | "stopped"
  exitCode?: number | null; signal?: string | null
  /** Why Gora stopped it: access-ended | owner-stop | agent-stop | app-quit | run-cancelled. Absent while it runs or when it ended by itself. */
  stopReason?: string; endedAt?: number; tail: string
  /** Processes a stop could not end: the service stays listed (and stoppable) while any remain. */
  survivors?: ReadonlyArray<{ pid: number; name: string }>
  /** Left running by an earlier launch of Gora (a crash or force-quit), not started in this session. */
  leftover?: true
  /** Display-only rows (a leftover of an earlier launch, or survivors of a stop): Gora signals nothing. The owner may remove the row when `canDismiss`; `leftoverPids` are the processes for the manual `kill` hint. */
  canDismiss?: boolean; leftoverPids?: number[]
}
/** «Постоянный доступ»: confirmed once natively, stored in settings.bin. */
export interface ExecutorStandingView {
  scopes: Scope[]
  duration: StandingDuration
  startedAt: number
  /** null: until the owner switches it off. */
  deadlineAt: number | null
  /** Terminal and app control wait while the owner uses the private vault. */
  vaultPaused: boolean
  /** The vault could not be closed (e.g. after a restart with open private files): terminal and apps wait. */
  vaultBlocked?: boolean
}
export interface ExecutorLocalState {
  enabled: boolean; connection: string; deviceId?: string
  pairedServer?: { serverId: string; profileId: string; label: string; fingerprint: string }
  grants: ExecutorGrantView[]; requests: AccessRequestView[]
  handoffs: { id: string; grantId: string; application: string }[]
  permissionHandoff?: { permission: string; endsAt: number }
  unresolvedCleanup?: { grantId: string; workId: string; pending: boolean }[]
  standing?: ExecutorStandingView
  /** Running and recently ended services, newest first. */
  services?: ExecutorServiceView[]
  /** Processes of an earlier launch were found still running at this launch: a calm one-time line (`launch-notice`). */
  launchLeftovers?: true
  /** The connected server can receive standing grants (newer protocol). */
  serverSupportsStanding?: boolean
  error?: string
  /** Access was on at the last launch but nothing protected is read until the owner asks: show «restore». */
  restoreRequired?: boolean
}
export interface ExecutorOwnerDecision {
  requestId: string; approvalToken: string; decision: "approved" | "denied"
  durationMs?: number; scopes?: Scope[]
  /** «Всегда для этого набора прав»: switches standing access with the «Навсегда» term on for `scopes` (native confirmation as in Settings). */
  always?: boolean
}
export interface MacExecutorBridge {
  getState(): Promise<ExecutorLocalState>
  decide(input: ExecutorOwnerDecision): Promise<{ ok: boolean; code?: string }>
  stop(grantId?: string): Promise<void>
  /** «Стоп» on one running service; on a display-only row it only looks at the process list again. */
  stopService(serviceId: string): Promise<{ ok: boolean; pids?: number[] }>
  /** Removes a display-only row (leftover or survivors still alive after a look), or the launch notice (`launch-notice`). Kills nothing. */
  dismissService(serviceId: string): Promise<{ ok: boolean }>
  setEnabled(enabled: boolean): Promise<void>
  /** Reads the protected files (the Keychain may ask) and reconnects; the owner's click on the «restore» line. */
  restoreAccess(): Promise<void>
  pair(): Promise<void>
  unpair(): Promise<void>
  openPermission(permission: string): Promise<{ ok: boolean }>
  checkPermissions(): Promise<AccessRequestView["permissions"]>
  finishPermission(): Promise<void>
  acknowledgeStoppedWork(grantId: string, workId: string): Promise<{ ok: boolean }>
  runHandoff(id: string): Promise<unknown>
  finishHandoff(id: string): Promise<unknown>
  /** «Настроить…» in the menu bar: show «Доступ ИИ к Mac». Absent in an older preload. */
  onOpenSettings?(callback: () => void): () => void
  onState(callback: (state: ExecutorLocalState) => void): () => void
}
