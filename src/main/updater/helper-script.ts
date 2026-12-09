/**
 * Detached helper that swaps the app after it quits (the running app cannot replace itself).
 *
 * unix (macOS .app, Linux AppImage): wait for the app's pid to exit, move the payload next
 * to the installed copy (`INCOMING`), move the installed copy to `ROLLBACK`, move `INCOMING`
 * into place; any failed step puts things back. Both moves are renames inside one directory
 * (atomic). `rollback` swaps the other way.
 *
 * After an install that relaunches, the unix helper stays and owns the safety net for the new
 * build (`watch`): the app may crash or hang before it runs any updater code (broken asar, a
 * native module that does not load, a crash loop), so the helper itself swaps back when the new
 * process exits before the install settles, when the app never records a start, or when the
 * install is not confirmed in time. A normal quit before confirmation (marker file) is left to
 * the app's own start counter. The app clears `install-pending.json` once healthy.
 *
 * Before the swap, a unix install starts the staged app once with `GORA_UPDATE_SELFTEST=<file>`. A build
 * that gets as far as its main entry (asar readable, native modules load, runtime starts) writes the
 * handshake file and exits without opening a window or touching the profile; one that does not is never
 * installed, so a build that cannot start at all is caught while the installed app is still in place
 * (this is what covers «install on quit», where nobody watches the next launch).
 *
 * windows: waits for the pid, runs the NSIS installer silently, relaunches.
 * TODO(windows): the installer overwrites the install directory in place, so there is no
 * rollback copy; offering one needs the previous installer kept in userData. Windows builds
 * are also unsigned today (SmartScreen), so this path is untested on a real machine.
 */
import { dirname, join } from "node:path"
import { REASON_DID_NOT_QUIT, REASON_REFUSED, REASON_TRANSIENT } from "./reasons"

export type HelperKind = "install" | "rollback"
export type HelperPlatform = "mac" | "linux" | "windows"

export interface HelperPlan {
  platform: HelperPlatform
  kind: HelperKind
  pid: number
  /** Installed app: Gora.app, the AppImage file, or the Windows exe. */
  current: string
  /** Payload to install (extracted .app, AppImage, installer .exe). Unused for rollback. */
  payload?: string
  /** Where the previous copy lives (unix). */
  rollback?: string
  /** Staging directory to remove after a successful install. */
  stagingDir?: string
  relaunch: boolean
  logPath: string
  /** Seconds to wait for the app to exit. */
  waitSeconds?: number
  /** Unix install with relaunch: keep watching the new build and swap back when it never settles. */
  watch?: WatchPlan
  /** Unix install: start the new app once in self-test mode before it replaces the installed one. */
  selfTest?: SelfTestPlan
  /**
   * The app writes this file when its quit was cancelled after the helper was scheduled (a quit handler that
   * refused, a failed document save): the helper then stops waiting and exits without touching anything.
   */
  cancelFile?: string
  /**
   * Install only: the helper writes why it did not install (`REASON_*` in state.ts: `app-did-not-quit`, `refused: ...`,
   * `transient: ...`; the self-test writes its own `self-test failed: ...`). The next start reads it and decides
   * whether the build is bad (refused, self-test) or not (the app never quit, a move failed).
   */
  reasonFile?: string
  /**
   * macOS install only: the running app was ad-hoc signed when the update was staged (the public GitHub builds). An ad-hoc
   * designated requirement is the cdhash of that one build and can never match the next build's, so the requirement
   * comparison is replaced by: the new bundle is ad-hoc too, has no Team ID and the same identifier as the installed app.
   * Decided by the app, never recomputed in shell from the candidate.
   */
  adhoc?: boolean
}

export interface SelfTestPlan {
  /** The new app writes its handshake here (`GORA_UPDATE_SELFTEST`, see self-test.ts). */
  file: string
  /** The exact handshake text a healthy new build writes: `gora-selftest ok <version>+<build>`. */
  expect: string
  /** The helper writes why it refused to install; the next start reads it and blocks that build. */
  reasonFile: string
  /** The new app must write the handshake within this many seconds. Default 40. */
  seconds?: number
}

