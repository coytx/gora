/**
 * The verify service: plans what a call asks for (named checks, everything a diff touches, an ad-hoc command), runs it
 * through the runner and answers compactly. Shared by the `verify` tool (all engines), the `gora-verify` shell command
 * and the UI router.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, readdirSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { z } from "zod"
import { isExternalCommand, parseCommand, sha } from "./command"
import { realFingerprintDeps, snapshotTree, type FingerprintDeps, type TreeSnapshot } from "./fingerprint"
import { buildImportGraph } from "./import-graph"
import { ledgerDirFor, openLedger, type Ledger, type RunRecord } from "./ledger"
import { fingerprintCheck, runChecks, sweepInflight, type CheckResult, type ExecFn, type PlannedCheck, type VerifyEnv, realExec } from "./runner"
import { CHECKS_FILE, loadChecks, ttlMsOf, type CheckDef } from "./schema"
import { changedFiles, scopeTests } from "./select"
import { suggestChecks } from "./suggest"
import { createSlotDeps, type SlotDeps } from "../server-resources/slots"

export const VERIFY_TOOL_NAME = "verify"

export const verifyInputSchema = z.object({
  action: z.enum(["run", "status", "suggest", "invalidate"]).optional(),
  checks: z.array(z.string().max(80)).max(50).optional(),
  affected: z.boolean().optional(),
  command: z.string().max(4_000).optional(),
  base: z.string().max(200).optional(),
  force: z.boolean().optional(),
  explainOnly: z.boolean().optional(),
}).strict()
export type VerifyInput = z.infer<typeof verifyInputSchema>

export const verifyToolDefinition = {
  description:
    "Run the project's checks (typecheck, unit tests, e2e, build, docker gates) through a cache: a check whose inputs did not change since its last PASS is NOT run again, you get that result with the evidence log instead. Use it for every check instead of running the command yourself, and do not re-run a check without changing its inputs. checks: ids from .gora/checks.yaml; affected: true: every check, answered cached or re-run by what the diff touches (explainOnly: true only says what it would do, runs nothing); command: an ad-hoc shell command (cached too; the cd prefix and env assignments in it become folder and env, values are only hashed). A failure is never cached; a flaky pass (failed once, passed on the automatic retry) is reported as flaky. force: true runs it anyway once. Results say `scoped: {ran, total}` when a tests check ran only the test files a diff can reach: cite that, never report it as the whole suite. Re-run (force: true) when you changed anything a check could read that is not under its declared inputs, and once before you report the work done. action status: last result per check and the saved time; suggest: a draft .gora/checks.yaml for this project (commit it); invalidate: forget cached passes (checks: ids, or all). Cite the evidence path and decision (cached/ran) in your report instead of retelling logs. In a shell the same is `gora-verify run -- <command>`.",
  schema: verifyInputSchema,
}

export interface VerifyScope {
  /** The folder the call is about: a task's worktree. */
  cwd: string
  chatId: string
  projectId: string | null
  profileRoot: string
  /** Where evidence logs go (the task's durable folder); default: the ledger's own folder. */
  logDir?: string
  /** Tests inject; production uses the real things. */
  fp?: FingerprintDeps
  exec?: ExecFn
  slots?: SlotDeps | null
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  runEnv?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

async function git(fp: FingerprintDeps, cwd: string, args: string[]): Promise<string | null> {
  try { return (await fp.git(cwd, args)).trim() } catch { return null }
}

const ENV_ALLOW = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TZ", "TMPDIR", "CI", "COLORTERM", "NO_COLOR", "FORCE_COLOR",
  "DOCKER_HOST", "DOCKER_CONFIG", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "GORA_PROFILE",
  "NVM_DIR", "PYENV_ROOT", "VIRTUAL_ENV", "PNPM_HOME", "BUN_INSTALL", "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOCACHE", "PLAYWRIGHT_BROWSERS_PATH"])
