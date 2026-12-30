/**
 * Running a check through the ledger: fingerprint, cache hit, in-flight dedupe, heavy slot, run, flaky retry, record.
 * One module, no knowledge of the orchestrator or of any project: it gets a command, its inputs and an environment.
 */
import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, readdirSync, statSync, linkSync, renameSync, unlinkSync } from "node:fs"
import { join, posix, dirname } from "node:path"
import { randomBytes } from "node:crypto"
import { sha, parseCommand, isDockerCommand, isExternalCommand } from "./command"
import { computeFingerprint, isConfigCode, snapshotTree, type FingerprintDeps, type FingerprintResult, type TreeSnapshot } from "./fingerprint"
import { buildImportGraph, closure, isCodeFile, type ImportGraph } from "./import-graph"
import { tokensSaved, type Ledger, type RunRecord, type RunStatus } from "./ledger"
import { clipTail, lastLines, redactText } from "./redact"
import { heavyMemMb, ttlMsOf, type CheckDef } from "./schema"
import { DEFAULT_MEM_MB, enqueue, pidAlive, poll, release, snapshot as slotSnapshot, startTicksOf, type SlotDeps } from "../server-resources/slots"

export const MAX_LOG_BYTES = 2 * 1024 * 1024
export const MAX_PARALLEL = 3
export const FAIL_TAIL_LINES = 40
/** Longest a check waits in the heavy queue before it gives up (the queue itself drops dead holders). */
export const SLOT_WAIT_MAX_MS = 2 * 60 * 60_000

export interface ExecOptions { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; /** Every chunk as it arrives (the shell command streams it). */ onData?: (chunk: Buffer, stream: "stdout" | "stderr") => void; /** The process group id once the command has started (a restart can then find and stop an orphan). */ onSpawn?: (pgid: number) => void }
export interface ExecResult { exit: number | null; output: string; timedOut: boolean }
export type ExecFn = (command: string, options: ExecOptions) => Promise<ExecResult>

