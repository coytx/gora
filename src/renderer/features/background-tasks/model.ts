/**
 * What the «Фоновые задачи» panel lists for the open chat, as pure data: an
 * orchestrator chat's project tasks (each with the subagent runs of its task
 * chat), a task chat's own task, the chat's own subagent runs (each with the
 * subagents it spawned) and the active sub-chat's Claude background shells and
 * Monitor waits, split into «Выполняется» and «Завершено».
 */
import type { BackgroundRun } from "../../../main/lib/subagents/background-runs"
import type { WorkflowAgentRow } from "../../../main/lib/subagents/workflow-agents"
import { firstLine, type TaskAttention } from "../../../shared/task-attention"
import { currentLocale, translate } from "../../lib/i18n"
import { formatLimitErrorMessage } from "../../../shared/usage-limits-format"
import { parseLimitError, stripLimitTag } from "../../../shared/usage-limits-parse"
import { isWaitingForMain, isWaitingOwnJob, taskReasonText, taskStatusLabel } from "../project-orchestrator/task-status"
import { providerLabel } from "./engine-label"

export { engineLabel, providerLabel, runModelLabel } from "./engine-label"

/** The task fields the panel reads (`projectOrchestrator.tasksSummary` / `taskForChat` rows). */
export interface BackgroundTaskSource {
  id: string
  title: string
  status: string
  provider: string
  taskChatId: string
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
  lastError: string | null
  report: { summary: string } | null
  attention?: TaskAttention | null
  dismissed?: boolean
  /** Whose answer an open question waits for (`main`: the project's main agent). */
  waitingFor?: "main" | "owner" | null
  /** The open question that waits for the owner (shown as the row's reason; the card is in the main chat). */
  ownerQuestion?: { items: Array<{ question: string }> } | null
  /** The project's main chat, where an owner question's card is. */
  orchestratorChatId?: string | null
  /** The system agent the task runs as (`gora_agents.id`). */
  agentId?: string | null
  /** The tasks it waits for (they start it by themselves when done). */
  dependsOn?: Array<{ taskId: string; implicit?: boolean }>
  /** Who stopped a cancelled task. */
  cancelledBy?: "owner" | "main_agent" | "system" | "restart" | null
  /** A server restart interrupted it and it has not run since. */
  interruptedByRestart?: boolean
  /** The task said it is waiting for something (a lock, a deploy it watches). */
  waiting?: { reason: string; until: number; durable?: boolean; wake?: { backgroundJob?: boolean } | null } | null
  /** Why it is parked without having asked anything (no report, an empty result, a lost question). */
  parkedReason?: string | null
  /** The newest tool call of its current run. */
  currentStep?: { tool: string; label: string | null; at: number } | null
}

export type BackgroundStatus =
  | "queued"
  | "running"
  | "needs_input"
  | "stalled"
  | "done"
  | "failed"
  | "stopped"
  | "interrupted"
  | "uncertain"

export const backgroundStatusLabel = (status: BackgroundStatus): string => translate(`shell.background.status.${status}`)

export type BackgroundStop =
  | { kind: "task"; taskId: string }
  | { kind: "run"; runId: string }
  /** A Claude background shell or Monitor: SDK `stopTask` on the turn that runs it. */
  | { kind: "shell"; runId: string; taskId: string }

