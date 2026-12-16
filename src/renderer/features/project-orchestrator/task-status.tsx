import { cn } from "../../lib/utils"
import { SnakeAnim, type SnakeKind } from "../../components/ui/snake"
import { translate } from "../../lib/i18n"
import { capitalizeReason, type TaskAttention } from "../../../shared/task-attention"
import { splitTaskEffort, taskEffortLabel } from "../../../shared/task-effort"

export type ProjectTaskStatus =
  | "queued"
  | "running"
  | "needs_input"
  | "stalled"
  | "done"
  | "failed"
  | "cancelled"

const TASK_STATUS_KEY: Record<ProjectTaskStatus, string> = {
  queued: "queued",
  running: "running",
  needs_input: "needsInput",
  stalled: "stalled",
  done: "done",
  failed: "failed",
  cancelled: "cancelled",
}

/** Status name in the current language; unknown statuses are shown as they are. */
const statusText = (status: string): string => {
  const key = TASK_STATUS_KEY[status as ProjectTaskStatus]
  return key ? translate(`macDock.taskStatus.${key}`) : status
}

export const PROVIDER_SHORT_LABEL: Record<string, string> = {
  "claude-code": "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
  qwen: "Qwen",
  kimi: "Kimi",
}

interface TaskEngineLike {
  provider: string
  model?: string | null
  effort?: string | null
  execution?: { resolvedModel?: string | null } | null
}

/** The task's level in the interface language: «размышление: Высокий», «Ультракод · Низкий» (the mode names itself). */
function taskEffortText(effort: string): string {
  const label = taskEffortLabel(effort, translate)
  return splitTaskEffort(effort)?.ultra ? label : translate("macDock.taskStatus.effort", { effort: label })
}

/** «Codex · gpt-6-luna[high]», «Claude · opus → claude-opus-5-5 · размышление: Высокий», «Claude · opus · Ультракод · Низкий», «local-qwen38 · qwen3-27b». */
export function taskEngineLabel(task: TaskEngineLike): string {
  const provider = PROVIDER_SHORT_LABEL[task.provider] ?? task.provider.replace(/^acp:/, "")
  const resolved = task.execution?.resolvedModel?.trim() || null
  const model = task.model && resolved && resolved !== task.model ? `${task.model} → ${resolved}` : task.model || resolved
  const effort = task.effort && !(task.model ?? "").endsWith(`[${task.effort}]`) ? taskEffortText(task.effort) : null
  return [provider, model, effort].filter(Boolean).join(" · ")
}

/** Work in progress or waiting for the owner: counted as "active". Failed is not. */
export function isActiveTaskStatus(status: string): boolean {
  return status === "queued" || status === "running" || status === "needs_input" || status === "stalled"
}

/** The part of a task's own «waiting» record the interface reads (`wake.backgroundJob`: it waits for its own background run). */
export type TaskWaitingLike = { durable?: boolean; reason?: string; until?: number; wake?: { backgroundJob?: boolean } | null }

interface TaskLike {
  status: string
  attention?: TaskAttention | null
  dismissed?: boolean
  /** A durable wait (the task parked itself, Gora wakes it): stored needs_input, shown «Ждёт». */
  waiting?: TaskWaitingLike | null
  /** Whose answer an open question of the task waits for (`main`: the project's main agent, not the owner). */
  waitingFor?: "main" | "owner" | null
}

/** A task parked on a question the main agent answers: it needs nothing from the owner. */
export function isWaitingForMain(task: Pick<TaskLike, "status" | "waitingFor">): boolean {
  return task.status === "needs_input" && task.waitingFor === "main"
}

/**
 * A task that waits for its own background run: it is working, only its turn has ended. The server shows it `running`;
 * an older one stored it `needs_input`, which must not read as a question either.
 */
export function isWaitingOwnJob(task: Pick<TaskLike, "status" | "waiting">): boolean {
  return (task.status === "running" || task.status === "needs_input") && Boolean(task.waiting?.durable && task.waiting.wake?.backgroundJob)
}