export const realExec: ExecFn = (command, options) => new Promise((resolve) => {
  const child = spawn("bash", ["-lc", command], { cwd: options.cwd, env: options.env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  if (child.pid) { try { options.onSpawn?.(child.pid) } catch { /* bookkeeping only */ } }
  const chunks: Buffer[] = []
  let size = 0
  const take = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
    try { options.onData?.(chunk, stream) } catch { /* a closed pipe must not stop the run */ }
    chunks.push(chunk)
    size += chunk.length
    while (size > MAX_LOG_BYTES * 2 && chunks.length > 1) size -= chunks.shift()!.length
  }
  child.stdout.on("data", take("stdout"))
  child.stderr.on("data", take("stderr"))
  let timedOut = false
  const killGroup = (signal: NodeJS.Signals) => { try { process.kill(-child.pid!, signal) } catch { try { child.kill(signal) } catch { /* gone */ } } }
  const timer = setTimeout(() => { timedOut = true; killGroup("SIGTERM"); setTimeout(() => killGroup("SIGKILL"), 10_000).unref() }, options.timeoutMs)
  const onAbort = () => { killGroup("SIGTERM"); setTimeout(() => killGroup("SIGKILL"), 10_000).unref() }
  options.signal?.addEventListener("abort", onAbort, { once: true })
  const done = (exit: number | null, extra = "") => {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
    resolve({ exit, output: Buffer.concat(chunks).toString("utf8") + extra, timedOut })
  }
  child.on("error", (error) => done(127, `\n${error.message}\n`))
  child.on("close", (code, signal) => done(code ?? (signal ? 128 + (signal === "SIGKILL" ? 9 : 15) : 1)))
})

/** Everything a run needs from its surroundings (the server fills it from a chat; tests fill it by hand). */
export interface VerifyEnv {
  root: string
  ledger: Ledger
  owner: string
  branch: string
  /** Where evidence logs go. */
  logDir: string
  slots: SlotDeps | null
  fp: FingerprintDeps
  exec: ExecFn
  now(): number
  sleep(ms: number): Promise<void>
  /** The environment the command runs with (the agent's). */
  runEnv: NodeJS.ProcessEnv
  /** Values that must never appear in a log (env values of the checks). */
  secretValues: string[]
  toolchain: readonly string[]
  signal?: AbortSignal
  pid: number
  /** Output as it arrives (the shell command passes it through). */
  onData?: ExecOptions["onData"]
  /** Extra seconds a waiter gives the run it waits for, beyond the check's own timeout. */
  waitSlackMs?: number
}

export interface PlannedCheck {
  id: string
  /** The command as it will run (`{files}` already filled in). */
  command: string
  def: Pick<CheckDef, "inputs" | "env" | "images" | "timeout" | "heavy" | "deps" | "noCache" | "retry" | "needs"> & Partial<Pick<CheckDef, "ttl" | "volatile">>
  /** Working folder relative to the root. */
  cwd: string
  adhoc: boolean
  /** Env assignments written in an ad-hoc command prefix (values: hashed only). */
  extraEnv?: Record<string, string>
  /** `scope: tests` narrowed this run to some of the suite. */
  scoped?: { ran: number; total: number }
}

export type Decision = "cached" | "ran" | "deduped" | "rerun" | "skip"
export type ReasonCode = "cached" | "cached-untouched" | "no-run" | "inputs-changed" | "toolchain" | "env" | "command" | "images" | "last-failed" | "forced" | "no-cache" | "uncacheable" | "ran" | "deduped" | "needs-failed" | "stale" | "volatile"

export interface CheckResult {
  id: string
  decision: Decision
  status: RunStatus | "skipped"
  reasonCode: ReasonCode
  reason: string
  runId: string | null
  evidence: string | null
  durationMs: number
  queuedMs: number
  ageMinutes: number
  exit: number | null
  flaky?: boolean
  changedInputs: string[]
  /** Last lines of the log of a failed run. */
  tail?: string
  command: string
  adhoc: boolean
  fingerprint: string
  /** Narrowing applied or refused, and similar remarks. */
  notes: string[]
  scoped?: { ran: number; total: number }
}

const localInflight = new Map<string, Promise<RecordLike>>()
interface RecordLike { record: RunRecord; tail: string }

// ---- fingerprints --------------------------------------------------------------------------------------------------

/** Files named in a command's arguments (existing files, folders expanded), relative to the root. */
export function commandEntries(command: string, cwd: string, blobs: Map<string, string>): string[] {
  const out = new Set<string>()
  for (const token of command.split(/\s+/)) {
    if (!token || token.startsWith("-") || token.includes("=") && !token.includes("/")) continue
    const clean = token.replace(/^["']|["']$/g, "").replace(/^\.\//, "").replace(/[:#].*$/, "")
    if (!clean || clean.startsWith("/")) continue
    for (const candidate of [posix.join(cwd === "." ? "" : cwd, clean), clean]) {
      if (blobs.has(candidate)) { out.add(candidate); break }
      const dir = candidate.replace(/\/+$/, "")
      if (dir && [...blobs.keys()].some((p) => p.startsWith(`${dir}/`))) { for (const p of blobs.keys()) if (p.startsWith(`${dir}/`)) out.add(p); break }
    }
  }
  return [...out]
}

export interface Fingerprinted extends FingerprintResult { notes: string[]; head?: string }

export async function fingerprintCheck(env: VerifyEnv, snapshot: TreeSnapshot, planned: PlannedCheck, graph?: () => Promise<ImportGraph>): Promise<Fingerprinted> {
  const notes: string[] = []
  let filter: ((files: Map<string, string>) => Map<string, string>) | undefined
  if (planned.def.deps === "auto") {
    const entries = commandEntries(parseCommand(planned.command, env.root).command, planned.cwd, snapshot.blobs).filter(isCodeFile)
    if (!entries.length) notes.push("deps auto: no source files named in the command, all declared inputs count")
    else {
      const g = await (graph ?? (() => buildImportGraph(env.root, snapshot.blobs, { now: env.now })))()
      if (g.truncated) notes.push("import graph truncated (limit), all declared inputs count")
      else {
        const reach = closure(g, entries)
        filter = (files) => new Map([...files].filter(([path]) => !isCodeFile(path) || reach.has(path) || isConfigCode(path)))
        notes.push(`import graph narrowed ${entries.length} entry file(s) to ${reach.size} source file(s)`)
      }
    }
  }
  const result = await computeFingerprint(snapshot, {
    check: { command: planned.command, inputs: planned.def.inputs, env: planned.def.env, images: planned.def.images },
    cwd: planned.cwd, extraEnv: planned.extraEnv, toolchain: env.toolchain, inputFilter: filter,
  }, env.fp)
  if (result.mode === "conservative") notes.push("no inputs declared: every file under the folder counts")
  if (isDockerCommand(planned.command) && planned.def.images.length === 0 && !planned.def.noCache) notes.push("the command talks to docker or a database but declares no images or env: its external state is not part of the fingerprint (consider noCache)")
  if (planned.adhoc && isExternalCommand(planned.command)) notes.push("ad-hoc command that talks to docker, a database or the network: always runs (never served from the cache); declare it in .gora/checks.yaml with images/env to cache it")
  return { ...result, notes }
}

// ---- explaining -------------------------------------------------------------------------------------------------------

export interface Explanation {
  decision: "cached" | "rerun"
  reasonCode: ReasonCode
  reason: string
  record: RunRecord | null
  changedInputs: string[]
  fingerprint: Fingerprinted
}

const minutesAgo = (env: VerifyEnv, at: number) => Math.max(0, Math.round((env.now() - at) / 60_000))

export function diffManifest(previous: Record<string, string> | null, current: Map<string, string>): string[] {
  if (!previous) return []
  const out: string[] = []
  for (const [path, id] of current) if (previous[path] !== id) out.push(path)
  for (const path of Object.keys(previous)) if (!current.has(path)) out.push(path)
  return out.sort()
}

export function explain(env: VerifyEnv, planned: PlannedCheck, fp: Fingerprinted, options: { force?: boolean; changedFiles?: string[] } = {}): Explanation {
  const base = { fingerprint: fp, changedInputs: [] as string[] }
  if (options.force) return { ...base, decision: "rerun", reasonCode: "forced", reason: "forced re-run", record: null }
  if (planned.def.noCache) return { ...base, decision: "rerun", reasonCode: "no-cache", reason: "check has side effects (noCache): always runs", record: null }
  if (fp.uncacheable) return { ...base, decision: "rerun", reasonCode: "uncacheable", reason: `not cacheable: ${fp.uncacheable}`, record: null }
  if (ttlMsOf(planned.def) === 0) return { ...base, decision: "rerun", reasonCode: "volatile", reason: "check is volatile (ttl 0): its pass is never reused", record: null }
  const pass = env.ledger.findPass(fp.fingerprint, env.now(), ttlMsOf(planned.def))
  if (pass) {
    let reason = `inputs unchanged since ${minutesAgo(env, pass.startedAt)} min ago (run ${pass.runId})`
    let code: ReasonCode = "cached"
    const changed = options.changedFiles ?? []
    if (changed.length) {
      const fed = changed.filter((f) => fp.files.has(f))
      if (!fed.length) { code = "cached-untouched"; reason = `${changed.length} changed file(s), none of them feeds this check; last pass ${minutesAgo(env, pass.startedAt)} min ago (run ${pass.runId})` }
    }
    return { ...base, decision: "cached", reasonCode: code, reason, record: pass }
  }
  const same = env.ledger.lastRunForFingerprint(fp.fingerprint)
  if (same && same.status !== "pass") {
    return { ...base, decision: "rerun", reasonCode: "last-failed", reason: `${same.status} on these very inputs ${minutesAgo(env, same.startedAt)} min ago (run ${same.runId}, log ${same.evidence}); fix something before re-running`, record: same }
  }
  const last = env.ledger.lastRun(planned.id)
  if (!last) return { ...base, decision: "rerun", reasonCode: "no-run", reason: "no run recorded for this check", record: null }
  const changed = diffManifest(env.ledger.manifest(planned.id), fp.files)
  if (changed.length) return { ...base, changedInputs: changed, decision: "rerun", reasonCode: "inputs-changed", reason: `${changed.length} input file(s) changed since the last run, first ${changed[0]}`, record: last }
  for (const [part, code] of [["toolchain", "toolchain"], ["env", "env"], ["images", "images"], ["command", "command"], ["cwd", "command"]] as const) {
    if (last.parts[part] !== fp.parts[part]) return { ...base, decision: "rerun", reasonCode: code, reason: part === "env" ? "an env value of this check changed" : `${part} changed since the last run`, record: last }
  }
  return { ...base, decision: "rerun", reasonCode: "no-run", reason: "no passing run on these inputs", record: last }
}

// ---- running --------------------------------------------------------------------------------------------------------

function makeRunId(env: VerifyEnv): string {
  return `${env.now().toString(36)}${randomBytes(3).toString("hex")}`
}

async function acquireSlot(env: VerifyEnv, planned: PlannedCheck): Promise<{ id: string | null; queuedMs: number }> {
  const mem = heavyMemMb(planned.def, DEFAULT_MEM_MB)
  if (mem === null || !env.slots) return { id: null, queuedMs: 0 }
  // The task already holds a heavy slot (it took one with heavy_slot before calling us): running under it, not waiting on it.
  const heldByTask = (): boolean => { try { return !!env.owner && slotSnapshot(env.slots!).held.some((v) => v.owner === env.owner && !v.label.startsWith("verify ")) } catch { return false } }
  if (heldByTask()) return { id: null, queuedMs: 0 }
  const startedAt = env.now()
  let view = enqueue(env.slots, { label: `verify ${planned.id}`, owner: env.owner, memMb: mem, pid: env.pid })
  while (view.state === "waiting") {
    if (env.signal?.aborted) { release(env.slots, view.id); throw new Error("aborted while waiting for a heavy slot") }
    if (env.now() - startedAt > SLOT_WAIT_MAX_MS) { release(env.slots, view.id); throw new Error("gave up waiting for a heavy slot (queue stayed full)") }
    await env.sleep(2_000)
    const next = poll(env.slots, view.id)
    view = next ?? enqueue(env.slots, { label: `verify ${planned.id}`, owner: env.owner, memMb: mem, pid: env.pid })
  }
  return { id: view.id, queuedMs: env.now() - startedAt }
}

async function executeOnce(env: VerifyEnv, planned: PlannedCheck, onSpawn?: (pgid: number) => void): Promise<ExecResult & { durationMs: number }> {
  const started = env.now()
  const result = await env.exec(planned.command, { cwd: join(env.root, planned.cwd === "." ? "" : planned.cwd), env: env.runEnv, timeoutMs: planned.def.timeout * 1000, signal: env.signal, onData: env.onData, onSpawn })
  return { ...result, durationMs: env.now() - started }
}

async function runAndRecord(env: VerifyEnv, planned: PlannedCheck, fp: Fingerprinted, runId: string, flakyHistory: number, onSpawn?: (pgid: number) => void): Promise<RecordLike> {
  const slot = await acquireSlot(env, planned)
  const startedAt = env.now()
  try {
    let attempts = 1
    let result = await executeOnce(env, planned, onSpawn)
    // A run the caller aborted says nothing about the code: no record (a "failed on these inputs" entry would block the next try), and waiters re-run it themselves.
    if (env.signal?.aborted) throw new Error("aborted")
    let status: RunStatus = result.timedOut ? "timeout" : result.exit === 0 ? "pass" : "fail"
    // A retry re-executes the command: only for plain checks that were asked to retry. Side-effecting ones (noCache, ad hoc, volatile) run once, so a failed deploy or migration is never repeated on its own.
    if (status === "fail" && planned.def.retry !== false && !planned.def.noCache && !planned.adhoc && flakyHistory < 2) {
      attempts = 2
      const second = await executeOnce(env, planned, onSpawn)
      if (env.signal?.aborted) throw new Error("aborted")
      if (second.exit === 0) { status = "flaky"; result = second } else result = { ...second, output: `${result.output}\n--- retry ---\n${second.output}`, durationMs: second.durationMs }
    }
    // The inputs may have moved while it ran: such a pass says nothing about the new state.
    let stale = false
    if (status === "pass" || status === "flaky") {
      try {
        const after = await fingerprintCheck(env, await snapshotTree(env.root, env.fp), planned)
        stale = after.fingerprint !== fp.fingerprint
      } catch { stale = true }
    }
    const secrets = env.secretValues.concat(Object.values(planned.extraEnv ?? {}))
    const output = redactText(clipTail(result.output, MAX_LOG_BYTES), secrets)
    mkdirSync(env.logDir, { recursive: true, mode: 0o700 })
    const evidence = join(env.logDir, `${runId}.log`)
    const parsed = parseCommand(planned.command, env.root)
    const header = `$ ${redactText(parsed.command, secrets)}\n# check ${planned.id}  cwd ${planned.cwd}  status ${status}  exit ${result.exit}  ${attempts} attempt(s)  ${new Date(startedAt).toISOString()}\n\n`
    writeFileSync(evidence, header + output, { mode: 0o600 })
    const record: RunRecord = {
      type: "run", v: 1, runId, checkId: planned.id, fingerprint: fp.fingerprint, commandHash: sha(parsed.command, 12),
      command: redactText(parsed.command, secrets).slice(0, 300), cwd: planned.cwd, status, exit: result.exit,
      startedAt, durationMs: result.durationMs, queuedMs: slot.queuedMs, owner: env.owner, branch: env.branch, worktree: env.root,
      headCommit: fp.head ?? "", inputCount: fp.files.size, parts: fp.parts, envNames: fp.envNames, evidence,
      ...(stale ? { stale: true } : {}), ...(planned.def.noCache ? { uncacheable: "noCache" } : fp.uncacheable ? { uncacheable: fp.uncacheable } : {}),
      attempts, waiters: 0, cacheHits: 0, savedMs: 0, tokensSavedEst: 0,
      ...(status !== "pass" ? { tail: lastLines(output, FAIL_TAIL_LINES) } : {}),
    }
    env.ledger.appendRun(record)
    // the file list that explains "what changed" is kept for defined checks only; one per ad-hoc command would grow without bound
    if (!planned.adhoc) env.ledger.writeManifest(planned.id, fp.files)
    return { record, tail: status === "pass" ? "" : lastLines(output, FAIL_TAIL_LINES) }
  } finally {
    if (slot.id && env.slots) release(env.slots, slot.id)
  }
}

export interface Marker { pid: number; startTicks: number; runId: string; startedAt: number; timeoutSec: number; checkId?: string; command?: string; /** The command's process group and its start time, to stop an orphan after a server restart. */ pgid?: number; pgidTicks?: number }

function markerPath(env: VerifyEnv, fp: string): string { return join(env.ledger.dir, "inflight", `${fp.slice(0, 24)}.json`) }

export function readMarker(path: string): Marker | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as Marker } catch { return null }
}

/** Create the marker complete or not at all: write a temp file, then hard-link it into place (fails when one exists). */
function createMarker(path: string, marker: Marker): boolean {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(marker), { mode: 0o600 })
    linkSync(tmp, path)
    return true
  } catch { return false } finally { try { unlinkSync(tmp) } catch { /* gone */ } }
}

