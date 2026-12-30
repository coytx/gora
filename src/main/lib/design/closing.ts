/**
 * Task closing: an executor that claimed a screen cannot report «completed» while the screen has blocking violations
 * (the false «done» of the 2026-12-02 audit). Used by `task_report` (project-orchestrator/tools.ts) before the report is stored.
 * Never throws: a failure here must not stop a task from reporting (it answers "not blocked").
 */
import { belongsTo, flattenFindings } from "../../../shared/design-checks"
import type { DesignFinding } from "../../../shared/design-findings"
import type { KvSqlite } from "../db/kv"
import { isEnabledFor, resolveChatInfo, type ChatRootInfo } from "../structure/tool-run"
import { runDesignChecks, runStage3Checks } from "./checks"
import { codegenAcceptanceFindings } from "./codegen/facts"
import { loadClaims } from "./profile-store"
import { loadDesignTasks, screensOfTaskChat } from "./pipeline/state"
import { callDesign, designCtx, designSwitch } from "./native"
import type { ScanServiceDeps } from "./scan/service"
import type { ShotDeps } from "./shots"
import { readDesignModel } from "./store"

export interface ClosingDeps {
  now?: () => number
  sqlite?: KvSqlite
  resolveRoot?: (chatId: string) => ChatRootInfo | null
  enabled?: boolean | ((projectId: string) => boolean)
  /** The code scan's seams (the server's requests, the branch, budgets); default: the structure view, git, the standard budget. */
  scan?: ScanServiceDeps
  /** Where the pictures are kept (tests); default: the process-wide asset store. */
  shots?: ShotDeps
  /** Tests: how long the code rules may take before the gate lets the task report. */
  codeRulesDeadlineMs?: number
}

export type ClosingBlock = {
  ok: false
  error: string
  /** The blocking findings of the claimed screens (at most 20). */
  violations: DesignFinding[]
  screens: string[]
}

const SHOWN = 8
/** The gate scans the working copy; if that takes longer than this it lets the task report (the schema rules already ran) rather than hang. */
const CODE_RULES_DEADLINE_MS = 90_000

async function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms) })])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The refusal to report «completed», or null when the chat holds no screen claim or its screens have no blocking violation. */
export async function designClosingBlock(chatId: string, deps: ClosingDeps = {}): Promise<ClosingBlock | null> {
  if (Object.values(deps).some((value) => value !== undefined)) return closingInNode(chatId, deps)
  try {
    return await designSwitch<ClosingBlock | null>({
      method: "closing", write: false,
      native: (dry) => {
        const info = resolveChatInfo(chatId)
        return callDesign<ClosingBlock | null>("closing", { ...designCtx(info, info ? isEnabledFor(info.projectId, {}) : false), dry }, { chatId })
      },
      typescript: () => closingInNode(chatId, deps),
    })
  } catch {
    return null
  }
}

async function closingInNode(chatId: string, deps: ClosingDeps): Promise<ClosingBlock | null> {
  try {
    const info = (deps.resolveRoot ?? resolveChatInfo)(chatId)
    if (!info || !isEnabledFor(info.projectId, deps)) return null
    const held = loadClaims(info.projectId, (deps.now ?? Date.now)(), deps.sqlite).filter((c) => c.by === chatId).map((c) => c.key)
    // a task plan_build made for a screen is held to that screen even if the agent never claimed it: skipping `claim` is no way around the gate
    const assigned = screensOfTaskChat(loadDesignTasks(info.projectId, deps.sqlite), chatId)
    if (!held.length && !assigned.length) return null
    const loaded = await readDesignModel(info.root)
    const exists = new Set(loaded.screens.map((s) => s.key))
    const claimed = [...new Set([...held, ...assigned.filter((k) => exists.has(k))])]
    if (!claimed.length) return null
    // the schema rules, and the code rules over a fresh scan of the working copy (the claimed screens' files block, the rest only warn)
    const stage3 = await within(
      runStage3Checks(
        { projectId: info.projectId, root: info.root, projectPath: info.projectPath }, loaded,
        { mode: "fresh", claimed: new Set(claimed), lint: claimed, shots: deps.shots }, { sqlite: deps.sqlite, now: deps.now, ...deps.scan },
      ),
      deps.codeRulesDeadlineMs ?? CODE_RULES_DEADLINE_MS, { reports: [], scan: null },
    )
    const hits = flattenFindings([...runDesignChecks(loaded), ...stage3.reports]).filter((f) => f.severity === "block" && claimed.some((k) => belongsTo(f.where, k)))
    // the generated code of a screen must match its frame (the last acceptance run is red)
    hits.push(...(await codegenAcceptanceFindings(info.root, claimed)))
    if (!hits.length) return null
    const lines = hits.slice(0, SHOWN).map((f) => `- [${f.rule}] ${f.where}: ${f.message}. Fix: ${f.fix}`)
    return {
      ok: false,
      // i18n-ignore: instructions for the model
      error: `${claimed.join(", ")} is yours (claimed by you or assigned to this task) and you cannot report completed while it has ${hits.length} blocking design violation${hits.length === 1 ? "" : "s"}. Fix them (design check shows them), then report again; if you cannot, report status partial or blocked and say why.\n${lines.join("\n")}${hits.length > SHOWN ? `\n(+${hits.length - SHOWN} more)` : ""}`,
      violations: hits.slice(0, 20),
      screens: claimed,
    }
  } catch {
    return null
  }
}