export interface WatchPlan {
  /** `install-pending.json`: removed by the app (or by its own rollback) when the install is settled. */
  pendingFile: string
  /** Written by the app on a normal quit before the install was confirmed. */
  quitFile: string
  /** The helper writes why it rolled back; the next start reads it. */
  reasonFile: string
  /** Pause before the first look (the relaunched app needs a moment to appear). Default 2. */
  initialDelaySeconds?: number
  /** A process that never shows up within this many seconds counts as exited. Default 20. */
  graceSeconds?: number
  /** The app must have recorded a start (attempts > 0 in the pending file) within this many seconds. Default 45. */
  startSeconds?: number
  /** Give up and roll back when the install is still not confirmed after this long. Default 300. */
  deadlineSeconds?: number
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** `/Applications/.Gora.app.rollback` style name: same directory (atomic rename), no .app suffix so LaunchServices ignores it. */
export function rollbackPathFor(current: string): string {
  const name = current.split("/").pop() ?? "app"
  return join(dirname(current), `.${name}.rollback`)
}

export function buildUnixHelper(plan: HelperPlan): string {
  const q = shellQuote
  const mac = plan.platform === "mac"
  const rollback = plan.rollback ?? rollbackPathFor(plan.current)
  const relaunch = !plan.relaunch
    ? "true"
    : mac
      ? `open "$CURRENT"`
      : `if command -v setsid >/dev/null 2>&1; then setsid "$CURRENT" >/dev/null 2>&1 & else nohup "$CURRENT" >/dev/null 2>&1 & fi`
  const watch = plan.kind === "install" && plan.relaunch ? plan.watch : undefined
  const head = `#!/bin/sh
# Generated by the Gora updater (${plan.kind}). Safe to delete after it ran.
LOG=${q(plan.logPath)}
PID=${Math.trunc(plan.pid)}
CURRENT=${q(plan.current)}
ROLLBACK=${q(rollback)}
CANCEL=${q(plan.cancelFile ?? "")}
REASONF=${q(plan.kind === "install" ? (plan.reasonFile ?? "") : "")}
reason() { [ -n "$REASONF" ] && printf '%s\\n' "$1" > "$REASONF" 2>/dev/null; return 0; }
log() { printf '%s helper: %s\\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >> "$LOG"; }
relaunch() { ${relaunch}; }
i=0
while kill -0 "$PID" 2>/dev/null; do
  if [ -n "$CANCEL" ] && [ -e "$CANCEL" ]; then rm -f "$CANCEL"; log "cancelled: the app did not quit"; exit 0; fi
  i=$((i + 1))
  if [ "$i" -gt ${(plan.waitSeconds ?? 120) * 2} ]; then log "app still running after ${plan.waitSeconds ?? 120}s, giving up"; reason ${q(REASON_DID_NOT_QUIT)}; exit 1; fi
  sleep 0.5
done
log "app exited, ${plan.kind} starting"
`
  if (plan.kind === "rollback") {
    return `${head}FAILED="$CURRENT.failed"
if [ ! -e "$ROLLBACK" ]; then log "no rollback copy at $ROLLBACK"; relaunch; exit 1; fi
rm -rf "$FAILED"
if ! mv "$CURRENT" "$FAILED" 2>>"$LOG"; then log "could not move the current app aside"; relaunch; exit 1; fi
if ! mv "$ROLLBACK" "$CURRENT" 2>>"$LOG"; then log "could not restore the previous app, putting the current one back"; mv "$FAILED" "$CURRENT"; relaunch; exit 1; fi
rm -rf "$FAILED"
log "rolled back"
relaunch
exit 0
`
  }
  const payload = q(plan.payload ?? "")
  const copyIn = mac
    ? `ditto "$PAYLOAD" "$INCOMING"`
    : `cp -p "$PAYLOAD" "$INCOMING" && chmod 755 "$INCOMING"`
  // Checked at the point of use, right before the swap (the staging check ran earlier in a user-writable
  // directory): signature intact, and the same identifier, Team ID and designated requirement as the installed app.
  const check = mac
    ? `if ! /usr/bin/codesign --verify --deep --strict "$INCOMING" 2>>"$LOG"; then log "new bundle failed codesign verification"; reason "${REASON_REFUSED} the new bundle failed codesign verification"; rm -rf "$INCOMING"; relaunch; exit 1; fi
${plan.adhoc ? ADHOC_CHECK : DR_CHECK}
`
    : ""
  return `${head}PAYLOAD=${payload}
INCOMING="$CURRENT.incoming"
rm -rf "$INCOMING"
if ! mv "$PAYLOAD" "$INCOMING" 2>>"$LOG"; then
  rm -rf "$INCOMING"
  if ! ${copyIn} 2>>"$LOG"; then log "could not place the new app next to the installed one"; reason "${REASON_TRANSIENT} could not place the new app next to the installed one"; rm -rf "$INCOMING"; relaunch; exit 1; fi
fi
${check}${plan.selfTest ? selfTestSection(plan.selfTest, mac) : ""}rm -rf "$ROLLBACK"
if ! mv "$CURRENT" "$ROLLBACK" 2>>"$LOG"; then log "could not move the installed app aside"; reason "${REASON_TRANSIENT} could not move the installed app aside"; rm -rf "$INCOMING"; relaunch; exit 1; fi
if ! mv "$INCOMING" "$CURRENT" 2>>"$LOG"; then log "could not move the new app into place, restoring"; reason "${REASON_TRANSIENT} could not move the new app into place"; mv "$ROLLBACK" "$CURRENT"; relaunch; exit 1; fi
${plan.stagingDir ? `rm -rf ${q(plan.stagingDir)}\n` : ""}log "installed"
relaunch
${watch ? watchSection(plan, watch, mac) : "exit 0"}
`
}

/** Pre-swap self-test of `$INCOMING` (see the file header). Leaves things untouched and exits 1 when it fails. */
function selfTestSection(t: SelfTestPlan, mac: boolean): string {
  const q = shellQuote
  const seconds = Math.max(1, Math.trunc(t.seconds ?? 40))
  const bin = mac
    ? `"$INCOMING/Contents/MacOS/$(/usr/bin/defaults read "$INCOMING/Contents/Info" CFBundleExecutable 2>/dev/null)"`
    : `"$INCOMING"`
  return `# ---- self-test of the new build ----
HS=${q(t.file)}
EXPECT=${q(t.expect)}
REASON=${q(t.reasonFile)}
selftest_fail() {
  log "self-test of the new build failed: $1; not installing"
  printf 'self-test failed: %s\\n' "$1" > "$REASON" 2>/dev/null
  rm -rf "$INCOMING"
  relaunch
  exit 1
}
BIN=${bin}
[ -f "$BIN" ] && [ -x "$BIN" ] || selftest_fail "the new build has no executable"
STP="$(printf '%s' "$INCOMING" | sed 's/[][\\.*^$(){}?+|]/\\\\&/g')"
rm -f "$HS"
GORA_UPDATE_SELFTEST="$HS" "$BIN" >/dev/null 2>&1 </dev/null &
TP=$!
n=0
while [ ! -s "$HS" ] && kill -0 "$TP" 2>/dev/null && [ "$n" -lt ${seconds * 2} ]; do n=$((n + 1)); sleep 0.5; done
# the handshake is written just before the app exits: give it a few seconds to go away, then end whatever is left
k=0
if [ -s "$HS" ]; then while kill -0 "$TP" 2>/dev/null && [ "$k" -lt 10 ]; do k=$((k + 1)); sleep 0.5; done; fi
kill "$TP" 2>/dev/null
pkill -f -- "$STP" 2>/dev/null
sleep 0.3
kill -9 "$TP" 2>/dev/null
pkill -9 -f -- "$STP" 2>/dev/null
GOT="$(head -n 1 "$HS" 2>/dev/null)"
rm -f "$HS"
if [ -z "$GOT" ]; then selftest_fail "the new build did not answer within ${seconds}s"; fi
if [ "$GOT" != "$EXPECT" ]; then selftest_fail "unexpected answer from the new build"; fi
log "self-test passed"
`
}

/** The post-relaunch watch of the unix install helper (see the file header). Seconds are whole numbers. */
function watchSection(plan: HelperPlan, w: WatchPlan, mac: boolean): string {
  const q = shellQuote
  const alive = mac
    ? `pgrep -f -- "$APP_PATTERN" >/dev/null 2>&1`
    : `{ [ -n "$LAUNCHED" ] && kill -0 "$LAUNCHED" 2>/dev/null; } || pgrep -f -- "$APP_PATTERN" >/dev/null 2>&1`
  const pattern = mac ? `"$CURRENT/Contents/MacOS/"` : `"$CURRENT"`
  const rollbackName = rollbackPathFor(plan.current)
  return `# ---- watch the new build ----
LAUNCHED=$!
PENDING=${q(w.pendingFile)}
QUITFILE=${q(w.quitFile)}
REASON=${q(w.reasonFile)}
ROLLBACK=${q(plan.rollback ?? rollbackName)}
APP_PATTERN="$(printf '%s' ${pattern} | sed 's/[][\\.*^$(){}?+|]/\\\\&/g')"
is_alive() { ${alive}; }
kill_app() {
  pkill -f -- "$APP_PATTERN" 2>/dev/null
  [ -n "$LAUNCHED" ] && kill "$LAUNCHED" 2>/dev/null
  k=0
  while is_alive && [ "$k" -lt 20 ]; do k=$((k + 1)); sleep 0.5; done
  if is_alive; then pkill -9 -f -- "$APP_PATTERN" 2>/dev/null; [ -n "$LAUNCHED" ] && kill -9 "$LAUNCHED" 2>/dev/null; sleep 1; fi
}
rollback_now() {
  log "new build failed: $1; rolling back"
  printf '%s\\n' "$1" > "$REASON" 2>/dev/null
  kill_app
  if [ ! -e "$ROLLBACK" ]; then log "no rollback copy at $ROLLBACK"; exit 1; fi
  FAILED="$CURRENT.failed"
  rm -rf "$FAILED"
  if ! mv "$CURRENT" "$FAILED" 2>>"$LOG"; then log "could not move the failed app aside"; exit 1; fi
  if ! mv "$ROLLBACK" "$CURRENT" 2>>"$LOG"; then log "could not restore the previous app, putting the failed one back"; mv "$FAILED" "$CURRENT"; exit 1; fi
  rm -rf "$FAILED"
  log "rolled back to the previous app"
  relaunch
  exit 0
}
attempts() { sed -n 's/.*"attempts": *\\([0-9][0-9]*\\).*/\\1/p' "$PENDING" 2>/dev/null | head -n 1; }
GRACE=${w.graceSeconds ?? 20}
NOSTART=${w.startSeconds ?? 45}
DEADLINE=${w.deadlineSeconds ?? 300}
START=$(date +%s)
SEEN=0
REACHED=0
sleep ${w.initialDelaySeconds ?? 2}
while :; do
  if [ ! -e "$PENDING" ]; then log "install settled (confirmed healthy or handled by the app)"; exit 0; fi
  T=$(( $(date +%s) - START ))
  A="$(attempts)"
  if [ -n "$A" ] && [ "$A" -gt 0 ]; then REACHED=1; fi
  if is_alive; then SEEN=1
  elif [ -e "$QUITFILE" ]; then log "app quit normally before confirming; its own start counter decides next time"; exit 0
  elif [ "$SEEN" = 1 ] || [ "$T" -ge "$GRACE" ]; then rollback_now "the new build exited before it confirmed it was healthy"
  fi
  if [ "$REACHED" = 0 ] && [ "$T" -ge "$NOSTART" ]; then rollback_now "the new build never recorded a start"; fi
  if [ "$T" -ge "$DEADLINE" ]; then rollback_now "the new build was not confirmed healthy within \${DEADLINE}s"; fi
  sleep 1
done
`
}

export function buildWindowsHelper(plan: HelperPlan): string {
  const p = psQuote
  if (plan.kind === "rollback") {
    return `# Rollback is not available on Windows yet (the installer overwrites in place).
Add-Content -Path ${p(plan.logPath)} -Value "$(Get-Date -Format s) helper: rollback is not supported on Windows"
exit 1
`
  }
  return `# Generated by the Gora updater (install). Safe to delete after it ran.
$ErrorActionPreference = 'Stop'
$log = ${p(plan.logPath)}
function Log($m) { Add-Content -Path $log -Value "$(Get-Date -Format s) helper: $m" }
$waited = 0
$cancel = ${p(plan.cancelFile ?? "")}
$reasonFile = ${p(plan.reasonFile ?? "")}
while (Get-Process -Id ${Math.trunc(plan.pid)} -ErrorAction SilentlyContinue) {
  if ($cancel -and (Test-Path -LiteralPath $cancel)) { Remove-Item -LiteralPath $cancel -Force -ErrorAction SilentlyContinue; Log 'cancelled: the app did not quit'; exit 0 }
  Start-Sleep -Milliseconds 500; $waited += 0.5
  if ($waited -gt ${plan.waitSeconds ?? 120}) { Log 'app still running, giving up'; if ($reasonFile) { Set-Content -LiteralPath $reasonFile -Value ${p(REASON_DID_NOT_QUIT)} }; exit 1 }
}
Log 'app exited, installer starting'
try {
  $proc = Start-Process -FilePath ${p(plan.payload ?? "")} -ArgumentList '/S' -Wait -PassThru
  if ($proc.ExitCode -ne 0) { Log "installer exit code $($proc.ExitCode)" } else { Log 'installed' }
} catch { Log "installer failed: $_" }
${plan.stagingDir ? `Remove-Item -Recurse -Force ${p(plan.stagingDir)} -ErrorAction SilentlyContinue\n` : ""}${plan.relaunch ? `Start-Process -FilePath ${p(plan.current)}\n` : ""}`
}

/** File name and interpreter command for the helper of a platform. */
export function helperLaunch(platform: HelperPlatform, scriptPath: string): { command: string; args: string[] } {
  return platform === "windows"
    ? { command: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath] }
    : { command: "/bin/sh", args: [scriptPath] }
}