const SECRET_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|API[_-]?KEY|AUTH)/i

/**
 * The environment a check run by the SERVER (the `verify` tool, the Re-run button) gets: a short allowlist, never the
 * server's own environment. Names an operator lists in GORA_VERIFY_PASS_ENV are added. A command that needs more (a
 * database url, a port) runs in the agent's own shell with `gora-verify`, which keeps the agent's real environment.
 */
export function sanitizedRunEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const extra = new Set((source.GORA_VERIFY_PASS_ENV ?? "").split(",").map((n) => n.trim()).filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)))
  const out: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (extra.has(name) || ((ENV_ALLOW.has(name) || /^LC_[A-Z_]+$/.test(name)) && !SECRET_NAME.test(name))) out[name] = value
  }
  return out
}

/** One argument for `bash -c`: single quotes with every embedded quote closed and reopened; nothing inside is ever expanded. */
export const shQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

export interface RepoInfo { root: string; key: string; branch: string; common: string }

/** The worktree root and the repository key (shared by every worktree of the repository). */
export async function repoInfo(cwd: string, fp: FingerprintDeps = realFingerprintDeps()): Promise<RepoInfo | null> {
  const top = await git(fp, cwd, ["rev-parse", "--show-toplevel"])
  if (!top) return null
  const commonRaw = (await git(fp, cwd, ["rev-parse", "--git-common-dir"])) ?? ".git"
  let common = isAbsolute(commonRaw) ? commonRaw : join(cwd, commonRaw)
  try { common = realpathSync(common) } catch { /* keep */ }
  const branch = (await git(fp, cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) ?? ""
  return { root: top, key: createHash("sha1").update(common).digest("hex").slice(0, 12), branch, common }
}

export async function createEnv(scope: VerifyScope): Promise<{ env: VerifyEnv; info: RepoInfo; checks: ReturnType<typeof loadChecks> } | { error: string }> {
  const runEnv = scope.runEnv ?? sanitizedRunEnv()
  const fp = scope.fp ?? realFingerprintDeps(runEnv)
  const info = await repoInfo(scope.cwd, fp)
  if (!info) return { error: "This folder is not inside a git repository; verify needs git to fingerprint the inputs. Run the command directly." }
  const dir = ledgerDirFor(scope.profileRoot, info.key)
  const ledger = openLedger(dir, scope.now)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const meta = join(dir, "meta.json")
    let prev: { projectIds?: string[] } = {}
    try { prev = JSON.parse(readFileSync(meta, "utf8")) as typeof prev } catch { /* new */ }
    const ids = new Set(prev.projectIds ?? [])
    if (scope.projectId && !ids.has(scope.projectId)) { ids.add(scope.projectId); writeFileSync(meta, JSON.stringify({ projectIds: [...ids], repo: info.common, updatedAt: Date.now() }), { mode: 0o600 }) }
  } catch { /* meta is for the UI only */ }
  const loaded = loadChecks(info.root)
  const secretValues: string[] = []
  for (const check of loaded?.file.checks ?? []) for (const name of check.env) { const v = runEnv[name]; if (v && v.length >= 4) secretValues.push(v) }
  const env: VerifyEnv = {
    root: info.root, ledger, owner: scope.chatId, branch: info.branch,
    logDir: scope.logDir ?? join(dir, "logs"), slots: scope.slots === undefined ? createSlotDeps() : scope.slots,
    fp, exec: scope.exec ?? realExec, now: scope.now ?? Date.now, sleep: scope.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    runEnv, secretValues, toolchain: loaded?.file.toolchain ?? [], signal: scope.signal, pid: process.pid,
  }
  return { env, info, checks: loaded }
}

const PLAIN = { inputs: [] as string[], env: [] as string[], images: [] as string[], timeout: 900, deps: "none" as const, noCache: false, retry: false, needs: [] as string[] }

