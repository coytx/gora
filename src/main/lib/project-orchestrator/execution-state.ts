import type { ProjectTaskStatus } from "../db/schema"
import type { TaskReport } from "./types"

type ExecutionReport = TaskReport & { runId?: string }

export interface TaskExecutionSource {
  taskChatId: string
  status: ProjectTaskStatus
  report: ExecutionReport | null
  /** All timestamps are milliseconds; task storage may truncate to seconds. */
  updatedAt: number
  finishedAt: number | null
}

export interface TaskExecutionRun {
  id: string
  chatId: string
  subChatId?: string | null
  target: "workspace" | "hub" | "document" | "project-task" | "subagent"
  parentRunId?: string | null
  status: "accepted" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "uncertain"
  provider?: string | null
  model?: string | null
  /** `runs.resolved_model`: what the provider reported running (opus → claude-opus-5-5). */
  resolvedModel?: string | null
  acceptedAt: number
  finishedAt?: number | null
  /** `runs.error_text` (failed/interrupted/uncertain runs). */
  errorText?: string | null
  /** A turn Gora itself started from a background/system wake, not an owner or main-agent message. */
  backgroundWake?: boolean | number | null
}

export interface ResolvedTaskExecution {
  status: ProjectTaskStatus
  report: ExecutionReport | null
  previousReport?: ExecutionReport
  finishedAt: number | null
  execution: {
    currentRunId: string | null
    activeRunIds: string[]
    reportIsCurrent: boolean
    provider?: string | null
    model?: string | null
    resolvedModel?: string | null
    /** Error of the current root run when it did not complete. */
    errorText?: string | null
  }
}

/**
 * Stored decisions that run history can never override (`archived`/`dismissed`
 * would belong here if the task model grows them). `failed` is deliberately
 * absent: it is retryable, and a newer turn legitimately reopens it.
 */
export const FINAL_TASK_STATUSES: readonly ProjectTaskStatus[] = ["done", "cancelled"]

export function isFinalTaskStatus(status: ProjectTaskStatus): boolean {
  return FINAL_TASK_STATUSES.includes(status)
}

function compareRuns(a: TaskExecutionRun, b: TaskExecutionRun): number {
  return a.acceptedAt - b.acceptedAt || a.id.localeCompare(b.id)
}

function storedCompletionAt(task: TaskExecutionSource): number | null {
  if (task.finishedAt !== null) return task.finishedAt
  if (["done", "failed", "cancelled", "needs_input"].includes(task.status)) return task.updatedAt
  return null
}

/**
 * Resolve the current turn without mutating the stored task or its run history.
 * A report's runId is authoritative. For legacy reports, a stored completion
 * timestamp is the only evidence of ownership; updatedAt is usable only when
 * the stored task is settled. Compare second buckets because project task Date
 * columns lose millisecond precision, so a same-second turn cannot prove that
 * the report predates it. The newest root owns report freshness, while live
 * work in any task-bound root lineage always keeps the task active.
 */
export function resolveTaskExecution(
  task: TaskExecutionSource,
  runs: readonly TaskExecutionRun[],
): ResolvedTaskExecution {
  const stored: ResolvedTaskExecution = {
    status: task.status,
    report: task.report,
    finishedAt: task.finishedAt,
    execution: { currentRunId: null, activeRunIds: [], reportIsCurrent: task.report !== null },
  }

  const roots = runs
    .filter((run) => run.chatId === task.taskChatId && !run.parentRunId &&
      (run.target === "workspace" || run.target === "project-task"))
    .sort(compareRuns)
  const root = roots.at(-1)
  if (!root) return stored

  const children = new Map<string, TaskExecutionRun[]>()
  for (const run of runs) {
    if (!run.parentRunId) continue
    const siblings = children.get(run.parentRunId) ?? []
    siblings.push(run)
    children.set(run.parentRunId, siblings)
  }
  const lineage = new Map<string, TaskExecutionRun>(roots.map((entry) => [entry.id, entry]))
  const pending = [...roots]
  for (let index = 0; index < pending.length; index++) {
    for (const child of children.get(pending[index].id) ?? []) {
      if (lineage.has(child.id)) continue
      lineage.set(child.id, child)
      pending.push(child)
    }
  }
  const activeRunIds = [...lineage.values()]
    .filter((run) => run.status === "accepted" || run.status === "running")
    .sort(compareRuns)
    .map((run) => run.id)
  const completionAt = storedCompletionAt(task)
  const completionCoversRoot = completionAt !== null &&
    Math.floor(completionAt / 1_000) >= Math.floor(root.acceptedAt / 1_000)
  const reportIsCurrent = task.report !== null && (task.report.runId !== undefined
    ? task.report.runId === root.id
    : completionCoversRoot)
  const result: ResolvedTaskExecution = {
    ...stored,
    report: reportIsCurrent ? task.report : null,
    ...(task.report && !reportIsCurrent ? { previousReport: task.report } : {}),
    execution: {
      currentRunId: root.id,
      activeRunIds,
      reportIsCurrent,
      provider: root.provider,
      model: root.model,
      ...(root.resolvedModel ? { resolvedModel: root.resolvedModel } : {}),
      ...(root.status === "completed" || !root.errorText ? {} : { errorText: root.errorText }),
    },
  }

  // A stored final decision outranks run-derived state. Recovery and the
  // stall watchdog only rewrite run rows, so a cancelled task whose old run
  // became `uncertain`/`interrupted`/`failed` must stay cancelled — cancel is
  // explicit and nothing (not even a live run, which cancelTask stops) reopens
  // it. `done` yields only to live work or to a root turn accepted after the
  // completion second (a genuine follow-up, e.g. a user typing in the chat).
  const settled: ResolvedTaskExecution = { ...result, status: task.status, finishedAt: task.finishedAt }
  if (task.status === "cancelled") return settled
  if (task.status === "done" && !activeRunIds.length && completionCoversRoot) return settled
  // A wake Gora started itself (a background command came due) is not a follow-up: if it ended
  // without a blocking report, the done task stays done.
  if (task.status === "done" && !activeRunIds.length && root.backgroundWake && root.status === "completed") {
    const own = task.report?.runId === root.id ? task.report : null
    if (!own || (own.status !== "blocked" && own.status !== "waiting")) return settled
  }
  // A recorded failure that covers the current root is the outcome of that
  // turn: recovery marking the same run interrupted/uncertain afterwards must
  // not turn it into an active needs_input task.
  if (task.status === "failed" && !activeRunIds.length && completionCoversRoot) return settled

  if (activeRunIds.length) return { ...result, status: "running", finishedAt: null }

  // A report can update the task before its engine fails or is interrupted.
  // The current root's terminal failure/recovery state is authoritative even
  // when legacy timestamps make that report look current.
  if (root.status === "failed" || root.status === "cancelled") {
    return { ...result, status: root.status, finishedAt: root.finishedAt ?? null }
  }
  if (root.status === "interrupted" || root.status === "uncertain") {
    return { ...result, status: "needs_input", finishedAt: null }
  }

  // A successfully archived turn may predate the task row itself. Preserve
  // that stored decision for legacy/no-report history. Explicit report
  // ownership instead resolves the current turn from its actual outcome.
  if (completionCoversRoot && task.report?.runId === undefined) return result

  switch (root.status) {
    case "accepted":
    case "running":
      return { ...result, status: "running", finishedAt: null }
    case "completed":
      if (result.report && result.report.status !== "blocked" && result.report.status !== "waiting") {
        return { ...result, status: "done", finishedAt: root.finishedAt ?? null }
      }
      return { ...result, status: "needs_input", finishedAt: null }
  }
}
