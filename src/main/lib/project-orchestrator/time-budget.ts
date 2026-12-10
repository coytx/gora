/**
 * A soft time budget for a small task. A two-week project had a task that touched a handful of files ran 64 min because its brief asked
 * for e2e, docker and screenshots at two widths, and opus/xhigh leaves took 72 min against 22 min on sonnet/high. Nothing here
 * stops work: at 30 min the task is asked, once, for a short status and whether what is left is only verification, and a brief
 * that asks a small scope for heavy gates is told so when it is created. Pure; the runner owns the timers and the messages.
 */

/** A task with a small scope that has run this long gets one status nudge. */
export const BUDGET_NUDGE_AFTER_MS = 30 * 60_000
/** At most this many scope entries, all of them files, is a «small» scope. */
export const SMALL_SCOPE_MAX_ENTRIES = 5

const FILE_LIKE = /\.[A-Za-z0-9]{1,8}$/

/** A scope of one to five concrete files (a folder or a glob is not small: it can mean anything). */
export function isSmallScope(scopePaths: readonly string[] | null | undefined): boolean {
  const paths = (scopePaths ?? []).map((path) => path.trim()).filter(Boolean)
  return paths.length > 0 && paths.length <= SMALL_SCOPE_MAX_ENTRIES && paths.every((path) => !/[*?]|\/$/.test(path) && FILE_LIKE.test(path))
}

export interface BudgetTask {
  status: string
  scopePaths: readonly string[]
  /** Epoch ms the task started (null: not started). */
  startedAt: number | null
}

/** Whether the task is due its one budget nudge now. */
export function budgetNudgeDue(task: BudgetTask, now: number, alreadyNudged: boolean): boolean {
  return !alreadyNudged && task.status === "running" && task.startedAt !== null && now - task.startedAt >= BUDGET_NUDGE_AFTER_MS && isSmallScope(task.scopePaths)
}

/** What the task agent reads (model-facing). */
// i18n-ignore: text for the agent
export const BUDGET_NUDGE_MESSAGE =
  "[Gora] This task has a small scope and has run for 30 minutes. When your current step ends, send the main chat a two-line status: what is done, what is left. " +
  "If what is left is only verification, run the final gate once and call task_report now; leave e2e, docker and multi-width screenshots to the integration task unless this brief needs them for the change itself."

const HEAVY_GATES = /\b(?:e2e|end[- ]to[- ]end|playwright|cypress|docker(?:\s+(?:build|compose|gate|run))?|full\s+(?:test\s+)?suite|screenshots?\s+at\s+(?:two|2|three|3|several|multiple|all)\s+(?:widths?|viewports?|breakpoints?)|two\s+widths?|2\s+widths?)\b/i // i18n-ignore: pattern over what the main agent writes, not UI

/** A note for the main agent when a brief asks a small scope for heavy gates; null when it does not. */
export function briefLint(spec: { scopePaths?: readonly string[] | null; objective?: string | null; constraints?: readonly string[] | null; successCriteria?: readonly string[] | null; expectedOutput?: string | null; context?: string | null }): string | null {
  if (!isSmallScope(spec.scopePaths)) return null
  const text = [spec.objective, spec.context, spec.expectedOutput, ...(spec.constraints ?? []), ...(spec.successCriteria ?? [])].filter(Boolean).join("\n")
  const found = HEAVY_GATES.exec(text)
  if (!found) return null
  // i18n-ignore: advisory for the main agent
  return `Lint: this task touches ${(spec.scopePaths ?? []).length} file(s) but its brief asks for "${found[0]}". On small scopes such gates were the longest part (a copy-only task ran 64 min). Consider moving that gate to one integration task at the end, and giving this one the unit tests and typecheck only; effort sonnet/high is enough for a leaf task.`
}