export interface BackgroundItem {
  /** Stable across polls: `task:<id>`, `run:<runId>` or `shell:<tool call or task id>`. */
  id: string
  kind: "task" | "run" | "shell"
  title: string
  provider: string
  /** A run's model and level (null: unknown, or not a run). */
  model: string | null
  effort: string | null
  /** Routing moved this run to another engine than the one asked for: why (null: it ran where it was sent). */
  moved?: string | null
  /** The engine reported another model than the one asked for (`model` is the reported one): what was asked. */
  askedModel?: string
  status: BackgroundStatus
  /** The row's second line: why it waits, stopped or failed; null when there is nothing to say. */
  reason: string | null
  createdAt: number
  startedAt: number | null
  /** Finished items only. */
  finishedAt: number | null
  /** The tool a live run is in. */
  currentTool: string | null
  /** A shell's command line (Bash or Monitor `command`, a Monitor's WebSocket URL). */
  command: string | null
  /** A run's latest text or its error; a task's report or its error; a shell's notification summary. */
  output: string | null
  /** A task's subagent runs; a run's own subagents. Newest first. */
  children: BackgroundItem[]
  /** What the stop button cancels; null once finished. */
  stop: BackgroundStop | null
  /** The task chat a click opens (task rows). */
  openChatId: string | null
  /** The task row, for its attention actions (Повторить / Скрыть / Решено). */
  task: BackgroundTaskSource | null
  /** A running task's newest tool call and its own «waiting» declaration: the row's live line. */
  liveStep?: { tool: string; label: string | null; at: number } | null
  waiting?: { reason: string; until: number; durable?: boolean; wake?: { backgroundJob?: boolean } | null } | null
}

export interface BackgroundTasks {
  /** «Выполняется», newest first (a task chat's own task on top). */
  running: BackgroundItem[]
  /** «Завершено», most recently finished first, at most 200. */
  finished: BackgroundItem[]
}

const FINISHED_LIMIT = 200

const TASK_STATUS: Record<string, BackgroundStatus> = {
  queued: "queued",
  running: "running",
  needs_input: "needs_input",
  stalled: "stalled",
  done: "done",
  failed: "failed",
  cancelled: "stopped",
}

const RUN_STATUS: Record<BackgroundRun["status"], BackgroundStatus> = {
  running: "running",
  stalled: "stalled",
  succeeded: "done",
  stopped: "stopped",
  failed: "failed",
  interrupted: "interrupted",
  uncertain: "uncertain",
}

/** Stop reasons of the activity registry and the run registry, as the row says them. */
const STOP_REASON = new Map<string, string>([
  ["user", "shell.background.stop.user"],
  ["Cancelled", "shell.background.stop.user"],
  ["Cancelled by user", "shell.background.stop.user"],
  ["Cancelled by owner", "shell.background.stop.owner"],
  ["Cancelled by main agent", "shell.background.stop.mainAgent"],
  ["Cancelled by system", "shell.background.stop.system"],
  ["Cancelled by restart", "shell.background.stop.restart"],
  ["stall-timeout", "shell.background.stop.stall"],
  ["parent", "shell.background.stop.parent"],
  ["plan", "shell.background.stop.plan"],
  ["app-shutdown", "shell.background.stop.shutdown"],
])

export function isRunningStatus(status: BackgroundStatus): boolean {
  return status === "queued" || status === "running" || status === "needs_input" || status === "stalled"
}

/** Running: since it started; finished: start to finish (frozen). Null for a task that never started or an unknown finish. */
export function elapsedMs(item: Pick<BackgroundItem, "status" | "startedAt" | "finishedAt">, now: number): number | null {
  if (item.startedAt === null) return null
  if (item.finishedAt === null && !isRunningStatus(item.status)) return null
  return Math.max(0, (item.finishedAt ?? now) - item.startedAt)
}

