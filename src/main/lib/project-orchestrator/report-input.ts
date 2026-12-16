/**
 * Lenient reading of what a task agent hands to `task_report`.
 *
 * Agents answer in free text where the schema asked for a strict value:
 * `nextSteps` as one string, `tests[].result` as "pass (30/30)" or a whole
 * sentence, `tests` or `filesChanged` as bare strings, an over-long summary.
 * The strict schema rejected each of those with MCP -32602 and the agent lost
 * a turn (or never reported). Gora now understands them: the report is stored
 * in its strict form and nothing the agent wrote is thrown away (a result's
 * original wording moves into the test's notes).
 */

import { normalizeLockTarget } from "./lock-target"

type TestResult = "pass" | "fail" | "skipped"

function text(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return null
}

/** "pass", "PASS (30/30)", "65/68 pass, 3 fail", "ok", "skipped: no browser" → the three values the report knows. */
export function normalizeTestResult(raw: unknown): { result: TestResult; original: string | null } {
  const value = text(raw)
  if (value === null) return { result: "skipped", original: null }
  const lower = value.toLowerCase()
  if (lower === "pass" || lower === "fail" || lower === "skipped") return { result: lower, original: null }
  let result: TestResult
  // i18n-ignore: patterns over what agents write, not UI
  if (/\b(skip|skipped|not run|n\/a|пропущ)/.test(lower)) result = "skipped"
  // i18n-ignore: patterns over what agents write, not UI
  else if (/\b(fail|failed|failing|failure|error|red|broken|не прошёл|не прошел|упал)/.test(lower) || /\b[1-9]\d*\s+(?:failed|failing)\b/.test(lower)) result = "fail"
  // i18n-ignore: patterns over what agents write, not UI
  else if (/\b(pass|passed|passing|ok|green|success|успеш|прошёл|прошел)/.test(lower) || /^\d+\s*\/\s*\d+/.test(lower)) result = "pass"
  else result = "skipped"
  return { result, original: value }
}

function list(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\n+|;\s+|\s*•\s*/) : [value]
  const out = items.map(item => text(item)?.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim() ?? "").filter(Boolean)
  return out
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value
}

function tests(value: unknown): Array<{ command: string; result: TestResult; notes?: string }> | undefined {
  if (value === undefined || value === null) return undefined
  const items = Array.isArray(value) ? value : [value]
  const out: Array<{ command: string; result: TestResult; notes?: string }> = []
  for (const item of items) {
    if (typeof item === "string") {
      const { result, original } = normalizeTestResult(item)
      out.push({ command: clip(item.trim(), 500), result, ...(original ? { notes: clip(original, 2_000) } : {}) })
      continue
    }
    if (!item || typeof item !== "object") continue
    const entry = item as Record<string, unknown>
    const command = text(entry.command) ?? text(entry.name) ?? text(entry.test) ?? text(entry.suite) ?? "tests"
    const { result, original } = normalizeTestResult(entry.result ?? entry.status ?? entry.outcome)
    const notes = [text(entry.notes) ?? text(entry.note) ?? text(entry.details), original].filter(Boolean).join(" — ")
    out.push({ command: clip(command, 500), result, ...(notes ? { notes: clip(notes, 2_000) } : {}) })
  }
  return out
}

type ReportStatus = "completed" | "partial" | "blocked" | "waiting"

const STATUS_WORDS: Array<[RegExp, ReportStatus]> = [
  // i18n-ignore: patterns over what agents write, not UI
  [/\b(blocked|blocker|stuck|заблок)/i, "blocked"],
  // i18n-ignore: patterns over what agents write, not UI
  [/\b(partial|partially|incomplete|частичн)/i, "partial"],
  // i18n-ignore: patterns over what agents write, not UI
  [/\b(waiting|wait|ожида|жд[её]т)/i, "waiting"],
  // i18n-ignore: patterns over what agents write, not UI
  [/\b(complete|completed|done|finished|success|received|готов|выполнен|сделан)/i, "completed"],
]