/** Delete the marker only if it still belongs to `runId`: it is renamed away first, so a fresh marker of someone else is never removed. */
function removeMarkerIf(path: string, runId: string): boolean {
  const grave = `${path}.${randomBytes(4).toString("hex")}.del`
  try { renameSync(path, grave) } catch { return false }
  const taken = readMarker(grave)
  if (taken?.runId === runId) { try { unlinkSync(grave) } catch { /* gone */ } return true }
  try { linkSync(grave, path) } catch { /* the slot was taken meanwhile: the marker we took is superseded */ }
  try { unlinkSync(grave) } catch { /* gone */ }
  return false
}

/** A marker file nobody can read (cannot be partial any more): removed once it is clearly old. */
function removeUnreadable(path: string, now: number): void {
  try { if (now - statSync(path).mtimeMs > 10_000) { const grave = `${path}.${randomBytes(4).toString("hex")}.del`; renameSync(path, grave); unlinkSync(grave) } } catch { /* raced */ }
}

function setPgid(path: string, runId: string, pgid: number): void {
  const marker = readMarker(path)
  if (!marker || marker.runId !== runId) return
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ ...marker, pgid, pgidTicks: startTicksOf(pgid) }), { mode: 0o600 })
    if (readMarker(path)?.runId === runId) renameSync(tmp, path)
  } catch { /* bookkeeping only */ } finally { try { unlinkSync(tmp) } catch { /* renamed or gone */ } }
}