/** An ad-hoc command as a planned check; one that equals a defined check's command becomes that check. */
export function planAdhoc(env: VerifyEnv, command: string, defs: CheckDef[], toolCwd: string): PlannedCheck {
  const parsed = parseCommand(command, env.root)
  const rootOf = (abs: string) => { const rel = relative(env.root, abs); return rel.startsWith("..") ? "." : rel || "." }
  const cwd = parsed.cwd ?? rootOf(toolCwd)
  const norm = (c: string) => c.trim().replace(/\s+/g, " ")
  // The runner starts the command in `cwd`, so a cd into the repository is dropped from what runs; env assignments stay
  // (as `export K=v;` text, so `$PATH` expands in the shell). A cd outside the repository is kept as typed.
  const outside = !!parsed.cwd && isAbsolute(parsed.cwd)
  const runText = (body: string) => (outside ? command : `${parsed.envPrefix}${body}`)
  const defined = defs.find((d) => norm(d.command) === norm(parsed.command) && (d.cwd ?? ".").replace(/^\.\//, "") === cwd)
  if (defined) return { ...planDefined(defined, parsed.env), command: runText(defined.command) }
  const external = isExternalCommand(parsed.command)
  return {
    id: `adhoc:${sha(`${cwd}\n${parsed.command}`, 8)}`, command: runText(parsed.command), cwd: isAbsolute(cwd) ? "." : cwd, adhoc: true, extraEnv: parsed.env,
    // docker, databases, the network and deploys change or read state the fingerprint cannot see: such a command always runs
    def: external ? { ...PLAIN, noCache: true } : PLAIN,
  }
}

export function planDefined(def: CheckDef, extraEnv?: Record<string, string>): PlannedCheck {
  return { id: def.id, command: def.command, def, cwd: def.cwd?.replace(/^\.\//, "").replace(/\/$/, "") || ".", adhoc: false, extraEnv }
}

export interface CompactResult {
  id: string; decision: string; status: string; durationMs: number; reason: string; evidence: string | null; runId: string | null
  ageMinutes: number; flaky?: boolean; adhoc?: boolean; changedInputs?: string[]; tail?: string; notes?: string[]; command?: string
  reasonCode: string
  /** A tests check that ran only part of the suite. */
  scoped?: { ran: number; total: number }
}

export function compact(result: CheckResult): CompactResult {
  const failed = result.status === "fail" || result.status === "timeout" || result.status === "error"
  return {
    id: result.id, decision: result.decision, status: result.status, durationMs: result.durationMs, reason: result.reason, reasonCode: result.reasonCode,
    evidence: result.evidence, runId: result.runId, ageMinutes: result.ageMinutes,
    ...(result.flaky ? { flaky: true } : {}), ...(result.adhoc ? { adhoc: true } : {}), ...(result.scoped ? { scoped: result.scoped } : {}),
    ...(result.changedInputs.length ? { changedInputs: result.changedInputs.slice(0, 5) } : {}),
    ...(failed && result.tail ? { tail: result.tail } : {}), ...(result.notes.length ? { notes: result.notes.slice(0, 4) } : {}),
  }
}

const mins = (ms: number) => Math.round(ms / 60_000 * 10) / 10

function savedBlock(ledger: Ledger) {
  const s = ledger.stats()
  return { minutes: mins(s.savedMs), tokensEst: s.tokensEst, hits: s.hits, hitRatePct: Math.round(s.hitRate * 100) }
}

export async function executeVerify(raw: unknown, scope: VerifyScope): Promise<Record<string, unknown>> {
  const input = verifyInputSchema.parse(raw ?? {})
  const made = await createEnv(scope)
  if ("error" in made) {
    // Outside git there is nothing to fingerprint, so nothing is cached, but a plain command still runs.
    if ((input.action ?? "run") !== "run" || !input.command) return { ok: false, error: made.error }
    const run = await (scope.exec ?? realExec)(input.command, { cwd: scope.cwd, env: scope.runEnv ?? sanitizedRunEnv(), timeoutMs: 900_000, signal: scope.signal })
    const output = run.output.length > 8000 ? `…${run.output.slice(-8000)}` : run.output
    return { ok: run.exit === 0, uncached: true, note: "Not a git repository: the command ran directly and nothing was cached.", exitCode: run.exit, timedOut: run.timedOut, output }
  }
  const { env, checks } = made
  const defs = checks?.file.checks ?? []
  const warnings = checks?.warnings ?? []
  const action = input.action ?? "run"

  if (action === "suggest") {
    if (checks && defs.length) return { ok: true, existing: CHECKS_FILE, checks: defs.map((d) => d.id), note: "The project already has checks; edit that file instead.", warnings }
    const s = suggestChecks(env.root)
    return { ok: true, detected: s.detected, file: CHECKS_FILE, yaml: s.yaml, note: "A draft: review inputs, env names and images, save it as .gora/checks.yaml and commit it in one commit. Checks that start containers or talk to a database need images/env listed or noCache: true." }
  }

  if (action === "invalidate") {
    const unknown = (input.checks ?? []).filter((id) => !defs.some((d) => d.id === id) && !id.startsWith("adhoc:"))
    env.ledger.invalidate(input.checks ?? [])
    return { ok: true, invalidated: input.checks?.length ? input.checks : "all", ...(unknown.length ? { unknown } : {}) }
  }

  if (action === "status") {
    const ids = [...new Set([...defs.map((d) => d.id), ...env.ledger.runs({ limit: 200 }).map((r) => r.checkId)])]
    const rows = ids.map((id) => {
      const last = env.ledger.lastRun(id)
      return { id, defined: defs.some((d) => d.id === id), status: last?.status ?? "never run", ageMinutes: last ? Math.round((env.now() - last.startedAt) / 60_000) : null, durationMs: last?.durationMs ?? null, runId: last?.runId ?? null, evidence: last?.evidence ?? null, flaky7d: env.ledger.flakyCount(id, env.now()) }
    }).slice(0, 60)
    return { ok: true, checksFile: defs.length ? CHECKS_FILE : null, checks: rows, saved: savedBlock(env.ledger), warnings }
  }

  // ---- run -------------------------------------------------------------------------------------------------------
  const planned: PlannedCheck[] = []
  if (input.checks?.length) {
    const missing = input.checks.filter((id) => !defs.some((d) => d.id === id))
    if (missing.length) return { ok: false, error: `Unknown check(s): ${missing.join(", ")}. Defined: ${defs.map((d) => d.id).join(", ") || "none (no .gora/checks.yaml; use action suggest, or pass command)"}.` }
    for (const id of input.checks) planned.push(planDefined(defs.find((d) => d.id === id)!))
  }
  if (input.affected) for (const def of defs) if (!planned.some((p) => p.id === def.id)) planned.push(planDefined(def))
  if (input.command) planned.push(planAdhoc(env, input.command, defs, scope.cwd))
  if (!planned.length) return { ok: false, error: input.affected ? "affected: true needs .gora/checks.yaml (action suggest drafts one); or pass command." : "Say what to verify: checks (ids), affected: true, or command." }

  const snapshot = await snapshotTree(env.root, env.fp)
  const diffMode = input.affected || !!input.base
  const changed = diffMode ? await changedFiles(env.root, snapshot, env.fp, input.base) : null
  const skipped: CompactResult[] = []
  let graphPromise: Promise<import("./import-graph").ImportGraph> | null = null
  const graph = () => (graphPromise ??= buildImportGraph(env.root, snapshot.blobs, { now: env.now }))

  // `{files}` of a tests-scoped check: the affected test files, or empty (the whole command)
  const final: PlannedCheck[] = []
  for (const p of planned) {
    if (!p.adhoc && p.command.includes("{files}")) {
      const def = p.def as CheckDef
      const scoped = def.scope === "tests" ? scopeTests(def, snapshot, changed ? await graph() : null, changed) : { files: null, reason: "scope all: whole command" } as ReturnType<typeof scopeTests>
      if (scoped.none) { skipped.push({ id: p.id, decision: "skip", status: "skipped", durationMs: 0, reason: scoped.reason, reasonCode: "cached-untouched", evidence: null, runId: null, ageMinutes: 0 }); continue }
      // names go in single-quoted (nothing in them expands); a name with a control character is not passed at all: the whole command runs
      const odd = scoped.files?.some((f) => /[\u0000-\u001f\u007f]/.test(f))
      const names = scoped.files && !odd ? scoped.files : null
      final.push({ ...p, command: p.command.replace(/\{files\}/g, () => (names ? names.map(shQuote).join(" ") : "")), ...(names ? { scoped: { ran: names.length, total: scoped.total ?? names.length } } : {}) })
    } else final.push(p)
  }

  const results = await runChecks(env, final, { force: input.force, explainOnly: input.explainOnly, changedFiles: changed ?? undefined, snapshot, graph })
  sweepInflight(env)
  const all = [...results.map(compact), ...skipped]
  const bad = all.filter((r) => ["fail", "timeout", "error"].includes(r.status))
  const cached = all.filter((r) => r.decision === "cached").length
  const ran = all.filter((r) => r.decision === "ran" || r.decision === "deduped").length
  const flaky = all.filter((r) => r.status === "flaky")
  const scopedRuns = all.filter((r) => r.scoped)
  const out: Record<string, unknown> = {
    ok: true,
    // a check that failed once and passed on the retry is not a pass: it hides a race
    passed: input.explainOnly ? undefined : bad.length === 0 && flaky.length === 0 && all.every((r) => r.status === "pass" || r.status === "skipped"),
    summary: input.explainOnly
      ? `${all.filter((r) => r.decision === "cached").length} would be served from cache, ${all.filter((r) => r.decision === "rerun").length} need a run (nothing was run)`
      : `${cached} cached, ${ran} ran${bad.length ? `, ${bad.length} FAILED (${bad.map((b) => b.id).join(", ")})` : ""}${flaky.length ? `, ${flaky.length} FLAKY (${flaky.map((b) => b.id).join(", ")})` : ""}${scopedRuns.length ? `; scoped: ${scopedRuns.map((r) => `${r.id} ${r.scoped!.ran} of ${r.scoped!.total} test files`).join(", ")}` : ""}`,
    results: all,
    saved: savedBlock(env.ledger),
  }
  const adhocHint = results.filter((r) => r.adhoc).find((r) => env.ledger.runs({ checkId: r.id }).length + env.ledger.hits().filter((h) => h.checkId === r.id).length >= 3)
  if (adhocHint) out.hint = `This command was verified ${3}+ times as ad-hoc: add it to ${CHECKS_FILE} (action suggest drafts the file) to declare its inputs and get narrower, faster cache decisions.`
  const notes: string[] = [...warnings.slice(0, 5)]
  for (const r of flaky) notes.push(`${r.id}: failed once and passed on the retry (not cached); treat it as failing until it is stable`)
  for (const r of scopedRuns) notes.push(`${r.id}: ran ${r.scoped!.ran} of ${r.scoped!.total} test files (the ones the diff can reach), not the whole suite`)
  if (notes.length) out.warnings = notes
  return out
}

/**
 * Short view of the ledger for the orchestrator: one line per check, failed ones first. `verified` is decided by
 * fingerprinting the working tree NOW and asking the ledger for a pass on those very inputs (never by comparing HEAD),
 * so an uncommitted edit, a pass from another branch or an uncacheable pass cannot read as verified.
 */
export async function summarizeVerification(profileRoot: string, repoDir: string, now = Date.now(), fp?: FingerprintDeps): Promise<string> {
  const deps = fp ?? realFingerprintDeps(sanitizedRunEnv())
  const info = await repoInfo(repoDir, deps)
  if (!info) return ""
  const dir = ledgerDirFor(profileRoot, info.key)
  if (!existsSync(join(dir, "ledger.jsonl"))) return ""
  const ledger = openLedger(dir, () => now)
  const loaded = loadChecks(info.root)
  const defs = new Map((loaded?.file.checks ?? []).map((d) => [d.id, d]))
  const latest = new Map<string, RunRecord>()
  for (const r of [...ledger.runs({ limit: 400 })].reverse()) latest.set(r.checkId, r)
  if (!latest.size) return ""
  const hitsBy = new Map<string, number>()
  for (const h of ledger.hits()) hitsBy.set(h.checkId, (hitsBy.get(h.checkId) ?? 0) + 1)
  const rows = [...latest.values()].sort((a, b) => b.startedAt - a.startedAt)
  let snapshot: TreeSnapshot | null = null
  try { snapshot = await snapshotTree(info.root, deps) } catch { /* no tree: nothing can be called verified */ }
  const view = { root: info.root, fp: deps, now: () => now, toolchain: loaded?.file.toolchain ?? [], ledger } as unknown as VerifyEnv
  const state = new Map<string, string>()
  for (const r of rows) {
    if (r.status !== "pass") { state.set(r.checkId, r.status); continue }
    const def = defs.get(r.checkId)
    if (r.stale) state.set(r.checkId, "stale")
    else if (r.uncacheable || !def || def.noCache || ttlMsOf(def) === 0 || !snapshot) state.set(r.checkId, r.uncacheable || def?.noCache ? "passed, never reusable (re-run it)" : "passed, not re-checkable here (call verify explainOnly)")
    else {
      try {
        const fresh = await fingerprintCheck(view, snapshot, planDefined(def))
        state.set(r.checkId, ledger.findPass(fresh.fingerprint, now, ttlMsOf(def)) ? "verified" : "stale (inputs changed)")
      } catch { state.set(r.checkId, "stale") }
    }
  }
  const age = (r: RunRecord) => { const m = Math.round((now - r.startedAt) / 60_000); return m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago` }
  const line = (r: RunRecord) =>
    `- ${r.checkId.startsWith("adhoc:") ? `${r.command.slice(0, 60)} [${r.checkId}]` : r.checkId} · ${state.get(r.checkId)} · ${age(r)} · on ${r.headCommit.slice(0, 7) || "?"} · hits ${hitsBy.get(r.checkId) ?? 0}${r.status !== "pass" ? ` · log ${r.evidence}` : ""}`
  const bad = rows.filter((r) => r.status !== "pass")
  const good = rows.filter((r) => r.status === "pass").slice(0, 12 - Math.min(bad.length, 6))
  const s = ledger.stats(now)
  return [
    `# Verification ledger (checks run through \`verify\`)`,
    `verified = the ledger holds a pass for the exact files this check reads right now (checked just now, not by HEAD): no re-run needed. stale = inputs changed or the pass can not be reused: call \`verify\` with affected:true, explainOnly:true to see what needs a run, then re-run only that. failed = fix first; its log is the evidence. Before you report work as done, run its gate once with force:true.`,
    ...bad.slice(0, 6).map(line), ...good.map(line),
    `Saved so far: about ${Math.round(s.savedMs / 60_000)} min and ~${s.tokensEst} tokens (estimate), ${Math.round(s.hitRate * 100)}% of check requests served from the ledger.`,
  ].join("\n")
}

export { verifyInputSchema as schema }
export const listLedgerDirs = (profileRoot: string): string[] => {
  try { return readdirSync(join(profileRoot, "verify")).map((n) => join(profileRoot, "verify", n)).filter((p) => existsSync(join(p, "ledger.jsonl"))) } catch { return [] }
}
