/**
 * The heavy steps of `jobs.*` behind the switch `jobs`. The caller keeps its records, checks and TypeScript code, which
 * answers whenever the sidecar does not: every step here may be done again over what an interrupted one left.
 */
import { differences } from "./compare"
import { noteFallback } from "./health"
import { watched } from "./heartbeat"
import { nativeCore, nativeModeFor, type CallOptions, type NativeReply } from "./index"

/** Far over any copy, scan or archive of a healthy process. */
const TIMEOUT_MS = 30 * 60_000

const call = <T>(method: string, params: unknown, options: CallOptions = {}): Promise<NativeReply<T>> =>
  watched(nativeCore(), () => nativeCore().call<T>(method, params, { timeoutMs: TIMEOUT_MS, ...options }))

/** True when `method` of the sidecar should do the work now. */
export const jobsOn = (method: string): boolean => nativeModeFor("jobs", method) === "on"

const code = (error: unknown) => (error as { code?: string }).code ?? "error"
const log = (line: string) => console.log(`[native] ${line}`)

async function attempt<T>(method: string, native: () => Promise<T>, typescript: () => Promise<T>, compare?: (mine: T, theirs: T) => string[]): Promise<T> {
  const mode = nativeModeFor("jobs", method)
  if (mode === "off") return typescript()
  if (mode === "on") {
    try { return await native() }
    catch (error) {
      noteFallback("jobs")
      log(`${method}: TypeScript used, gora-core: ${code(error)}`)
      return typescript()
    }
  }
  // shadow never writes: without a way to compare, only TypeScript runs
  if (!compare) return typescript()
  const began = performance.now()
  const mine = await typescript()
  const tsMs = Math.round(performance.now() - began)
  const started = performance.now()
  void native().then(
    (theirs) => {
      const at = compare(mine, theirs)
      log(`${method} shadow: ${at.length ? `DIFFERENT at ${at.join(", ")}` : "same"}; ts ${tsMs} ms, native ${Math.round(performance.now() - started)} ms`)
    },
    (error) => log(`${method} shadow: no native result (${code(error)}); ts ${tsMs} ms`),
  )
  return mine
}

/** A recursive delete; a link is unlinked, never followed. */
export const removeTree = (path: string, typescript: () => Promise<void>): Promise<void> =>
  attempt("jobs.removeTree", async () => { await call("jobs.removeTree", { path }) }, typescript)

export const scanArtifact = (path: string, typescript: () => Promise<{ newestAt: number; bytes: number }>): Promise<{ newestAt: number; bytes: number }> =>
  attempt("jobs.scanArtifact", async () => (await call<{ newestAt: number; bytes: number }>("jobs.scanArtifact", { path })).value, typescript,
    // Node's mtimeMs and the sidecar's differ in the last digits of the fraction
    (mine, theirs) => differences({ ...mine, newestAt: Math.round(mine.newestAt) }, { ...theirs, newestAt: Math.round(theirs.newestAt) }))

export const copyNodeModules = <T>(worktree: string, repoRoot: string, typescript: () => Promise<T>): Promise<T> =>
  attempt("jobs.nodeModules", async () => (await call<T>("jobs.nodeModules", { worktree, repoRoot })).value, typescript)

/** The new-file patches of `files` (git status's `not_added`); lock files are left out by both. */
export const untrackedDiff = (worktree: string, files: string[], typescript: () => Promise<string>): Promise<string> =>
  attempt("jobs.untrackedDiff", async () => (await call("jobs.untrackedDiff", { worktree, files })).body.toString("utf8"), typescript,
    (mine, theirs) => (mine === theirs ? [] : ["patch"]))

export { call as jobsCall }