/** The owner died but its command may still run (a server restart): stop that process group before a second copy starts on the same ports. */
function stopOrphan(marker: Marker): void {
  if (!marker.pgid || !marker.pgidTicks || !pidAlive(marker.pgid, marker.pgidTicks)) return
  try { process.kill(-marker.pgid, "SIGTERM"); setTimeout(() => { try { process.kill(-marker.pgid!, "SIGKILL") } catch { /* gone */ } }, 3_000).unref() } catch { /* gone */ }
}

/** Run with dedupe: the first caller with a fingerprint runs; identical callers (this process or another) wait for it. */
async function runDeduped(env: VerifyEnv, planned: PlannedCheck, fp: Fingerprinted): Promise<{ result: RecordLike; deduped: boolean }> {
  const key = `${env.ledger.dir}|${fp.fingerprint}`
  const path = markerPath(env, fp.fingerprint)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const limit = env.now() + (planned.def.timeout * 1000 + (env.waitSlackMs ?? 120_000)) * 2
  for (;;) {
    const local = localInflight.get(key)
    if (local) {
      try { return { result: await local, deduped: true } } catch {
        // The owner's own run failed (it was aborted, or never got a slot): that is not this caller's failure. Run it here.
        if (env.signal?.aborted) throw new Error("aborted while waiting for an identical run")
        if (localInflight.get(key) === local) localInflight.delete(key)
        continue
      }
    }
    const runId = makeRunId(env)
    const marker: Marker = { pid: env.pid, startTicks: startTicksOf(env.pid), runId, startedAt: env.now(), timeoutSec: planned.def.timeout, checkId: planned.id, command: redactText(parseCommand(planned.command, env.root).command, env.secretValues).slice(0, 200) }
    if (createMarker(path, marker)) {
      const promise = runAndRecord(env, planned, fp, runId, env.ledger.flakyCount(planned.id, env.now()), (pgid) => setPgid(path, runId, pgid))
      localInflight.set(key, promise)
      promise.catch(() => { /* surfaced to the owner below; waiters retry */ })
      try { return { result: await promise, deduped: false } } finally { if (localInflight.get(key) === promise) localInflight.delete(key); removeMarkerIf(path, runId) }
    }
    const other = readMarker(path)
    if (!other) { removeUnreadable(path, env.now()); await env.sleep(50); if (env.now() >= limit) throw new Error("timed out waiting for an identical run"); continue }
    const expired = env.now() - other.startedAt > (other.timeoutSec * 1000 + (env.waitSlackMs ?? 120_000)) * 2
    if (!pidAlive(other.pid, other.startTicks) || expired) { stopOrphan(other); removeMarkerIf(path, other.runId); continue }
    while (existsSync(path) && readMarker(path)?.runId === other.runId && env.now() < limit) {
      if (env.signal?.aborted) throw new Error("aborted while waiting for an identical run")
      await env.sleep(500)
      const live = readMarker(path)
      if (live && !pidAlive(live.pid, live.startTicks)) break
    }
    env.ledger.refresh()
    const record = env.ledger.byRunId(other.runId)
    if (record) return { result: { record, tail: record.tail ?? "" }, deduped: true }
    // no record: the owner was aborted, or died, or is still running and our patience ran out
    const live = readMarker(path)
    if (live && live.runId === other.runId) {
      if (pidAlive(live.pid, live.startTicks)) { if (env.now() >= limit) throw new Error("timed out waiting for an identical run"); continue }
      stopOrphan(live)
      removeMarkerIf(path, live.runId)
    }
    if (env.now() >= limit) throw new Error("timed out waiting for an identical run")
  }
}