/** «12 с», «3 мин 04 с», «1 ч 05 мин». */
export function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return translate("shell.background.elapsed.seconds", { s: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return translate("shell.background.elapsed.minutes", { m: minutes, s: String(seconds % 60).padStart(2, "0") })
  return translate("shell.background.elapsed.hours", { h: Math.floor(minutes / 60), m: String(minutes % 60).padStart(2, "0") })
}

/** A task that is queued or waits for an answer: «ждёт 7 дней», «ждёт 3 часа», «ждёт 5 минут». */
export function formatWaiting(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return translate("shell.background.waiting.lessThanMinute")
  if (minutes < 60) return translate("shell.background.waiting.minutes", { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return translate("shell.background.waiting.hours", { count: hours })
  return translate("shell.background.waiting.days", { count: Math.floor(hours / 24) })
}

/** The time shown at the end of a row: «ждёт 7 дней» for a waiting task, the elapsed time otherwise. */
export function elapsedLabel(status: BackgroundStatus, ms: number): string {
  return status === "queued" || status === "needs_input" ? formatWaiting(ms) : formatElapsed(ms)
}

/** «1 задача», «3 задачи», «5 задач». */
export function childCountLabel(count: number): string {
  return translate("shell.background.taskCount", { count })
}

/** «Лимит Codex исчерпан до 21 дек., 20:11» for a run that failed on its provider's usage limit; null for any other failure. */
function limitReason(run: BackgroundRun): string | null {
  const now = Date.now()
  const limit = run.statusReason ? parseLimitError(run.statusReason, { now }) : null
  if (!limit) return null
  return formatLimitErrorMessage(providerLabel(run.provider), limit.resetsAt, limit.kind, { t: translate, locale: currentLocale(), now })
}

function runReason(run: BackgroundRun, status: BackgroundStatus): string | null {
  const detail = run.statusReason ? firstLine(stripLimitTag(run.statusReason), 120) : ""
  switch (status) {
    case "stalled":
      return backgroundStatusLabel("stalled")
    case "stopped":
      { const key = STOP_REASON.get(run.statusReason ?? "user"); return key ? translate(key) : translate("shell.background.stop.detail", { detail }) }
    case "failed":
      return limitReason(run) ?? (detail ? translate("shell.background.errorDetail", { detail }) : backgroundStatusLabel("failed"))
    case "interrupted":
      return translate("shell.background.interruptedByRestart")
    case "uncertain":
      return backgroundStatusLabel("uncertain")
    default:
      return null
  }
}

function runItem(run: BackgroundRun): BackgroundItem {
  const status = RUN_STATUS[run.status]
  const running = isRunningStatus(status)
  const failure = status === "failed" || status === "interrupted" || status === "uncertain"
  return {
    id: `run:${run.runId}`,
    kind: "run",
    title: run.title,
    provider: run.provider,
    model: run.model ?? null,
    effort: run.effort ?? null,
    ...(run.moved ? { moved: run.moved } : {}),
    ...(run.askedModel ? { askedModel: run.askedModel } : {}),
    status,
    reason: runReason(run, status),
    createdAt: run.startedAt,
    startedAt: run.startedAt,
    finishedAt: running ? null : run.finishedAt,
    currentTool: running ? run.currentTool : null,
    command: null,
    output: run.outputTail ?? (failure && run.statusReason ? stripLimitTag(run.statusReason) : null),
    children: [],
    stop: running ? { kind: "run", runId: run.runId } : null,
    openChatId: null,
    task: null,
  }
}

const WORKFLOW_STATUS: Record<WorkflowAgentRow["status"], BackgroundStatus> = {
  running: "running",
  done: "done",
  failed: "failed",
  interrupted: "interrupted",
}

/** An inner agent of a Claude Workflow (read from the CLI's session files): a sub-agent row without a run behind it. */
function workflowItem(agent: WorkflowAgentRow): BackgroundItem {
  const status = WORKFLOW_STATUS[agent.status]
  const running = isRunningStatus(status)
  return {
    id: `workflow:${agent.agentId}`,
    kind: "run",
    title: agent.label,
    provider: "claude-code",
    model: agent.model,
    effort: null,
    status,
    reason: running ? agent.phase : status === "interrupted" ? translate("shell.background.interruptedByRestart") : status === "failed" ? backgroundStatusLabel("failed") : null,
    createdAt: agent.startedAt,
    startedAt: agent.startedAt,
    finishedAt: running ? null : agent.finishedAt,
    currentTool: null,
    command: null,
    output: agent.output,
    children: [],
    stop: null,
    openChatId: null,
    task: null,
  }
}

/** «Ждёт: A, B» for a queued task whose prerequisites are not done; null otherwise. */
export function waitingForText(task: BackgroundTaskSource, all: readonly BackgroundTaskSource[]): string | null {
  if (task.status !== "queued" || !task.dependsOn?.length) return null
  const byId = new Map(all.map((other) => [other.id, other]))
  const names = task.dependsOn.flatMap((dependency) => {
    const target = byId.get(dependency.taskId)
    if (!target || target.status === "done") return []
    // The runner ignores a prerequisite that only ordered this task because of shared files once it failed or was cancelled.
    if (dependency.implicit && (target.status === "failed" || target.status === "cancelled")) return []
    return [target.title]
  })
  return names.length ? translate("shell.background.waitingForTasks", { names: names.join(", ") }) : null
}

const CANCEL_REASON: Record<string, string> = {
  owner: "shell.background.stop.owner",
  main_agent: "shell.background.stop.mainAgent",
  system: "shell.background.stop.system",
  restart: "shell.background.stop.restart",
}

/** «Остановил главный агент» for a cancelled task with a record of who stopped it. */
function cancelledReason(task: BackgroundTaskSource): string | null {
  if (task.interruptedByRestart && task.status !== "cancelled" && task.status !== "running") return translate("shell.background.stop.interruptedByRestart")
  const key = task.status === "cancelled" && task.cancelledBy ? CANCEL_REASON[task.cancelledBy] : null
  return key ? translate(key) : null
}

/** The owner's question text instead of the generic «ждёт ответа владельца» (cut to a line). */
function ownerQuestionReason(task: BackgroundTaskSource): string | null {
  if (task.status !== "needs_input" || task.waitingFor !== "owner") return null
  const line = (task.ownerQuestion?.items[0]?.question ?? "").replace(/\s+/g, " ").trim()
  return line ? (line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line) : null
}

function taskItem(task: BackgroundTaskSource, children: BackgroundItem[], all: readonly BackgroundTaskSource[] = []): BackgroundItem {
  // A task parked on a question for the main agent waits like a queued one: it needs nothing from the owner.
  // One that waits for its own background run is working, not asking anybody.
  const status = isWaitingForMain(task) ? "queued" : isWaitingOwnJob(task) ? "running" : TASK_STATUS[task.status] ?? "stopped"
  const running = isRunningStatus(status)
  return {
    id: `task:${task.id}`,
    kind: "task",
    title: task.title,
    provider: task.provider,
    model: null,
    effort: null,
    status,
    reason: ownerQuestionReason(task) ?? cancelledReason(task) ?? (task.status === "needs_input" ? task.parkedReason ?? null : null) ?? taskReasonText(task) ?? waitingForText(task, all) ?? (status === "queued" || status === "stopped" ? taskStatusLabel(task) : null),
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: running ? null : task.finishedAt ?? task.updatedAt,
    currentTool: task.status === "running" ? task.currentStep?.tool ?? null : null,
    command: null,
    output: task.report?.summary ?? (status === "failed" ? task.attention?.error ?? task.lastError : null),
    children,
    stop: running ? { kind: "task", taskId: task.id } : null,
    openChatId: task.waitingFor === "owner" && task.ownerQuestion && task.orchestratorChatId ? task.orchestratorChatId : task.taskChatId,
    task,
    liveStep: task.status === "running" || task.status === "stalled" ? task.currentStep ?? null : null,
    waiting: task.waiting ?? null,
  }
}

/**
 * A chat part shell rows are read from: the synthetic `tool-BackgroundTask`
 * (SDK task_started / task_notification), a background `tool-Bash` or a `tool-Monitor`.
 */
export interface ShellPart {
  type: string
  toolCallId?: string
  state?: string
  input?: any
  output?: any
  errorText?: string
  /** A persisted part's start. */
  startedAt?: number
  /** A live part's start (the transformer's providerMetadata). */
  callProviderMetadata?: { custom?: { startedAt?: number } }
}

/** A shell part, and whether its turn still streams (the part is in the message being written). */
export interface ShellSource {
  part: ShellPart
  live: boolean
}

export const shellStopUnavailable = (): string => translate("shell.background.stopUnavailable")

export function isShellPart(part: ShellPart): boolean {
  if (part.type === "tool-BackgroundTask" || part.type === "tool-Monitor") return true
  return part.type === "tool-Bash" && (part.input?.run_in_background === true || typeof part.output?.backgroundTaskId === "string")
}

const SHELL_STATUS: Record<string, BackgroundStatus> = { completed: "done", failed: "failed", stopped: "stopped" }

interface ShellRow {
  key: string
  taskId: string | null
  /** The Bash / Monitor call. */
  call: ShellPart | null
  /** The BackgroundTask part; a notified one wins. */
  task: ShellPart | null
  live: boolean
}

/** One row per background task, joined to its Bash / Monitor call by tool_use id or task id. */
function shellItems(sources: readonly ShellSource[], liveRunId: string | null, processAlive: boolean): BackgroundItem[] {
  const rows = new Map<string, ShellRow>()
  const byTaskId = new Map<string, ShellRow>()
  for (const { part, live } of sources) {
    const isTask = part.type === "tool-BackgroundTask"
    const taskId: string | null = (isTask ? part.input?.taskId : part.output?.backgroundTaskId ?? part.output?.taskId) ?? null
    // A nested call's id is `parent:child`; the task names the child's tool_use id.
    const callId = part.toolCallId ? part.toolCallId.slice(part.toolCallId.lastIndexOf(":") + 1) : null
    const key: string | null = (isTask ? part.input?.toolUseId : callId) ?? taskId
    if (!key) continue
    let row = rows.get(key) ?? (taskId ? byTaskId.get(taskId) : undefined)
    if (!row) {
      row = { key, taskId: null, call: null, task: null, live }
      rows.set(key, row)
    }
    if (taskId) {
      row.taskId = taskId
      byTaskId.set(taskId, row)
    }
    if (!isTask) row.call = part
    else if (!row.task?.output) row.task = part
  }
  return [...rows.values()].map((row) => shellItem(row, liveRunId, processAlive))
}

function shellItem({ key, taskId, call, task, live }: ShellRow, liveRunId: string | null, processAlive: boolean): BackgroundItem {
  const notice = task?.output as { status?: string; summary?: string; finishedAt?: number } | undefined
  const callFailed = call?.state === "output-error"
  // No notification once the turn ended (stopped, crashed, an older transcript): the outcome is unknown,
  // unless the server says the CLI process of this chat is still alive (the job runs on after the turn).
  const status: BackgroundStatus = notice?.status
    ? SHELL_STATUS[notice.status] ?? "done"
    : callFailed ? "failed" : live || processAlive ? "running" : "uncertain"
  const running = status === "running"
  const monitor = call?.type === "tool-Monitor"
  const command: string | null = call?.input?.command ?? call?.input?.ws?.url ?? null
  const startedAt = call?.callProviderMetadata?.custom?.startedAt ?? call?.startedAt ?? task?.input?.startedAt ?? null
  const error = callFailed ? firstLine(call?.errorText, 120) : ""
  const reason =
    status === "running" ? (monitor ? translate("shell.background.waitingForEvents") : null)
    : status === "stopped" ? backgroundStatusLabel("stopped")
    : status === "failed" ? (error ? translate("shell.background.errorDetail", { detail: error }) : backgroundStatusLabel("failed"))
    : status === "uncertain" ? shellStopUnavailable()
    : null
  return {
    id: `shell:${key}`,
    kind: "shell",
    title: call?.input?.description || task?.input?.description || command || (monitor ? "Monitor" : translate("shell.background.command")),
    provider: "claude-code",
    model: null,
    effort: null,
    status,
    reason,
    createdAt: startedAt ?? 0,
    startedAt,
    finishedAt: running ? null : notice?.finishedAt ?? null,
    currentTool: null,
    command,
    output: notice?.summary || (callFailed ? call?.errorText ?? null : null),
    children: [],
    stop: running && taskId && liveRunId ? { kind: "shell", runId: liveRunId, taskId } : null,
    openChatId: null,
    task: null,
  }
}

export function buildBackgroundTasks(input: {
  /** The open chat. */
  chatId: string
  /** An orchestrator chat's tasks. */
  tasks: readonly BackgroundTaskSource[]
  /** A task chat's own task. */
  ownTask: BackgroundTaskSource | null
  /** Subagent runs of the open chat and of the tasks' chats, newest first. */
  runs: readonly BackgroundRun[]
  /** «Очистить завершённые»: finished items up to this time are hidden. */
  hiddenBeforeAt: number | null
  /** The active sub-chat's background shell / Monitor parts, oldest first. */
  shells?: readonly ShellSource[]
  /** The run of the active sub-chat's streaming turn (a running shell stops through it). */
  liveRunId?: string | null
  /** Inner agents of the chat's Claude Workflow runs (`subagents.workflowAgents`). */
  workflowAgents?: readonly WorkflowAgentRow[]
  /** A CLI process of the chat is alive in the background: its unreported shells are running, not «uncertain». */
  processAlive?: boolean
}): BackgroundTasks {
  // Nested subagents sit under the run that spawned them; the rest are the top-level runs of their chat.
  const runItems = new Map(input.runs.map((run) => [run.runId, runItem(run)]))
  const rootsByChat = new Map<string, BackgroundItem[]>()
  for (const run of input.runs) {
    const item = runItems.get(run.runId)!
    const parent = run.parentRunId ? runItems.get(run.parentRunId) : undefined
    if (parent && parent !== item) {
      parent.children.push(item)
      continue
    }
    const roots = rootsByChat.get(run.chatId)
    if (roots) roots.push(item)
    else rootsByChat.set(run.chatId, [item])
  }

  // A task's children are its task chat's runs; a task chat's own runs are listed beside its own row.
  const items = [
    ...input.tasks.map((task) => taskItem(task, rootsByChat.get(task.taskChatId) ?? [], input.tasks)),
    ...(rootsByChat.get(input.chatId) ?? []),
    ...(input.workflowAgents ?? []).map(workflowItem),
    ...shellItems(input.shells ?? [], input.liveRunId ?? null, input.processAlive ?? false),
  ]
  const own = input.ownTask ? taskItem(input.ownTask, []) : null
  const hiddenBeforeAt = input.hiddenBeforeAt
  const visible = (item: BackgroundItem) =>
    isRunningStatus(item.status) || hiddenBeforeAt === null || (item.finishedAt ?? 0) > hiddenBeforeAt

  const running = items
    .filter((item) => isRunningStatus(item.status))
    .sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt))
  const finished = items
    .filter((item) => !isRunningStatus(item.status) && visible(item))
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
  if (own && visible(own)) (isRunningStatus(own.status) ? running : finished).unshift(own)
  return { running, finished: finished.slice(0, FINISHED_LIMIT) }
}

/** What the header pill counts: running (stalled too), waiting for the owner's answer, queued, failed, done. */
export interface BackgroundCounts {
  running: number
  needsInput: number
  waiting: number
  failed: number
  finished: number
}

/** The pill's counts from the chat's background list. A failure the owner dismissed counts as done. Pure. */
export function backgroundCounts(tasks: BackgroundTasks): BackgroundCounts {
  const counts: BackgroundCounts = { running: 0, needsInput: 0, waiting: 0, failed: 0, finished: 0 }
  for (const item of tasks.running) {
    if (item.status === "needs_input") counts.needsInput++
    else if (item.status === "queued") counts.waiting++
    else counts.running++
  }
  for (const item of tasks.finished) {
    const failed = (item.status === "failed" || item.status === "interrupted") && !item.task?.dismissed
    if (failed) counts.failed++
    else counts.finished++
  }
  return counts
}

export function hasBackgroundItems(counts: BackgroundCounts): boolean {
  return counts.running + counts.needsInput + counts.waiting + counts.failed + counts.finished > 0
}

/** «1 выполняется, 10 готово»: the non-zero counts, in the pill's order. */
export function backgroundSummary(counts: BackgroundCounts): string {
  return (["running", "needsInput", "waiting", "failed", "finished"] as const)
    .filter((key) => counts[key] > 0)
    .map((key) => translate(`chat.dock.pill.${key}`, { count: counts[key] }))
    .join(", ")
}
