/** What the «Проверки» view shows: one row per check, the saved time, recent runs. Read-only over the ledger. */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { openLedger, type RunRecord } from "./ledger"
import { readMarker } from "./runner"
import { pidAlive } from "../server-resources/slots"
import { loadChecks, CHECKS_FILE } from "./schema"
import { listLedgerDirs, repoInfo } from "./service"
import { realFingerprintDeps } from "./fingerprint"

export type RowStatus = "pass" | "fail" | "flaky" | "stale" | "running" | "timeout" | "never"

export interface OverviewRow {
  id: string
  adhoc: boolean
  defined: boolean
  command: string
  status: RowStatus
  lastRunAt: number | null
  durationMs: number | null
  runId: string | null
  evidence: string | null
  hits: number
  savedMs: number
  flaky7d: number
  branch: string
  owner: string
  inputCount: number
  history: Array<{ runId: string; status: string; at: number; durationMs: number; branch: string; owner: string }>
  reasonHint: string | null
}

export interface Overview {
  hasChecksFile: boolean
  warnings: string[]
  rows: OverviewRow[]
  stats: { hits: number; savedMs: number; tokensEst: number; hitRatePct: number }
  branches: string[]
  owners: string[]
}

/** Ledger folders that belong to a project: by the project ids a task of it recorded, plus the repository of its path. */
export async function ledgerDirsForProject(profileRoot: string, projectId: string, projectPath: string | null): Promise<string[]> {
  const out = new Set<string>()
  for (const dir of listLedgerDirs(profileRoot)) {
    try { if ((JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { projectIds?: string[] }).projectIds?.includes(projectId)) out.add(dir) } catch { /* no meta */ }
  }
  if (projectPath && existsSync(projectPath)) {
    const info = await repoInfo(projectPath)
    if (info) { const dir = join(profileRoot, "verify", info.key); if (existsSync(join(dir, "ledger.jsonl"))) out.add(dir) }
  }
  return [...out]
}

export async function buildOverview(profileRoot: string, projectId: string, projectPath: string | null, now = Date.now()): Promise<Overview> {
  const dirs = await ledgerDirsForProject(profileRoot, projectId, projectPath)
  const fp = realFingerprintDeps()
  const head = projectPath && existsSync(projectPath) ? await fp.git(projectPath, ["rev-parse", "HEAD"]).then((out) => out.trim(), () => "") : ""
  const info = projectPath && existsSync(projectPath) ? await repoInfo(projectPath) : null
  const loaded = info ? loadChecks(info.root) : null
  const defs = new Map((loaded?.file.checks ?? []).map((c) => [c.id, c]))
  const byId = new Map<string, OverviewRow>()
  const hitsAll = { hits: 0, savedMs: 0, tokensEst: 0, executed: 0 }
  const branches = new Set<string>()
  const owners = new Set<string>()
  const running = new Map<string, string>()
  for (const dir of dirs) {
    const ledger = openLedger(dir, () => now)
    const stats = ledger.stats(now)
    hitsAll.hits += stats.hits; hitsAll.savedMs += stats.savedMs; hitsAll.tokensEst += stats.tokensEst; hitsAll.executed += stats.runs
    const hitsBy = new Map<string, { n: number; ms: number }>()
    for (const h of ledger.hits()) { const cur = hitsBy.get(h.checkId) ?? { n: 0, ms: 0 }; cur.n += 1; cur.ms += h.savedMs; hitsBy.set(h.checkId, cur) }
    try {
      for (const name of readdirSync(join(dir, "inflight"))) {
        const marker = readMarker(join(dir, "inflight", name))
        if (marker?.checkId && pidAlive(marker.pid, marker.startTicks)) running.set(marker.checkId, marker.command ?? "")
      }
    } catch { /* none */ }
    const latest = new Map<string, RunRecord>()
    for (const r of [...ledger.runs({ limit: 600 })].reverse()) { latest.set(r.checkId, r); branches.add(r.branch); if (r.owner) owners.add(r.owner) }
    for (const [id, r] of latest) {
      const prev = byId.get(id)
      if (prev && (prev.lastRunAt ?? 0) >= r.startedAt) continue
      const state: RowStatus = r.status === "pass" ? (r.stale || (head && r.headCommit !== head) ? "stale" : "pass") : r.status === "flaky" ? "flaky" : r.status === "timeout" ? "timeout" : "fail"
      const hit = hitsBy.get(id)
      byId.set(id, {
        id, adhoc: id.startsWith("adhoc:"), defined: defs.has(id), command: r.command, status: state, lastRunAt: r.startedAt, durationMs: r.durationMs,
        runId: r.runId, evidence: r.evidence, hits: hit?.n ?? 0, savedMs: hit?.ms ?? 0, flaky7d: ledger.flakyCount(id, now), branch: r.branch, owner: r.owner, inputCount: r.inputCount,
        history: ledger.runs({ checkId: id, limit: 8 }).map((x) => ({ runId: x.runId, status: x.stale ? "stale" : x.status, at: x.startedAt, durationMs: x.durationMs, branch: x.branch, owner: x.owner })),
        reasonHint: r.status === "pass" ? null : r.tail?.split("\n").slice(-3).join("\n") ?? null,
      })
    }
  }
  for (const def of defs.values()) if (!byId.has(def.id)) byId.set(def.id, { id: def.id, adhoc: false, defined: true, command: def.command, status: "never", lastRunAt: null, durationMs: null, runId: null, evidence: null, hits: 0, savedMs: 0, flaky7d: 0, branch: "", owner: "", inputCount: 0, history: [], reasonHint: null })
  for (const [id, command] of running) {
    const row = byId.get(id)
    if (row) row.status = "running"
    else byId.set(id, { id, adhoc: id.startsWith("adhoc:"), defined: defs.has(id), command, status: "running", lastRunAt: null, durationMs: null, runId: null, evidence: null, hits: 0, savedMs: 0, flaky7d: 0, branch: "", owner: "", inputCount: 0, history: [], reasonHint: null })
  }
  const order: Record<RowStatus, number> = { running: 0, fail: 1, timeout: 1, flaky: 2, stale: 3, pass: 4, never: 5 }
  const rows = [...byId.values()].sort((a, b) => order[a.status] - order[b.status] || (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0))
  const total = hitsAll.hits + hitsAll.executed
  return {
    hasChecksFile: !!loaded && loaded.file.checks.length > 0, warnings: loaded?.warnings ?? [], rows,
    stats: { hits: hitsAll.hits, savedMs: hitsAll.savedMs, tokensEst: hitsAll.tokensEst, hitRatePct: total ? Math.round((hitsAll.hits / total) * 100) : 0 },
    branches: [...branches].sort(), owners: [...owners].sort(),
  }
}

/** The tail of an evidence log, by run id (never an arbitrary path). */
export async function readEvidenceTail(profileRoot: string, projectId: string, projectPath: string | null, runId: string, lines = 160): Promise<string | null> {
  for (const dir of await ledgerDirsForProject(profileRoot, projectId, projectPath)) {
    const ledger = openLedger(dir)
    const rec = ledger.byRunId(runId)
    if (!rec) continue
    // the path is checked (a run log inside the profile, not a symlink, not a forged record's target) before it is read
    const path = ledger.evidencePath(rec)
    if (!path) return null
    try { return readFileSync(path, "utf8").replace(/\s+$/, "").split("\n").slice(-lines).join("\n") } catch { return null }
  }
  return null
}

export { CHECKS_FILE }