/** A parked task that waits on purpose and is woken by Gora: needs nothing from the owner or the main agent. */
export function isWaitingToWake(task: Pick<TaskLike, "status" | "waiting">): boolean {
  return task.status === "needs_input" && Boolean(task.waiting?.durable)
}

/**
 * Shown among the live rows (not under "Finished"): active tasks plus failed
 * tasks the owner has not dismissed — they carry «Ошибка» and the retry
 * action, but never count as active and never light the running/attention dot.
 */
export function isListedTask(task: TaskLike): boolean {
  return isActiveTaskStatus(task.status) || (task.status === "failed" && !task.dismissed)
}

/** «Ошибка: модель недоступна», «Нет активности 60 мин», … (null: nothing to say). */
export function taskReasonText(task: TaskLike): string | null {
  return task.attention?.reason ? capitalizeReason(task.attention.reason) : null
}

/** Status label for one task: «Скрыта» for a dismissed one. */
export function taskStatusLabel(task: TaskLike): string {
  if (task.dismissed) return translate("macDock.taskStatus.dismissed")
  if (isWaitingForMain(task)) return translate("macDock.taskStatus.waitingMain")
  if (isWaitingOwnJob(task)) return translate("macDock.taskStatus.waitingOwnJob")
  if (isWaitingToWake(task)) return translate("macDock.taskStatus.waitingWake")
  return statusText(task.status)
}

/**
 * One dot per status, brand and semantic tokens only: running is the accent, waiting is warning,
 * failed is negative, queued is muted. Done and cancelled draw nothing, the label says it.
 * The dot has no text of its own, so it is exposed as an image with the status label.
 */
/** What the pixel snake does for a task: works, asks the owner, hands over to the main agent, fails, or rests (queued, waiting for a wake). */
export function taskSnakeKind(status: string, ownJob: boolean, withMain: boolean, toWake: boolean): SnakeKind {
  if (status === "running" || ownJob) return "working"
  if (status === "needs_input") return toWake ? "idle" : withMain ? "handoff" : "question"
  if (status === "stalled" || status === "failed") return "error"
  if (status === "done") return "done"
  return "idle"
}

export function TaskStatusDot({ status, waitingFor, waiting, className, snake = false }: { status: string; waitingFor?: "main" | "owner" | null; waiting?: TaskWaitingLike | null; className?: string; /** `true`: the pixel snake in place of the dot (the task strip); `"running"`: only while the task works (lists keep the colour dot for the other states). */ snake?: boolean | "running" }) {
  if (status === "done" || status === "cancelled") return null
  const ownJob = isWaitingOwnJob({ status, waiting })
  const toWake = !ownJob && isWaitingToWake({ status, waiting })
  const withMain = isWaitingForMain({ status, waitingFor }) || toWake
  if (snake === true || (snake === "running" && (status === "running" || ownJob))) {
    return (
      <span
        role="img"
        aria-label={ownJob ? translate("macDock.taskStatus.waitingOwnJob") : toWake ? translate("macDock.taskStatus.waitingWake") : withMain ? translate("macDock.taskStatus.waitingMain") : statusText(status)}
        className={cn("inline-flex h-4 w-4 shrink-0 items-center justify-center", className)}
      >
        <SnakeAnim kind={taskSnakeKind(status, ownJob, withMain, toWake)} size={16} />
      </span>
    )
  }
  return (
    <span
      role="img"
      aria-label={ownJob ? translate("macDock.taskStatus.waitingOwnJob") : toWake ? translate("macDock.taskStatus.waitingWake") : withMain ? translate("macDock.taskStatus.waitingMain") : statusText(status)}
      className={cn(
        "inline-block h-2 w-2 shrink-0 rounded-full",
        (status === "running" || ownJob) && "bg-primary",
        status === "needs_input" && !withMain && !ownJob && "bg-warning",
        withMain && !ownJob && "bg-primary/60",
        status === "stalled" && "bg-warning",
        status === "failed" && "bg-negative",
        status === "queued" && "bg-muted-foreground/40",
        className,
      )}
    />
  )
}
