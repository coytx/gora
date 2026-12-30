/** Runs the deterministic extractor on a root and stores the result; reconciles the items agents reported. Never throws. */
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import type { KvSqlite } from "../db/kv"
import type { CodeItem, CodeSnapshot, ReportedState } from "../../../shared/structure"
import { StructureExtractorUnavailable } from "./extract"
import type { extractProject, ProjectExtractOptions } from "./extract/project"
import { scanProject } from "../native/project-scan"
import { basename } from "node:path"
import { syncProjectScannerGaps } from "./scanner-gaps"
import { loadReported, pruneOverlays, saveLogic, saveReported, saveSnapshot } from "./kv-store"
import { verifyEvidence } from "./verify-evidence"
import { MAIN_BRANCH_ID, branchSource } from "../../../shared/project-branches"

export interface RefreshInput {
  projectId: string
  root: string
  projectPath: string
  chatId?: string
  /**
   * Read a branch of the project (a checkout other than the project's main one): `root` is that checkout's folder and the
   * snapshot is kept for the branch's own view. «main» (or none) is the project's main snapshot.
   */
  branch?: string
  now?: () => number
}

export interface RefreshDeps {
  sqlite?: KvSqlite
  extract?: typeof extractProject
  exists?: (root: string) => boolean
  /** Passed to the extractor (tests). */
  extractorOptions?: Partial<ProjectExtractOptions>
}

export type RefreshResult =
  | {
      ok: true
      source: string
      extractedAt: number
      counts: { endpoints: number; tables: number; services: number; queues: number; links: number; flows: number; apps: number; clientCalls: number }
      warnings: string[]
      truncated: boolean
      /** Stacks the extractor recognised ("hono", "drizzle"); empty means nothing was read exactly: report items instead. */
      stacks: string[]
      /** Keys of the project's own services when there are two or more; empty for a one-backend project. */
      units?: string[]
    }
  | { ok: false; code: "EXTRACTOR_UNAVAILABLE" | "FAILED"; error: string }

export async function refreshStructure(input: RefreshInput, deps: RefreshDeps = {}): Promise<RefreshResult> {
  try {
    const now = input.now ?? Date.now
    const asBranch = !!input.branch && input.branch !== MAIN_BRANCH_ID
    const main = !asBranch && resolve(input.root) === resolve(input.projectPath)
    if (!main && !asBranch && !input.chatId) return { ok: false, code: "FAILED", error: "a chat id is required to refresh a worktree" }
    const source = asBranch ? branchSource(input.branch) : main ? "main" : `wt:${input.chatId}`
    const extract = deps.extract ?? scanProject
    const result = await extract({ root: input.root, now, ...deps.extractorOptions })
    const extractedAt = now()
    const snapshot: CodeSnapshot = {
      v: 1, source, root: input.root, extractedAt, durationMs: result.durationMs, filesScanned: result.filesScanned,
      stacks: result.stacks, truncated: result.truncated, warnings: result.warnings, items: result.items,
      ...(result.units?.length ? { units: result.units } : {}),
      ...(result.units?.length && result.copies?.length ? { copies: result.copies.slice(0, 60) } : {}),
      ...(result.seenStacks?.length ? { seen: result.seenStacks.slice(0, 40) } : {}),
    }
    saveSnapshot(input.projectId, snapshot, deps.sqlite)
    // stage 2: the logic snapshot goes with the code snapshot (same source key, stale together); a failure never fails the refresh
    try {
      if (result.logic) saveLogic(input.projectId, { ...result.logic, source, extractedAt }, deps.sqlite)
    } catch (error) {
      result.warnings.push(`logic snapshot not saved: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300))
    }

    if (main) {
      const reported = loadReported(input.projectId, deps.sqlite)
      if (reported && reported.items.length > 0) {
        const have = new Set(result.items.map((i) => i.key))
        const kept: CodeItem[] = []
        for (const item of reported.items) {
          if (have.has(item.key)) continue
          const { ok } = await verifyEvidence(input.root, item.evidence)
          if (ok.length > 0) kept.push({ ...item, evidence: ok })
        }
        if (kept.length !== reported.items.length || kept.some((k, i) => k.evidence.length !== reported.items[i]?.evidence.length)) {
          const next: ReportedState = { v: 1, items: kept, updatedAt: extractedAt }
          saveReported(input.projectId, next, deps.sqlite)
        }
      }
    }
    if (main) syncProjectScannerGaps({ projectId: input.projectId, projectName: basename(input.projectPath), roots: [input.root], now: extractedAt }, deps.sqlite)
    pruneOverlays(input.projectId, extractedAt, deps.exists ?? ((root) => existsSync(root)), deps.sqlite)

    const count = (kind: CodeItem["kind"]) => result.items.filter((i) => i.kind === kind).length
    return {
      ok: true, source, extractedAt,
      counts: { endpoints: count("endpoint"), tables: count("table"), services: count("service"), queues: count("queue"), links: count("link"), flows: result.logic?.flows.length ?? 0, apps: result.logic?.apps.length ?? 0, clientCalls: result.logic?.clientCalls.length ?? 0 },
      warnings: result.warnings, truncated: result.truncated, stacks: result.stacks, units: (result.units ?? []).map((u) => u.key),
    }
  } catch (error) {
    if (error instanceof StructureExtractorUnavailable) return { ok: false, code: "EXTRACTOR_UNAVAILABLE", error: error.message }
    return { ok: false, code: "FAILED", error: error instanceof Error ? error.message : String(error) }
  }
}