function resultFrom(env: VerifyEnv, planned: PlannedCheck, fp: Fingerprinted, record: RunRecord, extra: Partial<CheckResult>): CheckResult {
  const flaky = record.status === "flaky"
  return {
    id: planned.id, decision: "ran", status: record.status, reasonCode: "ran", reason: "ran", runId: record.runId, evidence: record.evidence,
    durationMs: record.durationMs, queuedMs: record.queuedMs, ageMinutes: minutesAgo(env, record.startedAt), exit: record.exit,
    ...(flaky ? { flaky: true } : {}), changedInputs: [], command: record.command, adhoc: planned.adhoc, fingerprint: fp.fingerprint, notes: fp.notes, ...(planned.scoped ? { scoped: planned.scoped } : {}), ...extra,
  }
}

export interface RunOptions { force?: boolean; explainOnly?: boolean; changedFiles?: string[]; snapshot?: TreeSnapshot; graph?: () => Promise<ImportGraph> }

export async function runCheck(env: VerifyEnv, planned: PlannedCheck, options: RunOptions = {}): Promise<CheckResult> {
  const snapshot = options.snapshot ?? await snapshotTree(env.root, env.fp)
  const fp = await fingerprintCheck(env, snapshot, planned, options.graph)
  fp.head = snapshot.head ?? ""
  const why = explain(env, planned, fp, { force: options.force, changedFiles: options.changedFiles })
  if (why.decision === "cached" && why.record) {
    const record = why.record
    if (options.explainOnly) return resultFrom(env, planned, fp, record, { decision: "cached", reasonCode: why.reasonCode, reason: why.reason })
    env.ledger.appendHit({ type: "hit", at: env.now(), checkId: planned.id, runId: record.runId, fingerprint: fp.fingerprint, savedMs: record.durationMs, tokensEst: tokensSaved(record.durationMs), owner: env.owner, kind: "cache" })
    return resultFrom(env, planned, fp, record, { decision: "cached", reasonCode: why.reasonCode, reason: why.reason })
  }
  if (options.explainOnly) {
    const rec = why.record
    return {
      id: planned.id, decision: "rerun", status: rec?.status ?? "skipped", reasonCode: why.reasonCode, reason: why.reason, runId: rec?.runId ?? null, evidence: rec?.evidence ?? null,
      durationMs: rec?.durationMs ?? 0, queuedMs: 0, ageMinutes: rec ? minutesAgo(env, rec.startedAt) : 0, exit: rec?.exit ?? null, changedInputs: why.changedInputs.slice(0, 5),
      command: planned.command, adhoc: planned.adhoc, fingerprint: fp.fingerprint, notes: fp.notes, ...(planned.scoped ? { scoped: planned.scoped } : {}),
    }
  }
  const { result, deduped } = await runDeduped(env, planned, fp)
  const record = result.record
  if (deduped) {
    env.ledger.appendHit({ type: "hit", at: env.now(), checkId: planned.id, runId: record.runId, fingerprint: fp.fingerprint, savedMs: record.durationMs, tokensEst: tokensSaved(record.durationMs), owner: env.owner, kind: "dedupe" })
    return resultFrom(env, planned, fp, record, { decision: "deduped", reasonCode: "deduped", reason: `an identical run was already in flight (run ${record.runId}); waited for it instead of starting another`, tail: result.tail || undefined, changedInputs: why.changedInputs.slice(0, 5) })
  }
  return resultFrom(env, planned, fp, record, { decision: "ran", reasonCode: why.reasonCode === "last-failed" || why.reasonCode === "forced" || why.reasonCode === "no-cache" || why.reasonCode === "uncacheable" ? why.reasonCode : "ran", reason: why.reasonCode === "ran" ? "ran" : `ran: ${why.reason}`, tail: result.tail || undefined, changedInputs: why.changedInputs.slice(0, 5) })
}