export function helperFileName(platform: HelperPlatform, kind: HelperKind): string {
  return `${kind}-helper.${platform === "windows" ? "ps1" : "sh"}`
}

export function buildHelper(plan: HelperPlan): string {
  return plan.platform === "windows" ? buildWindowsHelper(plan) : buildUnixHelper(plan)
}

/** Requirement check for Developer-ID / local-identity apps: same designated requirement, identifier and Team ID. */
const DR_CHECK = `dr() { /usr/bin/codesign -d -r- "$1" 2>&1 | sed -n 's/^designated => //p' | head -n 1; }
ident() { /usr/bin/codesign -dv --verbose=4 "$1" 2>&1 | grep -E '^(Identifier|TeamIdentifier)=' | sort; }
NEW_DR="$(dr "$INCOMING")"
if [ -z "$NEW_DR" ] || [ "$NEW_DR" != "$(dr "$CURRENT")" ] || [ "$(ident "$INCOMING")" != "$(ident "$CURRENT")" ]; then log "new bundle's identifier, Team ID or designated requirement differs from the installed app, not installing"; reason "${REASON_REFUSED} the new bundle's identifier, Team ID or designated requirement differs from the installed app"; rm -rf "$INCOMING"; relaunch; exit 1; fi`

/** Ad-hoc check (see HelperPlan.adhoc): ad-hoc seal, no Team ID, same identifier as the installed app. */
const ADHOC_CHECK = `info() { /usr/bin/codesign -dv --verbose=4 "$1" 2>&1; }
field() { sed -n "s/^$1=//p" | head -n 1; }
NEW_INFO="$(info "$INCOMING")"
if ! printf '%s\\n' "$NEW_INFO" | grep -qx 'Signature=adhoc'; then log "new bundle is not ad-hoc signed but the installed app is, not installing"; reason "${REASON_REFUSED} the new bundle is not ad-hoc signed like the installed app"; rm -rf "$INCOMING"; relaunch; exit 1; fi
NEW_TEAM="$(printf '%s\\n' "$NEW_INFO" | field TeamIdentifier)"
if [ -n "$NEW_TEAM" ] && [ "$NEW_TEAM" != "not set" ]; then log "new ad-hoc bundle carries a Team ID, not installing"; reason "${REASON_REFUSED} the new ad-hoc bundle carries a Team ID"; rm -rf "$INCOMING"; relaunch; exit 1; fi
NEW_ID="$(printf '%s\\n' "$NEW_INFO" | field Identifier)"
OLD_ID="$(info "$CURRENT" | field Identifier)"
if [ -z "$NEW_ID" ] || [ "$NEW_ID" != "$OLD_ID" ]; then log "new bundle's identifier differs from the installed app, not installing"; reason "${REASON_REFUSED} the new bundle's identifier differs from the installed app"; rm -rf "$INCOMING"; relaunch; exit 1; fi`
