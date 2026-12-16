import type { ExecutionTaskView } from "./execution-view"

/** The «Фоновые задачи» panel shows a task's report as one summary line: longer ones are cut. */
const SUMMARY_MAX_CHARS = 2_000
/** How many finished tasks the light list carries next to every unfinished one. */
export const TASK_SUMMARY_FINISHED_LIMIT = 20

/**
 * A task row without the heavy parts (brief, scope, report body, previous report): what the panel,
 * the badges and the strip read. The full row is `projectOrchestrator.taskDetail` (no desktop view reads it yet: the panel shows only the summary line).
 */
export function toTaskSummary(task: ExecutionTaskView) {
  const summary = task.report?.summary
  return {
    id: task.id,
    projectId: task.projectId,
    orchestratorChatId: task.orchestratorChatId,
    taskChatId: task.taskChatId,
    taskSubChatId: task.taskSubChatId,
    title: task.title,
    dependsOn: task.dependsOn,
    provider: task.provider,
    model: task.model,
    agentId: task.agentId ?? null,
    effort: task.effort ?? null,
    mode: task.mode,
    status: task.status,
    report: typeof summary === "string" ? { summary: summary.length > SUMMARY_MAX_CHARS ? `${summary.slice(0, SUMMARY_MAX_CHARS)}…` : summary } : null,
    lastError: task.lastError,
    revision: task.revision,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    lastActivityAt: task.lastActivityAt,
    execution: task.execution,
    attention: task.attention,
    waitingFor: task.waitingFor ?? null,
    pendingQuestions: task.pendingQuestions ?? 0,
    ownerQuestion: task.ownerQuestion ?? null,
    dismissed: task.dismissed,
    currentStep: task.currentStep,
    lastStep: task.lastStep,
    cancelledBy: task.cancelledBy,
    waiting: task.waiting,
    parkedReason: task.parkedReason,
  }
}

export type TaskSummary = ReturnType<typeof toTaskSummary>

const UNFINISHED = new Set(["queued", "running", "needs_input", "stalled"])

/**
 * Every unfinished task plus the newest `finishedLimit` finished ones, newest first
 * (the input is already newest first).
 */
export function selectTaskSummaries(
  tasks: readonly ExecutionTaskView[],
  finishedLimit = TASK_SUMMARY_FINISHED_LIMIT,
): TaskSummary[] {
  let finished = 0
  const out: TaskSummary[] = []
  for (const task of tasks) {
    if (!UNFINISHED.has(task.status)) {
      if (finished >= finishedLimit) continue
      finished++
    }
    out.push(toTaskSummary(task))
  }
  return out
}

/** The sidebar overview keeps a few fields of each task (the steps are already batched into the execution views). */
export function toOverviewTask(task: ExecutionTaskView) {
  const { projectId, taskChatId, status, provider, model, title, id, execution, attention, dismissed, currentStep, lastStep } = task
  return { projectId, taskChatId, status, provider, model, title, id, execution, attention, waitingFor: task.waitingFor ?? null, waiting: task.waiting?.durable ? { durable: true as const, until: task.waiting.until } : null, dismissed, currentStep, lastStep }
}

const BRIEF_GOAL_MAX_CHARS = 500
const ERROR_MAX_CHARS = 300
const FINISHED = new Set(["done", "failed", "cancelled"])

/**
 * `projectOrchestrator.tasks { slim: true }` (Gora Mobile): the whole list, every task, but the light row of the panel
 * (`toTaskSummary`: no brief, scope, report body or previous report) plus the brief's goal cut to 500 characters, which the phone
 * shows under the title. `report` is `{ summary }` (2000 characters at most), as in `tasksSummary`.
 */
export function toMobileTask(task: ExecutionTaskView) {
  const goal = (task.brief as { goal?: unknown } | null | undefined)?.goal
  return {
    ...toTaskSummary(task),
    brief: typeof goal === "string" && goal ? { goal: goal.length > BRIEF_GOAL_MAX_CHARS ? `${goal.slice(0, BRIEF_GOAL_MAX_CHARS)}…` : goal } : null,
  }
}

/**
 * `projectOrchestrator.overview { slim: true }`: the overview task row (`toOverviewTask`) with `execution` cut to what a list reads
 * (`activeRunIds`, `lastActivityAt`, `errorText` at 300 characters at most) and, for a finished task, no `currentStep` / `lastStep`.
 * A running, queued, waiting or stalled task keeps both steps.
 */
export function toSlimOverviewTask(task: ExecutionTaskView) {
  const row = toOverviewTask(task)
  const execution = row.execution as { activeRunIds?: unknown; lastActivityAt?: unknown; errorText?: unknown } | null | undefined
  const errorText = typeof execution?.errorText === "string" ? (execution.errorText.length > ERROR_MAX_CHARS ? `${execution.errorText.slice(0, ERROR_MAX_CHARS)}…` : execution.errorText) : null
  const finished = FINISHED.has(row.status)
  return {
    ...row,
    execution: execution
      ? { activeRunIds: Array.isArray(execution.activeRunIds) ? execution.activeRunIds : [], lastActivityAt: execution.lastActivityAt ?? null, errorText }
      : execution,
    currentStep: finished ? null : row.currentStep,
    lastStep: finished ? null : row.lastStep,
  }
}
