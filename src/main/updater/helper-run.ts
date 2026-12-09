/** Writes and starts the detached helper. Shared by the updater and the boot guard (neither may depend on the other). */
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { buildHelper, helperFileName, helperLaunch, type HelperKind, type HelperPlan, type HelperPlatform, type WatchPlan } from "./helper-script"
import { SELFTEST_FILE_NAME, selfTestHandshake } from "./self-test"
import { macAppFromExecPath } from "./mac-verify"
import { helperCancelPath, helperRollbackReasonPath, pendingPath, quitMarkerPath, updatesDir } from "./state"

export function helperPlatformOf(platform: string): HelperPlatform | null {
  return platform === "darwin" ? "mac" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : null
}

/** The installed app: Gora.app, the AppImage or the exe; null when this install cannot be updated in place. */
export function currentAppOf(platform: string, execPath: string, appImagePath?: string): string | null {
  return platform === "darwin" ? macAppFromExecPath(execPath) : platform === "linux" ? (appImagePath ?? null) : platform === "win32" ? execPath : null
}

export interface ScheduleHelperOptions {
  userData: string
  platform: HelperPlatform
  kind: HelperKind
  pid: number
  current: string
  relaunch: boolean
  rollback?: string | undefined
  payload?: string | undefined
  stagingDir?: string | undefined
  spawn: (command: string, args: string[]) => void
  /** `false` leaves the post-relaunch watch out (tests that only exercise the swap). */
  watch?: Partial<WatchPlan> | false
  /** Unix install: version and build the staged app must report in its pre-swap self-test; `false` skips the test. */
  selfTest?: { version: string; build: number; seconds?: number } | false | undefined
  /** macOS install: the running app is ad-hoc signed (see HelperPlan.adhoc). */
  adhoc?: boolean | undefined
}

/** Synchronous on purpose: the app quits right after this returns, so the helper must already be running. Throws on failure. */
export function scheduleHelper(o: ScheduleHelperOptions): void {
  const dir = join(updatesDir(o.userData), "helper")
  const scriptPath = join(dir, helperFileName(o.platform, o.kind))
  const plan: HelperPlan = {
    platform: o.platform, kind: o.kind, pid: o.pid, current: o.current, relaunch: o.relaunch,
    logPath: join(updatesDir(o.userData), "helper.log"),
    cancelFile: helperCancelPath(o.userData),
    ...(o.kind === "install" ? { reasonFile: helperRollbackReasonPath(o.userData) } : {}),
    ...(o.adhoc && o.platform === "mac" ? { adhoc: true } : {}),
    ...(o.payload ? { payload: o.payload } : {}), ...(o.stagingDir ? { stagingDir: o.stagingDir } : {}), ...(o.rollback ? { rollback: o.rollback } : {}),
    ...(o.kind === "install" && o.relaunch && o.platform !== "windows" && o.watch !== false
      ? { watch: { pendingFile: pendingPath(o.userData), quitFile: quitMarkerPath(o.userData), reasonFile: helperRollbackReasonPath(o.userData), ...(o.watch || {}) } }
      : {}),
    ...(o.kind === "install" && o.platform !== "windows" && o.selfTest
      ? { selfTest: { file: join(updatesDir(o.userData), SELFTEST_FILE_NAME), expect: selfTestHandshake(o.selfTest.version, o.selfTest.build), reasonFile: helperRollbackReasonPath(o.userData), ...(o.selfTest.seconds ? { seconds: o.selfTest.seconds } : {}) } }
      : {}),
  }
  mkdirSync(dir, { recursive: true })
  // Leftovers of an earlier helper must not steer this one.
  rmSync(helperCancelPath(o.userData), { force: true })
  if (o.kind === "install") rmSync(helperRollbackReasonPath(o.userData), { force: true })
  writeFileSync(scriptPath, buildHelper(plan), { mode: 0o700 })
  const launch = helperLaunch(o.platform, scriptPath)
  o.spawn(launch.command, launch.args)
}