/** The status as the report knows it; free text ("received", "done ✅") is read, anything unclear is `partial`. */
export function normalizeReportStatus(raw: unknown): ReportStatus {
  const value = text(raw)
  if (value === "completed" || value === "partial" || value === "blocked" || value === "waiting") return value
  // «review»: the result is ready for the owner's look; it is a waiting report with wake.owner (normalizeTaskReportInput sets it).
  if (value && /^(?:review|ready[ _-]?for[ _-]?review|awaiting[ _-]?review|owner[ _-]?review)$/i.test(value)) return "waiting"
  if (value) for (const [pattern, status] of STATUS_WORDS) if (pattern.test(value)) return status
  return "partial"
}

/** `verification`: [{checkId, runId, decision, evidence}] (a bare string is a check id); anything unreadable is dropped. */
export function normalizeVerification(raw: unknown): Array<Record<string, string>> | undefined {
  if (raw === undefined || raw === null) return undefined
  const items = Array.isArray(raw) ? raw : [raw]
  const out: Array<Record<string, string>> = []
  for (const item of items) {
    if (typeof item === "string") { const id = item.trim(); if (id) out.push({ checkId: clip(id, 200) }); continue }
    if (!item || typeof item !== "object") continue
    const entry = item as Record<string, unknown>
    const checkId = text(entry.checkId) ?? text(entry.id) ?? text(entry.check)
    if (!checkId) continue
    const row: Record<string, string> = { checkId: clip(checkId, 200) }
    const runId = text(entry.runId) ?? text(entry.run)
    const decision = text(entry.decision) ?? text(entry.status)
    const evidence = text(entry.evidence) ?? text(entry.log)
    if (runId) row.runId = clip(runId, 100)
    if (decision) row.decision = clip(decision, 40)
    if (evidence) row.evidence = clip(evidence, 500)
    out.push(row)
  }
  return out.length ? out.slice(0, 50) : undefined
}

const isReviewStatus = (raw: unknown): boolean => /^(?:review|ready[ _-]?for[ _-]?review|awaiting[ _-]?review|owner[ _-]?review)$/i.test(text(raw) ?? "")

/** `wake` of a waiting report: ids, minutes, a file, a pid; anything unreadable is dropped. */
export function normalizeWake(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const input = raw as Record<string, unknown>
  const tasks = list(input.tasks ?? input.taskIds)?.map(item => clip(item.trim(), 200)).filter(Boolean).slice(0, 50)
  const afterMinutes = Number(input.afterMinutes ?? input.minutes)
  const untilPid = Number(input.untilPid ?? input.pid)
  const untilFile = text(input.untilFile ?? input.file)
  const wake: Record<string, unknown> = {}
  if (tasks?.length) wake.tasks = tasks
  if (Number.isFinite(afterMinutes) && afterMinutes >= 1) wake.afterMinutes = Math.min(Math.round(afterMinutes), 24 * 60)
  if (Number.isFinite(untilPid) && untilPid >= 1) wake.untilPid = Math.round(untilPid)
  if (untilFile) wake.untilFile = clip(untilFile, 500)
  if (input.subagents === true) wake.subagents = true
  if (input.backgroundJob === true || input.background === true) wake.backgroundJob = true
  if (input.owner === true) wake.owner = true
  const releaseLock = normalizeLockTarget(input.releaseLock ?? input.lock)
  if (releaseLock) wake.releaseLock = releaseLock
  return Object.keys(wake).length ? wake : undefined
}

/** What `taskReportSchema` takes, from what the agent actually sent. */
export function normalizeTaskReportInput(raw: unknown): Record<string, unknown> {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const summary = text(input.summary) ?? text(input.result) ?? text(input.report) ?? "(no summary)"
  return {
    status: normalizeReportStatus(input.status),
    summary: clip(summary, 8_000),
    filesChanged: list(input.filesChanged)?.map(item => clip(item, 500)).slice(0, 500),
    tests: tests(input.tests)?.slice(0, 50),
    nextSteps: list(input.nextSteps)?.map(item => clip(item, 1_000)).slice(0, 50),
    wake: isReviewStatus(input.status) ? { ...(normalizeWake(input.wake) ?? {}), owner: true } : normalizeWake(input.wake),
    verification: normalizeVerification(input.verification),
  }
}