/** Run several checks: `needs` order, at most MAX_PARALLEL at once; a check whose need did not pass is skipped. */
export async function runChecks(env: VerifyEnv, planned: PlannedCheck[], options: RunOptions = {}): Promise<CheckResult[]> {
  const snapshot = options.snapshot ?? await snapshotTree(env.root, env.fp)
  let graphPromise: Promise<ImportGraph> | null = null
  const graph = () => (graphPromise ??= buildImportGraph(env.root, snapshot.blobs, { now: env.now }))
  const byId = new Map(planned.map((p) => [p.id, p]))
  const results = new Map<string, Promise<CheckResult>>()
  let running = 0
  const waiters: Array<() => void> = []
  const slot = async <T>(job: () => Promise<T>): Promise<T> => {
    while (running >= MAX_PARALLEL) await new Promise<void>((resolve) => waiters.push(resolve))
    running += 1
    try { return await job() } finally { running -= 1; waiters.shift()?.() }
  }
  const one = (p: PlannedCheck, trail: string[]): Promise<CheckResult> => {
    const have = results.get(p.id)
    if (have) return have
    const promise = (async () => {
      for (const need of p.def.needs) {
        const dep = byId.get(need)
        if (!dep || trail.includes(need)) continue
        const done = await one(dep, [...trail, p.id])
        if (done.status !== "pass" && done.status !== "flaky") {
          return { id: p.id, decision: "skip", status: "skipped", reasonCode: "needs-failed", reason: `needs ${need}, which is ${done.status}`, runId: null, evidence: null, durationMs: 0, queuedMs: 0, ageMinutes: 0, exit: null, changedInputs: [], command: p.command, adhoc: p.adhoc, fingerprint: "", notes: [] } satisfies CheckResult
        }
      }
      return slot(() => runCheck(env, p, { ...options, snapshot, graph }))
    })()
    results.set(p.id, promise)
    return promise
  }
  return Promise.all(planned.map((p) => one(p, [])))
}

/** Leftover markers of dead processes are harmless (they are checked on use); this only tidies the folder. */
export function sweepInflight(env: Pick<VerifyEnv, "ledger" | "now">): void {
  const dir = join(env.ledger.dir, "inflight")
  try {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const marker = readMarker(path)
      if ((!marker || !pidAlive(marker.pid, marker.startTicks)) && env.now() - statSync(path).mtimeMs > 60_000) rmSync(path, { force: true })
    }
  } catch { /* none */ }
}
