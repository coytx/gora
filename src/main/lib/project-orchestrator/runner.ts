import { inContext } from "../../../shared/chat-context"
import { isServiceJobNote } from "../../../shared/service-jobs"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { createSlotDeps, ownerHoldsSlot } from "../server-resources/slots"
import { projectArtifactsPath } from "../project-workspace/artifacts"
import { isAbsolute, resolve as resolvePath } from "node:path"
import { and, eq } from "drizzle-orm"
import { cleanupAfterTask } from "../server-resources/task-cleanup"
import { stopAgentProcessesOfChat } from "../agent-processes/service"
import { chats, getDatabase, getSqlite, projects, subChats } from "../db"
import { isDemoMode } from "../demo"
import { getRunRegistry, SubChatBusyError, type RunAttachment, type RunRegistry, type RunTarget, type StartRunResult } from "../runs/registry"
import { hasCancelIntent, isTerminationMessage, markCancelIntent } from "../runs/cancel-intent"
import { updateNeedsDecision } from "./update-policy"
import { postOrchestratorStatus } from "./status-note"
import { toolGraceMs } from "./tool-grace"
import { watchIdleTasks, type IdleTask } from "./idle-watchdog"
import { waitForTurnEnd, TURN_WAIT_MAX_MS, TURN_WAIT_POLL_MS } from "./turn-queue"
import { tm } from "../i18n"
import {
  buildFallbackReport,
  classifyUnreportedTurn,
  isLocalOrAcpEngine,
  combineTaskUpdates,
  TASK_UPDATE_PREFIX,
  extractAssistantTextFromMessages,
  formatTaskUpdate,
  statusAfterTurn,
  type UnreportedReason,
} from "./brief"
import { getTaskChangedFiles, headCommit, isInsideGitRepo, snapshotTaskBaseline, type TaskBaseline } from "./git"
import {
  getOrchestratorSubChat,
  isProjectChat,
  getTask,
  getTaskByChat,
  listTasksWithStatus,
  listTasks,
  touchTaskActivity,
  updateTask,
} from "./repository"
import { getTaskExecutionView, getTaskExecutionViews } from "./execution-view"
import { isProjectTaskProvider, type ProjectTaskProvider, type ProjectTaskView, type TaskReport } from "./types"
import { isOpenAICompatibleProviderId } from "../../../shared/openai-compatible"
import type { ReasoningSelection } from "../../../shared/model-config"
import { isStorableSubChatProvider } from "../runs/sub-chat-engine"
import { lastOwnerReasoning } from "./task-reasoning"
import { isTaskEffort, taskEffortSelection } from "../../../shared/task-effort"
import { originOfTaskUpdates, originStatusOfTaskStatus, type AgentOrigin } from "../../../shared/agent-origin"
import { buildDelegationText, hubNotices, HUB_DELEGATION_KIND, relayDelegationAnswer, rememberDelegation, routeTaskUpdateToHub } from "./hub-link"
import { heldMessages } from "../runs/held-messages"
import { isAgentProviderId, PROVIDER_LABELS } from "../../../shared/provider-policy"
import { parseLimitError, type LimitErrorInfo } from "../../../shared/usage-limits-parse"
import { INTERRUPTED_BY_RESTART, takeStartupTaskRecovery } from "../runs/recovery"
import { kv } from "../db/kv"
import {
  clearTaskCancelActor,
  clearTaskDismissed,
  clearTaskWaiting,
  countTaskNudge,
  durableWaitings,
  getTaskWaiting,
  loadTaskBaseCommit,
  loadTaskBaseline,
  markHeldNotified,
  markTaskCancelActor,
  markTaskDismissed,
  resetTaskNudges,
  saveTaskBaseCommit,
  saveTaskBaseline,
  setTaskWaiting,
  taskCancelActors,
  taskNudgeCount,
  type TaskCancelActor,
  type TaskWaiting,
} from "./attention-marks"
import { holdsLockWhileWaiting, lockIsFreeFor, releaseTaskLocks, sweepLocks, type LockContext } from "./release-lock"
import {
  evaluateWake,
  isOwnerReviewWait,
  MAX_CONDITION_WAKES,
  waitingFromBackgroundExit,
  NO_REPORT_NUDGE,
  trailingScheduleWakeup,
  waitingFromReport,
  waitingFromWakeup,
  wakeMessage,
  type WakeProbe,
} from "./waiting"
import { taskActionPolicy } from "./task-policy"
import { BUDGET_NUDGE_MESSAGE, budgetNudgeDue } from "./time-budget"
import {
  checkTaskModel,
  defaultCatalogLoader,
  modelSubstitutionNotice,
  parseModelId,
  type CatalogLoader,
  type ModelCheck,
} from "./model-catalog"
import { checkDependsOn, getSubChatEngine, setTaskEngine, setTaskDependsOn } from "./repository"
import {
  engineSlotCap,
  getProjectTaskLimit,
  getSlotTaskCap,
  HEADROOM_TIMEOUT_MS,
  loadEngineHeadroom,
  whenHeadroomSourceReady,
  withinTimeout,
  type EngineHeadroom,
  type EngineSlotCap,
} from "./concurrency"
import { slotKeyOf } from "./slot-key"
import { gateTaskEngine, gateWanted } from "./engine-gate"
import { getEffectiveRoutingPolicy } from "../subagents/routing-store"
import { childrenOnSlot } from "../subagents/child-slots"
import { MAX_CHILDREN_GLOBAL } from "../subagents/limits"
import { describeDependencyMerge, mergeDependencyWork, type DependencyWork } from "./git"
import { chatsWithLiveBackground, hasAnyLiveClaudeTail, onBackgroundFollowUpStarted, stopClaudeTailsOf, takeBackgroundExit, type BackgroundFollowUpStart } from "../engines/claude/background-tail"
import { questionBroker, type BrokerHost, type QuestionBroker } from "./question-broker"
import {
  addPendingMessage, chatsWithUndeliveredInbox, discardUndeliveredInbox, enqueueInbox, getQuestion, listPendingMessages, listUndeliveredInbox,
  listQuestions, markInboxDelivered, removePendingMessages, taskIdsWithPendingMessages, UNANSWERED_STATES, type InboxKind,
} from "./question-store"
import { SUPERVISOR_PREFIX, superviseProject, type SupervisedTask } from "./supervisor"
import {
  beginDrain, clearAutoResume, DRAIN_MESSAGE, DRAIN_ORCHESTRATOR_WAIT_MS, DRAIN_RESUME_NOTE, DRAIN_TOOL_WAIT_MS, drainState, endDrainState, isDraining,
  DRAIN_FOLLOWUP_NOTE, DRAIN_ORCHESTRATOR_CUT_NOTE, markOrchestratorCut, setAutoResume, takeAutoResume, takeOrchestratorCut,
  UNCERTAIN_RESUME_NOTE, type DrainState,
  addDrainStoppedChatChild, addDrainStoppedChild, clearDrainStoppedChildren, takeDrainStoppedChatChildren, DRAIN_CHILD_REASON, drainChildrenNote, isChildRun, takeDrainStoppedChildren,
} from "./drain"
import { listAgentProcesses } from "../agent-processes/service"
import { withParentWake } from "../subagents/parent-wake"
import { subChatColumns, transcriptsSync, type SubChatRow } from "../transcripts/store"

const STALL_AFTER_MS = 10 * 60_000
const STALL_CHECK_INTERVAL_MS = 60_000
/** A tool call that is still running is a reason not to flag a task as stalled, up to this long. */
const LIVE_TOOL_CALL_GRACE_MS = 45 * 60_000 // the longest; a tool with its own short timeout has less (tool-grace.ts)
/** A reading that says a provider's window is used up, with no run failed on it, is asked again this often. */
const ADVISORY_REPROBE_MS = 5 * 60_000
const ACTIVITY_WRITE_INTERVAL_MS = 30_000
const BUSY_RETRY_MS = 5_000
/** How long a restart pass waits for the usage-limits runtime before it schedules without headroom. */
const HEADROOM_STARTUP_WAIT_MS = 15_000
/** A queued task stuck behind a limited engine this long is reported to the main chat once. */
const LIMITED_ENGINE_NOTICE_MS = 5 * 60_000
/** The start of a failed-without-starting reason (a prerequisite that can never be done), also how such a task is recognised. */
const BLOCKED_REASON_PREFIX = "Not started: the task it depends on"

export type ProjectOrchestratorEvent =
  | { type: "tasks-changed"; orchestratorChatId: string; projectId: string; taskId?: string }
  | { type: "run-changed"; chatId: string; subChatId: string; active: boolean }
  /** A run of this chat changed status (subagents and chat turns included): the «Фоновые» run list is stale. */
  | { type: "runs-changed"; chatId: string }

export const projectOrchestratorEvents = new EventEmitter()
projectOrchestratorEvents.setMaxListeners(100)

function emit(event: ProjectOrchestratorEvent): void {
  projectOrchestratorEvents.emit("event", event)
}

function parseMessages(raw: string | null | undefined): any[] {
  try {
    const parsed = JSON.parse(raw ?? "[]")
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function userText(message: any): string {
  if (!message || !Array.isArray(message.parts)) return ""
  return message.parts
    .filter((p: any) => p?.type === "text" && typeof p.text === "string")
    .map((p: any) => p.text)
    .join("\n")
}

// ── Engine turn (headless) ─────────────────────────────────────────────────

export interface EngineTurnInput {
  chatId: string
  subChatId: string
  prompt: string
  /** A task's engine, or the project main chat's own: that one may be an API or local model (`openai:<id>`). */
  provider: ProjectTaskProvider | `openai:${string}`
  model?: string | null
  /** A chat's own reasoning selection, for a turn that carries no task level (`effort`). */
  reasoning?: ReasoningSelection
  /** The task's reasoning level, `ultra` or `ultra:<level>` (Codex carries the level in the model id; Claude gets `--effort`, Kimi its `thinking` option). */
  effort?: string | null
  mode: "plan" | "agent"
  cwd: string
  projectPath?: string
  sessionId?: string | null
  onChunk?: (chunk: any) => void
  /** An automatic turn: never takes the sub-chat from a turn that is running (the owner's message always goes first). */
  onlyIfIdle?: boolean
  /** The prompt is not the owner's: stored on the user message so the chat shows it as an agent row. */
  origin?: AgentOrigin
  /** The kind of chat the run belongs to (default: a project task). */
  target?: RunTarget
}

export interface EngineTurnHandle {
  /** `cancelled`: the run ended as cancelled (someone stopped it), not as a failure of the engine. */
  done: Promise<{ failed: boolean; errorText: string | null; cancelled?: boolean }>
  cancel(): void
  /** The durable run the turn runs as (runs.id); test doubles may leave it out. */
  runId?: string
}

/** One active run per sub-chat, whatever the provider (RunRegistry slot). */
async function isSubChatStreaming(subChatId: string): Promise<boolean> {
  return getRunRegistry().isActive(subChatId)
}

/**
 * Run one chat turn in the main process as a durable run (server-runtime
 * slice S12): the same `start*Run` acceptance the renderer's `*.chat`
 * procedures use, with target `project-task`, then a registry viewer. The
 * engines persist user and assistant messages, publish workspace turns and
 * register remote control, so a headless turn is indistinguishable from a
 * renderer-driven one — and the runner no longer needs a tRPC context or a
 * window. The handle owns the run: `cancel()` cancels it explicitly.
 */
export async function startEngineTurn(input: EngineTurnInput): Promise<EngineTurnHandle> {
  const runId = crypto.randomUUID()
  // A fresh id per headless submission (today's semantics: a repeated prompt
  // is deduplicated against the transcript's trailing user message, never
  // against an earlier run).
  const clientMessageId = crypto.randomUUID()
  const base = {
    subChatId: input.subChatId,
    chatId: input.chatId,
    prompt: input.prompt,
    cwd: input.cwd,
    ...(input.projectPath ? { projectPath: input.projectPath } : {}),
    mode: input.mode,
    ...(input.model ? { model: input.model } : {}),
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.reasoning ? { reasoning: input.reasoning } : {}),
  }
  const options = { clientMessageId, target: input.target ?? ("project-task" as const), ...(input.onlyIfIdle ? { onlyIfIdle: true } : {}) }
  let started: StartRunResult
  const { startEngineRun } = await import("../runs/engine")
  if (isOpenAICompatibleProviderId(input.provider)) {
    const { openaiCompatibleAdapter } = await import("../openai-compatible/chat")
    // A managed local model that was stopped (idle) starts now, as for the owner's own message.
    await (await import("../local-models/idle")).ensureLocalModelForProvider(input.provider)
    const model = input.model || (await (await import("../openai-compatible/config")).getOpenAICompatibleProvider(input.provider)).models[0]!
    started = await startEngineRun(openaiCompatibleAdapter, { ...base, runId, providerId: input.provider, userMessageId: clientMessageId, model }, options)
  } else if (input.provider === "claude-code") {
    const { claudeAdapter } = await import("../engines/claude/adapter")
    started = await startEngineRun(claudeAdapter, {
      ...base,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      // The adapter maps it with the model's own levels (claudeEffortOptions), as a chat's level.
      ...(isTaskEffort(input.effort) ? { effort: input.effort } : {}),
    }, options)
  } else {
    const { acpAdapter } = await import("../engines/acp/adapter")
    // Codex has the level in the exact model id, so only its fanned-out «Ультракод» (a model without
    // `[ultra]`) travels as a selection; the other ACP agents take the level as their thought-level option.
    const selection = taskEffortSelection(input.effort)
    const reasoning = input.provider !== "codex" ? selection : selection?.ultra ? { level: null, ultra: true } : null
    started = await startEngineRun(acpAdapter, { ...base, runId, engine: input.provider, ...(reasoning ? { reasoning } : {}) }, options)
  }

  const registry = getRunRegistry()
  let errorText: string | null = null
  let attachment: RunAttachment | null = null
  try {
    attachment = registry.attach(started.runId, 0, {
      next: (event) => {
        if (event.type !== "event") return
        const chunk: any = event.event
        if (chunk?.type === "error") {
          errorText = String(chunk.errorText || "Engine error")
        }
        try {
          input.onChunk?.(chunk)
        } catch (error) {
          console.warn("[project-orchestrator] chunk handler failed:", error)
        }
      },
      complete: () => {},
    })
  } catch (error) {
    console.warn("[project-orchestrator] could not attach to run:", error)
  }
  const done = registry.whenFinished(started.runId).then((record) => {
    attachment?.detach()
    if (errorText === null && record.status === "failed") {
      errorText = record.errorText ?? "Engine error"
    }
    return { failed: errorText !== null, errorText, ...(record.status === "cancelled" ? { cancelled: true } : {}) }
  })
  return {
    runId: started.runId,
    done,
    cancel: () => {
      // The intent first: the engine process that dies of this is a cancel, not a crash.
      markCancelIntent(input.subChatId)
      if (!errorText) errorText = "Cancelled"
      registry.cancel(started.runId, "Cancelled")
    },
  }
}

// ── Runner ─────────────────────────────────────────────────────────────────

interface RunningTask {
  taskId: string
  projectId: string
  /** The engine the turn runs on. */
  provider: string
  /** What the engine's slot is counted by (a local model: its server). */
  slotKey: string
  chatId: string
  subChatId: string
  handle: EngineTurnHandle | null
  cancelled: boolean
  /** Stopped by «Отметить решённым»: the task is already `done`. */
  resolved?: boolean
  /** Stopped to continue on another engine (`reassignTask`): the task is not cancelled, the caller settles it. */
  reassigning?: boolean
  /** Rows of `task_pending_messages` this run holds in `redirect` / `afterTurn`, removed when delivered. */
  pendingIds: string[]
  /** Rows this turn's prompt is built from: dropped only once the turn has started, so a failed start keeps them. */
  carried?: string[]
  lastActivity: number
  lastActivityWrite: number
  /** When this turn began (epoch ms). */
  startedAtMs?: number
  waitingForUser: boolean
  /** Follow-ups that interrupt the current turn and continue right away. */
  redirect: string[]
  /** A follow-up queued for the end of the turn came from an owner (no origin): then the merged message is not marked as an agent's. */
  afterOwner?: boolean
  afterOrigin?: AgentOrigin
  /** Follow-ups delivered once the current turn has finished. */
  afterTurn: string[]
  /** The report stored when this turn began: an earlier turn's, not this one's. */
  reportBefore: TaskReport | null
  /** The task was finished (done, own completed report) when this follow-up chain began: only then a drain keeps it done. */
  finishedBefore?: boolean
  /** A question to the owner timed out in this turn: the turn ended for lack of an answer, not because the work was finished. */
  questionExpired?: boolean
  /** Who stopped the turn (owner, main agent, system), for the cancel record. */
  cancelActor?: TaskCancelActor
}

export type TaskMessageDelivery = "interrupt" | "after_turn"

/** What `sendToTask` did with a message: how it was delivered and what happens next. */
export interface TaskDeliveryInfo {
  mode: "interrupt" | "after_turn" | "started" | "after_foreign_run" | "stored_until_start"
  /** The message waits for the end of the turn that is running (it is not lost: it is sent when that turn ends). */
  queued: boolean
  note: string
}

export type TaskSendResult = ProjectTaskView & { delivery?: TaskDeliveryInfo }

/** Thrown when a message goes to a cancelled task: it never reopens one, and the message says how to run it again. */
export class TaskCancelledError extends Error {
  readonly cancelledBy: TaskCancelActor | null
  constructor(taskId: string, cancelledBy: TaskCancelActor | null) {
    const who = cancelledBy ? ` by ${cancelledBy === "owner" ? "the owner" : cancelledBy === "main_agent" ? "the main agent" : cancelledBy === "restart" ? "a server restart" : "Gora"}` : ""
    super(`The task was cancelled${who}, so a message does not reopen it. To run it again in its own chat and worktree use action=retry {taskId: "${taskId}"` +
      `${cancelledBy === "owner" || cancelledBy === null ? ", ownerApproved: true after the owner agreed" : ""}}; otherwise create a new task.`) // i18n-ignore: model-facing tool error
    this.name = "TaskCancelledError"
    this.cancelledBy = cancelledBy
  }
}

/** A correction or follow-up sent down to a task by the project's main chat. */
const MAIN_CHAT_ORIGIN: AgentOrigin = { kind: "agent", from: "main chat", status: "info" }
/** Gora's own messages to a task (the one nudge after a turn without a report, a wake-up). */
const GORA_ORIGIN: AgentOrigin = { kind: "agent", from: "Gora", status: "info" }

const REDIRECT_PREFIX =
  "[Correction from the project's main chat. Your previous turn was interrupted only to deliver this message — keep everything you already did (files, notes, findings) and continue from where you stopped, applying this:]"

const AFTER_TURN_PREFIX =
  "[Messages from the project's main chat, sent while your previous turn was running or before you were moved or restarted — keep everything you already did and continue from where you stopped, applying them:]"

/** The block that carries stored messages into a turn: a correction when any of them interrupted, else plain follow-ups. */
export function pendingMessagesBlock(rows: ReadonlyArray<{ delivery: "interrupt" | "after_turn"; text: string }>): string {
  const prefix = rows.some((row) => row.delivery === "interrupt") ? REDIRECT_PREFIX : AFTER_TURN_PREFIX
  return `${prefix}\n\n${rows.map((row) => row.text).join("\n\n---\n\n")}`
}

interface OrchestratorState {
  running: boolean
  handle: EngineTurnHandle | null
  retryTimer: NodeJS.Timeout | null
  /** The window in which updates arriving one after another become one turn. */
  coalesceTimer: NodeJS.Timeout | null
  /** The project was stopped: an interrupted automatic turn is not put back. */
  stopping: boolean
}

/** Updates arriving within this window after the first one are one orchestrator turn. */
export const ORCHESTRATOR_COALESCE_MS = 20_000
const MAX_DIGEST_LINES = 12

export interface ProjectTaskRunnerDependencies {
  startTurn?: (input: EngineTurnInput) => Promise<EngineTurnHandle>
  isStreaming?: (subChatId: string) => Promise<boolean>
  /** Provider model catalog (validation before every task turn). */
  loadCatalog?: CatalogLoader
  /** The whole provider catalog (the routing policy ranks every engine); the subagent catalog by default. */
  loadFullCatalog?: () => Promise<import("../../../shared/subagent-selection").SubagentCatalog>
  /** How long task updates are gathered into one orchestrator turn (default 20 s; 0 = at once). */
  coalesceMs?: number
  /** How long an automatic orchestrator turn waits before looking again when the owner's turn holds the chat (default 5 s). */
  busyRetryMs?: number
  /** «Параллельных задач в проекте» (Settings); read on every scheduling pass. */
  projectLimit?: () => number
  /** Usage-limit headroom of the given engines (a limited engine gets no new slots). */
  loadHeadroom?: (providers: readonly string[]) => Promise<Map<string, EngineHeadroom>>
  /** The question broker this runner serves (default: the shared one, bound to the shared runner). */
  broker?: QuestionBroker
  /** Ask the usage-limits runtime to read one provider's limit again (default: its own poll). */
  probeLimit?: (provider: string) => Promise<void>
  /** The process groups agents have running (default: the janitor's scan); a task whose process tree is busy is not silent. */
  processGroups?: () => ReadonlyArray<{ chatId: string | null; kind: string; startedAt: number }>
  /** Runs of any kind that are active now (default: the runs table); the drain is done when there are none. */
  activeRuns?: () => Array<{ id: string; status: string; target: string; parentRunId?: string | null; chatId?: string | null }>
  /** The run registry the drain stops helpers through (default: the shared one). */
  runRegistry?: () => Pick<RunRegistry, "listActive" | "cancel" | "oldestLiveToolCallAgeForRuns" | "getInput">
  /** How a message waits for a turn of the task chat that is already running (tests shorten it). */
  turnWait?: { pollMs?: number; maxMs?: number }
}

/** Where a queued task stands: what it waits for, and its place in line. */
export interface TaskQueueInfo {
  /** Held, not failed: every open prerequisite was cancelled. */
  held?: boolean
  /** 1-based place among the project's queued tasks waiting for the same engine slot (and no other task); null while it waits for other tasks. */
  position: number | null
  /** One plain sentence: why it is not running yet, or that it starts now. */
  reason: string
  /** Prerequisites not done yet. */
  blockedBy: Array<{ taskId: string; title: string; status: string; implicit: boolean }>
  projectRunning: number
  projectLimit: number
  engine: { provider: string; running: number; cap: number; note?: string } | null
}

/** Free slots of one engine, and of the project as a whole. */
export interface EngineSlotView {
  provider: string
  running: number
  cap: number
  free: number
  /** Task children (subagents) running on this engine's server now: counted apart from the project's tasks (`running`). */
  children?: number
  /** How many children this engine takes at once (its own cap, apart from the task cap above). */
  childCap?: number
  note?: string
  /** Usage windows with their reset times (subscription engines): when more room opens. */
  usage?: EngineUsageView
}
export interface EngineUsageView {
  usedPercent: number | null
  /** ISO time the provider's limit lifts, when it is stopped. */
  limitedUntil?: string
  windows?: { kind: string; usedPercent: number | null; resetsAt: string | null }[]
}

function usageView(headroom: EngineHeadroom | undefined): { usage?: EngineUsageView } {
  if (!headroom) return {}
  const windows = (headroom.windows ?? []).map(window => ({
    kind: window.kind,
    usedPercent: window.usedPercent == null ? null : Math.round(window.usedPercent),
    resetsAt: window.resetsAt ? new Date(window.resetsAt).toISOString() : null,
  }))
  return {
    usage: {
      usedPercent: headroom.usedPercent == null ? null : Math.round(headroom.usedPercent),
      ...(headroom.limited && headroom.until ? { limitedUntil: new Date(headroom.until).toISOString() } : {}),
      ...(windows.length ? { windows } : {}),
    },
  }
}
export interface ProjectSlotsView {
  project: { running: number; queued: number; limit: number; free: number }
  engines: EngineSlotView[]
}

/** Result of a task action that may have swapped a dead model for a live one. */
export interface ModelSubstitution {
  from: string
  to: string
  notice: string
}

export type TaskActionResult = ProjectTaskView & { modelSubstitution?: ModelSubstitution }

/** Statuses «Повторить» accepts: no turn of the task is in flight (a queued one: to give it another engine). */
const RETRYABLE_STATUSES = new Set(["failed", "needs_input", "stalled", "queued"])

/** Why an engine takes no new task now. */
function engineBusyReason(provider: string, running: number, engine: EngineSlotCap, shared: boolean): string {
  if (engine.cap === 0) return `${provider} takes no new tasks now (${engine.note ?? "limited"})`
  const scope = shared ? (engine.kind === "local" ? " (all projects and subagents share this local server)" : " (counted over all projects)") : ""
  return `${provider} runs ${running} of ${engine.cap} tasks${scope}${engine.note ? ` (${engine.note})` : ""}`
}

/** Dependency merges already done, so a retried or resumed dependent merges its prerequisites exactly once. */
const dependenciesMergedKey = (taskId: string) => `task_dependencies_merged:${taskId}`
function dependenciesMerged(taskId: string): boolean {
  try { return kv.get(dependenciesMergedKey(taskId)) === "1" } catch { return false }
}
function markDependenciesMerged(taskId: string): void {
  try { kv.set(dependenciesMergedKey(taskId), "1") } catch { /* a merge of finished branches is idempotent */ }
}

/** What a task update says beyond the task itself (see `formatTaskUpdate`). */
type TaskUpdateExtra = Pick<Parameters<typeof formatTaskUpdate>[0], "limit" | "earlierReport" | "unreported" | "note"> & { report?: TaskReport | null }

const sameReport = (a: TaskReport | null, b: TaskReport | null): boolean => JSON.stringify(a) === JSON.stringify(b)

/** How many times a task that ended while subagents still ran waits for them before settling. */
const MAX_CHILD_SETTLE_ROUNDS = 3

/** The owner-facing reason a task is parked without a result (stored as its `lastError`). */
function unreportedReason(reason: UnreportedReason): string {
  return tm(`srvMisc.orchestrator.unreported.${reason}`)
}

/** What the main chat is told about a turn that ended without a result (model-facing). */
function unreportedNote(reason: UnreportedReason): string {
  switch (reason) {
    case "question_expired":
      return "The turn ended because its question to the owner got no answer in time. The work is NOT finished and the question is still open: answer it with action=send if you can, or ask the owner."
    case "empty_result":
      return "Empty result: the agent ended its turn with one short line, no task_report and no changes of its own, so the task is NOT done. This is common for small local or ACP models. Send it again with a concrete instruction (action=send), or retry it on a stronger engine (action=retry {provider})."
    default:
      return "The agent ended its turn without calling task_report and without any change of its own, so the task is NOT done (it may be waiting for something, or have stopped early). Read what it left (action=get), then continue it with action=send, retry it, or mark it done yourself."
  }
}

const IDLE_STATE_KEY = "idle_watchdog_state"
/** How many times a task interrupted by a restart is put back in the queue by Gora itself. */
const MAX_RESTART_RESUMES = 2
/** The resumes count only inside this window: two cuts in half an hour is a crash loop, one a day apart is not. */
const RESTART_RESUME_WINDOW_MS = 30 * 60_000
const wakeOnDoneKey = (taskId: string) => `task_wake_on_done:${taskId}`
/** The main chat asked for a turn when this task finishes, even if it finishes cleanly. */
export function wakeOnDoneRequested(taskId: string): boolean {
  try { return kv.get(wakeOnDoneKey(taskId)) === "1" } catch { return false }
}
export function requestWakeOnDone(taskId: string): void {
  try { kv.set(wakeOnDoneKey(taskId), "1") } catch { /* best effort: the last-open-task rule still wakes the chat */ }
}

const restartResumeKey = (taskId: string) => `task_restart_resumes:${taskId}`
function restartResumes(taskId: string): number {
  try {
    const [count, at] = (kv.get(restartResumeKey(taskId)) ?? "").split("@").map(Number)
    if (!count) return 0
    // An old value without a time (written before the window existed) counts as now.
    return at && Date.now() - at > RESTART_RESUME_WINDOW_MS ? 0 : count
  } catch { return 0 }
}
function countRestartResume(taskId: string): void {
  try { kv.set(restartResumeKey(taskId), `${restartResumes(taskId) + 1}@${Date.now()}`) } catch { /* the cap is best effort */ }
}

function resetRestartResumes(taskId: string): void {
  try { if (restartResumes(taskId) > 0) kv.set(restartResumeKey(taskId), "0") } catch { /* best effort */ }
}

export class ProjectTaskRunner {
  private readonly startTurn: (input: EngineTurnInput) => Promise<EngineTurnHandle>
  private readonly isStreaming: (subChatId: string) => Promise<boolean>
  private readonly loadCatalog: CatalogLoader
  private readonly loadFullCatalog: () => Promise<import("../../../shared/subagent-selection").SubagentCatalog>
  private readonly projectLimit: () => number
  private readonly coalesceMs: number
  private readonly busyRetryMs: number
  private readonly loadHeadroom: (providers: readonly string[]) => Promise<Map<string, EngineHeadroom>>
  private pumping = false
  private pumpAgain = false
  /** After a restart: scheduling waits for the usage-limits runtime, whose readings every slot check needs. */
  private startupGate: Promise<void> | null = null
  private readonly headroomInjected: boolean
  readonly broker: QuestionBroker
  /** Supervisor findings already told to a main chat: key → when (a finding that is still true is told again only after a long time). */
  private readonly supervisorNotified = new Map<string, number>()
  /** The idle watchdog: nudges sent to a task since it last made progress, and findings already told (key -> when). */
  private readonly idleNudges = new Map<string, { count: number; at: number }>()
  private readonly idleTold = new Map<string, number>()
  private readonly idleToldCount = new Map<string, number>()
  private idleStateLoaded = false
  private readonly turnWait: { pollMs: number; maxMs: number }
  private readonly probeLimit: (provider: string) => Promise<void>
  /** Providers whose limit reads as used up (only a reading): when it was last asked again. */
  private readonly advisoryProbedAt = new Map<string, number>()
  /** The task status an inbox row announced (only `needs_input` and `stalled` go stale; lost on restart, then the row is told as is). */
  private readonly announcedStatus = new Map<string, string>()
  /** Queued tasks stuck behind a limited engine: since when, and whether the main chat was told. */
  private readonly limitedSince = new Map<string, { since: number; notified: boolean }>()
  /** Model substitutions and engine handovers not yet announced in a turn of that task. */
  private readonly pendingModelNotices = new Map<string, string>()
  private readonly processGroups: NonNullable<ProjectTaskRunnerDependencies["processGroups"]>
  private readonly activeRunsOf: NonNullable<ProjectTaskRunnerDependencies["activeRuns"]>
  /** Drain: tasks told to save and stop (their turn's end parks them), and tasks parked by it. */
  private readonly drainTold = new Set<string>()
  private readonly drained = new Set<string>()
  private drainTimer: NodeJS.Timeout | null = null
  /** Helper runs (subagents, workflow agents, API-agent children) the drain stopped with their task. */
  private readonly drainChildStopped = new Set<string>()
  private readonly runRegistryOf: NonNullable<ProjectTaskRunnerDependencies["runRegistry"]>

  constructor(dependencies: ProjectTaskRunnerDependencies = {}) {
    this.startTurn = dependencies.startTurn ?? startEngineTurn
    this.isStreaming = dependencies.isStreaming ?? isSubChatStreaming
    this.loadCatalog = dependencies.loadCatalog ?? defaultCatalogLoader
    this.loadFullCatalog = dependencies.loadFullCatalog ?? (async () => (await import("../subagents/catalog")).getSubagentCatalog())
    this.projectLimit = dependencies.projectLimit ?? (() => getProjectTaskLimit())
    this.coalesceMs = dependencies.coalesceMs ?? ORCHESTRATOR_COALESCE_MS
    this.busyRetryMs = dependencies.busyRetryMs ?? BUSY_RETRY_MS
    this.loadHeadroom = dependencies.loadHeadroom ?? loadEngineHeadroom
    this.headroomInjected = Boolean(dependencies.loadHeadroom)
    this.broker = dependencies.broker ?? questionBroker
    this.processGroups = dependencies.processGroups ?? (() => listAgentProcesses())
    this.activeRunsOf = dependencies.activeRuns ?? defaultActiveRuns
    this.runRegistryOf = dependencies.runRegistry ?? getRunRegistry
    this.turnWait = { pollMs: dependencies.turnWait?.pollMs ?? TURN_WAIT_POLL_MS, maxMs: dependencies.turnWait?.maxMs ?? TURN_WAIT_MAX_MS }
    // An injected broker (tests) serves this runner; the shared one is bound to the shared runner below.
    if (dependencies.broker) this.broker.bind(this.brokerHost())
    this.probeLimit = dependencies.probeLimit ?? (async (provider) => {
      const { reprobeProviderLimit } = await import("../usage-limits/runtime")
      await reprobeProviderLimit(provider)
    })
  }

  /** What the question broker needs from the runner. */
  brokerHost(): BrokerHost {
    return {
      enqueueForMain: (orchestratorChatId, row) => this.notifyOrchestrator(orchestratorChatId, row.text, {
        decision: row.decision, kind: row.kind, taskId: row.taskId, questionId: row.questionId ?? null, dedupeKey: row.dedupeKey ?? null,
      }),
      sendToTask: (taskId, text, origin) => this.sendToTask(taskId, text, "after_turn", origin),
      taskChanged: (taskId) => {
        const task = getTask(taskId)
        if (task) this.emitTasksChanged(task)
      },
      postStatus: (orchestratorChatId, text) => { postOrchestratorStatus(orchestratorChatId, text) },
      mainBusy: (orchestratorChatId) => {
        const state = this.orchestratorState(orchestratorChatId)
        const subChat = getOrchestratorSubChat(orchestratorChatId)
        return state.running || state.coalesceTimer !== null || Boolean(subChat && getRunRegistry().isActive(subChat.id))
      },
    }
  }

  /**
   * A provider whose window only READS as used up (no run failed on it) holds one task at a time: that cap must not
   * outlive the reading. While it lasts the reading is asked again every few minutes; when it resets, or a probe
   * finds room, the queue is looked at again (rt #3: a stale 100 % held Claude to one slot for hours).
   */
  async reprobeAdvisoryLimits(now = Date.now()): Promise<void> {
    const providers = ["claude-code", "codex", "kimi"]
    const headroom = await this.headroomOf(providers)
    let probed = false
    for (const provider of providers) {
      const reading = headroom.get(provider)
      if (!reading?.limited || !reading.advisory) {
        // The reading is gone (reset, or a run went through): whatever waited for room may start.
        if (this.advisoryProbedAt.delete(provider)) probed = true
        continue
      }
      if (now - (this.advisoryProbedAt.get(provider) ?? 0) < ADVISORY_REPROBE_MS) continue
      this.advisoryProbedAt.set(provider, now)
      await this.probeLimit(provider).catch(() => undefined)
      probed = true
    }
    if (probed && this.queue.length > 0) void this.pump()
  }

  /** A run of `provider` succeeded: if its limit only read as used up, read it again now (the success usually cleared it). */
  private reprobeAfterSuccess(provider: string): void {
    if (!this.advisoryProbedAt.has(provider)) return
    this.advisoryProbedAt.set(provider, Date.now())
    void this.probeLimit(provider).catch(() => undefined).then(() => this.queue.length > 0 ? this.pump() : undefined)
  }

  /** A usage reading that never blocks scheduling: no answer in time means the project limit. */
  private headroomOf(providers: readonly string[]): Promise<Map<string, EngineHeadroom>> {
    return withinTimeout(Promise.resolve().then(() => this.loadHeadroom(providers)), HEADROOM_TIMEOUT_MS, new Map<string, EngineHeadroom>())
  }

  /**
   * Check `model` for `provider` against the current catalog. A dead model is
   * replaced by the closest available one (reasoning suffix kept); an
   * unreachable catalog lets the requested model through unchanged.
   */
  async validateModel(provider: string, model: string | null | undefined): Promise<ModelCheck> {
    return checkTaskModel(provider, model, this.loadCatalog)
  }

  /**
   * Validate the task's engine (or `engine`) and persist a substitute. Returns
   * the substitution so callers can say so in the turn and in the response.
   */
  async ensureTaskModel(
    taskId: string,
    engine?: { provider: ProjectTaskProvider; model?: string | null; effort?: string | null },
    /** `strict`: the owner named this engine, so a model the catalog lacks is refused with the valid ones, never swapped for a similar one. */
    options: { strict?: boolean } = {},
  ): Promise<ModelSubstitution | null> {
    const task = getTask(taskId)
    if (!task) throw new Error("Task not found")
    const current = getSubChatEngine(task)
    const provider = engine?.provider ?? current.provider
    const model = engine ? engine.model ?? null : current.model
    const check = await this.validateModel(provider, model)
    if (check.status === "unavailable") {
      throw new Error(`Model "${check.from}" is not available for ${provider}, and no other model is offered`)
    }
    if (options.strict && engine && check.status === "substituted") {
      throw new Error(`Model "${check.from}" is not available for ${provider}. Available: ${check.available.slice(0, 12).join(", ")}`)
    }
    // A resumed or retried turn whose model is gone: the routing gate picks the engine (policy, limits, catalog), never the
    // nearest model name. Only a different model counts; a level tag the provider does not take (`opus[high]`) is just trimmed.
    if (check.status === "substituted" && !options.strict && parseModelId(check.from).base !== parseModelId(check.model).base) {
      return this.moveFromDeadModel(task, provider, check)
    }
    const nextModel = check.status === "substituted" ? check.model : model ?? null
    if (engine || check.status === "substituted") {
      await setTaskEngine(taskId, { provider, model: nextModel, ...(engine?.effort !== undefined ? { effort: engine.effort } : {}) })
    }
    if (check.status !== "substituted") return null
    const notice = modelSubstitutionNotice(check.from, check.model)
    // The task's next turn says so too (retry, follow-up, engine switch).
    this.pendingModelNotices.set(taskId, notice)
    return { from: check.from, to: check.model, notice }
  }

  /**
   * The task's model is no longer in its provider's catalog. Ask the routing gate which engine takes the work now (the same
   * provider on its own default model, or another one when the owner's rules or a limit say so) and tell the task and the
   * caller. Nothing can take it: the turn is refused with the reason, it never runs on a model nobody chose.
   */
  private async moveFromDeadModel(task: ProjectTaskView, provider: string, check: Extract<ModelCheck, { status: "substituted" }>): Promise<ModelSubstitution> {
    const available = check.available.slice(0, 12).join(", ")
    const catalog = await this.loadFullCatalog().catch(() => null)
    if (!catalog) throw new Error(`Model "${check.from}" is no longer available for ${provider} (available: ${available}), and the engine catalog could not be read to choose another. Send the task to an engine by name.`)
    const gate = gateTaskEngine({ projectId: task.projectId, catalog, policy: getEffectiveRoutingPolicy(task.projectId), current: { provider, model: null, effort: null }, moveWhenLimited: true })
    if (!gate.ok) throw new Error(`Model "${check.from}" is no longer available for ${provider} (available: ${available}), and no other engine can take the task: ${gate.error}`)
    if (!isProjectTaskProvider(gate.provider)) throw new Error(`Model "${check.from}" is no longer available for ${provider}, and routing chose ${gate.provider}, which cannot run project tasks. Send the task to an engine by name.`)
    await setTaskEngine(task.id, { provider: gate.provider, model: gate.model, effort: gate.effort })
    if (gate.provider !== provider) this.addHandoverNotice(task.id, provider, gate.provider)
    const where = `${gate.provider}${gate.model ? ` / ${gate.model}` : " on its own default model"}`
    const notice = `Model "${check.from}" is no longer available for ${provider}. The routing gate continues this task on ${where}${gate.moved ? ` (${gate.moved})` : ""}; it was chosen by the owner's rules and the engine catalog, not by the nearest model name.`
    const previous = this.pendingModelNotices.get(task.id)
    this.pendingModelNotices.set(task.id, previous ? `${notice} ${previous}` : notice)
    return { from: check.from, to: gate.model ?? gate.provider, notice }
  }

  /**
   * Point a task at an engine that was already checked by the routing gate (the main agent's follow-up with provider/model, also on a done task): the next turn
   * runs there, and when the provider changes it is told where the work stands. A running turn is not touched here: the follow-up
   * interrupts it and the continuation starts on this engine.
   */
  async switchTaskEngine(taskId: string, engine: { provider: ProjectTaskProvider; model: string | null; effort: string | null }): Promise<void> {
    const task = getTask(taskId)
    if (!task) throw new Error("Task not found")
    if (task.status === "cancelled") throw new Error("The task was cancelled; create a new task instead")
    const previous = getSubChatEngine(task)
    await setTaskEngine(taskId, { provider: engine.provider, model: engine.model, effort: engine.effort })
    if (engine.provider !== previous.provider) this.addHandoverNotice(taskId, previous.provider, engine.provider)
  }

  private async applyRoutingOnResume(task: ProjectTaskView, ownerTyped: boolean): Promise<void> {
    if (ownerTyped) return
    const policy = getEffectiveRoutingPolicy(task.projectId)
    if (!gateWanted({ policy })) return
    const current = getSubChatEngine(task)
    const catalog = await this.loadFullCatalog().catch(() => null)
    if (!catalog) return
    const gate = gateTaskEngine({ projectId: task.projectId, catalog, policy, current: { provider: current.provider, model: current.model, effort: task.effort ?? null }, moveWhenLimited: true })
    if (!gate.ok) throw new Error(gate.error)
    if (!gate.moved) {
      // Same engine: a stored effort deeper than the owner's ceiling is lowered for this turn on.
      if (gate.effort !== (task.effort ?? null) && isProjectTaskProvider(gate.provider)) {
        await setTaskEngine(task.id, { provider: gate.provider, model: gate.model, effort: gate.effort })
      }
      return
    }
    if (!isProjectTaskProvider(gate.provider)) return
    await setTaskEngine(task.id, { provider: gate.provider, model: gate.model, effort: gate.effort })
    if (gate.provider !== current.provider) this.addHandoverNotice(task.id, current.provider, gate.provider)
    const notice = this.pendingModelNotices.get(task.id)
    this.pendingModelNotices.set(task.id, notice ? `${notice} ${gate.moved}` : gate.moved)
  }

  private addHandoverNotice(taskId: string, from: string, to: string): void {
    const handover = `This task was started on ${from} and continues on you (${to}). If the earlier conversation is not in your context, ` +
      "read the task brief and inspect the working folder (git status, git diff, recent commits) to see what is already done before you continue."
    const notice = this.pendingModelNotices.get(taskId)
    this.pendingModelNotices.set(taskId, notice ? `${notice} ${handover}` : handover)
  }

  private queue: string[] = []
  private running = new Map<string, RunningTask>()
  /** Turns that ended and whose result is being recorded: a message that arrives meanwhile waits behind it. */
  private readonly settling = new Map<string, RunningTask>()
  /** The newest turn of each task: an older one that is still being settled must not write over it. */
  private readonly lastTurn = new Map<string, RunningTask>()
  private orchestrators = new Map<string, OrchestratorState>()
  private headless = new Map<string, string>() // subChatId → chatId
  private stallTimer: NodeJS.Timeout | null = null
  /** Tasks whose turn ended while their subagents still run: the task stays running, so its silence is watched here (`checkStalls`). */
  /** Tasks whose current turn chain is a follow-up of finished work (a redirect keeps the mark across turns). */
  private readonly doneFollowUps = new Set<string>()
  private readonly keptForChildren = new Map<string, { runIds: readonly string[]; since: number; lastActivity: number; stalled: boolean }>()
  private started = false
  private stopFollowUpWatch: (() => void) | null = null

  /**
   * A follow-up turn Gora starts for a task's background work is not a runner turn, so nothing marked the task running while it
   * works: a task parked `needs_input` on its wait showed as waiting for the owner. It is running for the duration of that turn
   * and goes back to its wait when the turn ends without a report (a report sets the status itself, see onReportSubmitted).
   */
  private trackBackgroundFollowUp(event: BackgroundFollowUpStart): void {
    const task = getTaskByChat(event.chatId)
    if (!task || task.status !== "needs_input" || this.running.has(task.id) || this.waking.has(task.id)) return
    // A question that is really open keeps the task waiting on its answer.
    if (this.broker.pending({ taskId: task.id }).length > 0) return
    this.emitTasksChanged(updateTask(task.id, { status: "running", lastError: null, finishedAt: null, lastActivityAt: new Date() }))
    void getRunRegistry().whenFinished(event.runId).catch(() => null).then(() => {
      const current = getTask(task.id)
      if (!current || current.status !== "running" || this.running.has(task.id)) return
      if (getRunRegistry().activeForSubChat(event.subChatId)) return
      this.emitTasksChanged(updateTask(task.id, { status: "needs_input", finishedAt: null, lastActivityAt: new Date() }))
    }).catch((error) => console.warn("[project-orchestrator] follow-up status not restored:", error))
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.stopFollowUpWatch = onBackgroundFollowUpStarted((event) => this.trackBackgroundFollowUp(event))
    // Demo mode: nothing resumes or runs on its own. No recovery (seeded
    // running / stalled / queued tasks stay exactly as they are), no stall watcher.
    if (isDemoMode()) {
      console.log("[project-orchestrator] demo mode: task recovery and the stall watcher are off")
      return
    }
    if (!this.headroomInjected) this.startupGate = whenHeadroomSourceReady(HEADROOM_STARTUP_WAIT_MS)
    try {
      this.recover()
    } catch (error) {
      console.error("[project-orchestrator] recovery failed:", error)
    }
    try {
      this.replayDurableState()
    } catch (error) {
      console.error("[project-orchestrator] replaying the inbox failed:", error)
    }
    this.stallTimer = setInterval(() => this.checkStalls(), STALL_CHECK_INTERVAL_MS)
    this.stallTimer.unref?.()
  }

  /**
   * After a restart: what the main agent was not told yet is told now (the inbox is a table), and messages sent to a
   * running task that its turn never received start a turn of that task (a queued task takes them with its first turn).
   */
  private replayDurableState(): void {
    for (const orchestratorChatId of chatsWithUndeliveredInbox()) this.scheduleFlush(orchestratorChatId)
    // The owner's messages that waited for a turn go first: the Hub's updates wait for them.
    if (heldMessages().length) {
      void import("../trpc/routers/runs").then(({ resumeHeldHubMessages }) => resumeHeldHubMessages())
        .catch((error) => console.warn("[project-orchestrator] could not resume the owner's waiting messages:", error))
    }
    try { hubNotices.resume() } catch (error) { console.warn("[project-orchestrator] could not resume the Hub's updates:", error) }
    for (const taskId of taskIdsWithPendingMessages()) {
      const task = getTask(taskId)
      // A failed task takes them with its retry: a restart does not run it again by itself.
      if (!task || task.status === "cancelled" || task.status === "failed" || task.status === "queued") continue
      if (this.running.has(taskId) || this.settling.has(taskId) || this.queue.includes(taskId)) continue
      const messages = listPendingMessages(taskId)
      if (!messages.length) continue
      void this.runTask(task, pendingMessagesBlock(messages), MAIN_CHAT_ORIGIN, messages.map((message) => message.id))
    }
  }

  stop(): void {
    this.stopFollowUpWatch?.()
    this.stopFollowUpWatch = null
    if (this.drainTimer) clearInterval(this.drainTimer)
    this.drainTimer = null
    if (this.stallTimer) clearInterval(this.stallTimer)
    this.stallTimer = null
    for (const run of this.running.values()) {
      run.cancelActor ??= "restart"
      stopRun(run)
    }
    for (const state of this.orchestrators.values()) {
      state.stopping = true
      if (state.coalesceTimer) clearTimeout(state.coalesceTimer)
      state.coalesceTimer = null
      state.handle?.cancel()
    }
  }

  /** Sub-chats with a main-process turn in flight (renderer shows them live). */
  activeHeadlessSubChats(): Array<{ chatId: string; subChatId: string }> {
    return [...this.headless.entries()].map(([subChatId, chatId]) => ({ chatId, subChatId }))
  }

  isHeadless(subChatId: string): boolean {
    return this.headless.has(subChatId)
  }

  enqueue(taskId: string): void {
    if (!this.queue.includes(taskId) && !this.running.has(taskId)) this.queue.push(taskId)
    void this.pump()
  }

  /** Look at the queue again (the limit changed): whatever now has room starts. */
  enqueueQueued(): void {
    void this.pump()
  }

  private recover(): void {
    // Turns do not survive a restart: interrupted tasks resume from history.
    for (const task of listTasksWithStatus(["running", "stalled"])) {
      // «running» only for a background follow-up turn of a parked task: it goes back to its wait, it is not an interrupted run.
      if (getTaskWaiting(task.id)) { updateTask(task.id, { status: "needs_input" }); continue }
      updateTask(task.id, { status: "queued" })
      // The panel says why it went back to the queue: «прервано перезапуском сервера».
      markTaskCancelActor(task.id, "restart")
    }
    this.resumeTasksParkedByRestart()
    for (const task of listTasksWithStatus(["queued"])) this.queue.push(task.id)
    void this.pump()
  }

  /**
   * Tasks whose run this start found dead (runs/recovery parked them as
   * needs_input). A run that was merely interrupted goes back to the queue and
   * continues from its transcript. One with a tool call of unknown outcome
   * stays parked: nothing is repeated blindly. Either way the main chat gets a
   * task update, so the owner sees what the restart did.
   */
  private resumeTasksParkedByRestart(): void {
    for (const { taskId, uncertain, readOnly, runId } of takeStartupTaskRecovery()) {
      const task = getTask(taskId)
      if (!task || task.status !== "needs_input" || !task.lastError?.startsWith(INTERRUPTED_BY_RESTART)) continue
      markTaskCancelActor(taskId, "restart")
      // The dead run had already submitted its report: the work is finished, only its settling was lost.
      if (task.report && !task.report.generated && task.report.runId === runId) {
        this.onReportSubmitted(taskId)
        continue
      }
      if (uncertain && readOnly && restartResumes(taskId) < MAX_RESTART_RESUMES) {
        // Continued (at most twice in a window), with a note to check what the cut-off call left behind before repeating anything.
        countRestartResume(taskId)
        setAutoResume(taskId, UNCERTAIN_RESUME_NOTE)
        const queued = updateTask(taskId, { status: "queued", lastError: null })
        this.emitTasksChanged(queued)
        this.notifyOrchestrator(task.orchestratorChatId, formatTaskUpdate({
          ...queued,
          note: "The server restarted in the middle of a tool call of this task. Gora put it back in the queue (at most twice within half an hour); it checks what the call left behind and continues. Nothing is needed from you unless it asks. Tell the user in one line.",
        }), { taskId: task.id })
        continue
      }
      if (uncertain) {
        this.notifyOrchestratorForTask(task, {
          note: "The server restarted in the middle of that tool call, so Gora did not continue the task by itself. " +
            "Check what the call left behind (action=get, the task's worktree), then continue the task with action=send, or tell the user what needs their decision.",
        })
        continue
      }
      // A task that was already resumed twice within half an hour and was interrupted again may be what takes the server down:
      // it stays parked for the orchestrator or the owner to decide.
      if (restartResumes(taskId) >= MAX_RESTART_RESUMES) {
        this.notifyOrchestratorForTask(task, {
          note: "The server restarted again while this task was running, after Gora had already continued it twice within half an hour, so Gora did not continue it by itself. " +
            "Check the task (action=get, its worktree), then continue it with action=send, or tell the user what needs their decision.",
        })
        continue
      }
      countRestartResume(taskId)
      setAutoResume(taskId, null)
      const queued = updateTask(taskId, { status: "queued", lastError: null })
      this.emitTasksChanged(queued)
      this.notifyOrchestrator(task.orchestratorChatId, formatTaskUpdate({
        ...queued,
        note: "The server restarted while this task was running. Gora put it back in the queue and it continues from where it stopped; nothing is needed from you. Tell the user in one line.",
      }), { taskId: task.id })
    }
  }

  /** Tasks of the project holding a slot. One parked on a question of the owner is idle: it holds none. */
  private runningCount(projectId: string): number {
    let count = 0
    for (const run of this.running.values()) if (run.projectId === projectId && !run.waitingForUser) count += 1
    return count
  }

  /**
   * Tasks on an engine's slot. A local model's server is one shared resource:
   * every project's tasks and every Task child on it count. A subscription
   * engine's cap comes from the project's limit, so tasks of other projects do
   * not count against it, unless its usage window cut the cap (`shared`): that
   * is the owner's one subscription, spent by all projects.
   */
  private runningOnSlot(key: string, projectId: string, shared: boolean): number {
    let count = 0
    for (const run of this.running.values()) {
      if (run.slotKey !== key || run.waitingForUser) continue
      if (shared || run.projectId === projectId) count += 1
    }
    return shared && key.startsWith("local:") ? count + childrenOnSlot(key) : count
  }

  /** Whether an engine's cap is one every project shares (a local server, or a cap cut by the usage window). */
  private slotIsShared(engine: EngineSlotCap, limit: number): boolean {
    return engine.kind === "local" || engine.ownerCapped === true || engine.cap < limit
  }

  /** The engine a task's next turn runs on (its chat's engine, else the task's own). */
  private engineProviderOf(task: ProjectTaskView): string {
    try {
      return getSubChatEngine(task).provider
    } catch {
      return task.provider
    }
  }

  /**
   * The prerequisites of a queued task: `failed` when a required one can never
   * be done (it was cancelled, or it was itself not started because of one),
   * else the ones still open. A prerequisite that failed on its own (a usage
   * limit, a crash) is open: the task keeps waiting and starts by itself when
   * that one is retried and done. A prerequisite that no longer exists, or
   * that only ordered this task because of overlapping files and failed or
   * was cancelled, holds nothing back.
   */
  private dependencyState(task: ProjectTaskView): {
    failed: ProjectTaskView | null
    /** Required prerequisites that were cancelled: the task is HELD (queued, not failed) until the lead re-points or starts it, or reopens them. */
    held: ProjectTaskView[]
    open: Array<{ task: ProjectTaskView; implicit: boolean }>
  } {
    const open: Array<{ task: ProjectTaskView; implicit: boolean }> = []
    const held: ProjectTaskView[] = []
    for (const dependency of task.dependsOn ?? []) {
      const target = getTask(dependency.taskId)
      if (!target || target.status === "done") continue
      const neverDone = target.status === "cancelled" || (target.status === "failed" && Boolean(target.lastError?.startsWith(BLOCKED_REASON_PREFIX)))
      if (dependency.implicit && (neverDone || target.status === "failed")) continue
      // A cancelled prerequisite no longer fails what waited for it (that was the lead's own cancel turning into a cascade
      // of «failed» tasks to recreate): the dependent is held with the reason, and the lead decides.
      if (target.status === "cancelled") { held.push(target); open.push({ task: target, implicit: false }); continue }
      if (neverDone) return { failed: target, held, open }
      open.push({ task: target, implicit: Boolean(dependency.implicit) })
    }
    return { failed: null, held, open }
  }

  /** Whether a queued task waits only for cancelled prerequisites (nothing running or open will ever release it). */
  private isHeld(task: ProjectTaskView, state = this.dependencyState(task)): boolean {
    return state.held.length > 0 && state.open.every((item) => item.task.status === "cancelled")
  }

  /** The lead is told once per held task and cancelled prerequisite. */
  private noteHeldTasks(): void {
    for (const taskId of this.queue) {
      const task = getTask(taskId)
      if (!task || task.status !== "queued") continue
      const state = this.dependencyState(task)
      for (const dependency of state.held) {
        if (!markHeldNotified(task.id, dependency.id)) continue
        this.notifyOrchestrator(task.orchestratorChatId, `${TASK_UPDATE_PREFIX} "${task.title}" (${task.id}) is HELD, not failed: the task it depends on, "${dependency.title}" (${dependency.id}), was cancelled. ` +
          `Choose: reopen "${dependency.title}" (action=retry {taskId: "${dependency.id}"}) and this task starts after it; or start this one without it (action=send {taskId: "${task.id}", message}); or re-point it (action=retry {taskId: "${task.id}", dependsOn: [...]}); or cancel it.`,
          { taskId: task.id })
      }
    }
  }

  /** A queued task whose required prerequisite was cancelled (or never started): it fails without starting, and the main chat is told. */
  private failBlockedTask(task: ProjectTaskView, dependency: ProjectTaskView): void {
    const reason = `${BLOCKED_REASON_PREFIX}, "${dependency.title}" (${dependency.id}), ${dependency.status === "cancelled" ? "was cancelled" : "was not started either"}.`
    const failed = updateTask(task.id, { status: "failed", lastError: reason, finishedAt: new Date() })
    this.emitTasksChanged(failed)
    this.notifyOrchestratorForTask(failed, {
      note: `${reason} Reopen "${dependency.title}" (action=retry) and this task is queued again by itself; or cancel this one.`,
    })
  }

  /** After a prerequisite runs again: the tasks that were failed only because of it (and theirs, down the chain) go back to the queue. */
  private reviveBlockedDependents(taskId: string, orchestratorChatId: string): void {
    const all = listTasks(orchestratorChatId, { limit: -1 })
    const revive = (id: string) => {
      for (const candidate of all) {
        if (candidate.status !== "failed" || !candidate.lastError?.startsWith(BLOCKED_REASON_PREFIX)) continue
        if (!candidate.lastError.includes(`(${id})`) || !candidate.dependsOn.some(dependency => dependency.taskId === id)) continue
        const queued = updateTask(candidate.id, { status: "queued", lastError: null, finishedAt: null })
        this.emitTasksChanged(queued)
        if (!this.queue.includes(candidate.id)) this.queue.push(candidate.id)
        revive(candidate.id)
      }
    }
    revive(taskId)
  }

  /** Queued tasks that named `taskId` as a required prerequisite, for what an update says about the ones waiting behind it. */
  private waitingDependents(taskId: string): ProjectTaskView[] {
    const waiting: ProjectTaskView[] = []
    for (const id of this.queue) {
      const task = getTask(id)
      if (task?.status === "queued" && task.dependsOn.some(dependency => dependency.taskId === taskId && !dependency.implicit)) waiting.push(task)
    }
    return waiting
  }

  /** How many queued tasks sit downstream of each queued task: what the scheduler starts first. */
  private downstreamCounts(): Map<string, number> {
    const children = new Map<string, string[]>()
    for (const id of this.queue) {
      const task = getTask(id)
      if (!task || task.status !== "queued") continue
      for (const dependency of task.dependsOn) children.set(dependency.taskId, [...(children.get(dependency.taskId) ?? []), id])
    }
    const counts = new Map<string, number>()
    const count = (id: string, seen: Set<string>): number => {
      let total = 0
      for (const child of children.get(id) ?? []) {
        if (seen.has(child)) continue
        seen.add(child)
        total += 1 + count(child, seen)
      }
      return total
    }
    for (const id of this.queue) counts.set(id, count(id, new Set([id])))
    return counts
  }

  /** Whether `task` fits the project limit and its engine's slots now. */
  private slotCheck(
    task: ProjectTaskView,
    provider: string,
    limit: number,
    headroom: Map<string, EngineHeadroom>,
  ): { ok: true } | { ok: false; reason: string; engineLimited?: boolean } {
    const running = this.runningCount(task.projectId)
    if (running >= limit) return { ok: false, reason: `the project runs ${running} of ${limit} tasks at once (Settings → Parallel tasks in a project)` }
    const engine = engineSlotCap(provider, limit, headroom.get(provider) ?? null, getSlotTaskCap(provider, slotKeyOf))
    const shared = this.slotIsShared(engine, limit)
    const onEngine = this.runningOnSlot(slotKeyOf(provider), task.projectId, shared)
    if (onEngine >= engine.cap) {
      return { ok: false, reason: engineBusyReason(provider, onEngine, engine, shared), ...(engine.cap === 0 ? { engineLimited: true } : {}) }
    }
    return { ok: true }
  }

  private async pump(): Promise<void> {
    // Demo mode: queued tasks never start on their own. A drain holds the queue too (the deploy is about to restart).
    if (isDemoMode() || isDraining()) return
    // A restart pass first waits for the usage readings (the usage-limits runtime registers them a little later).
    if (this.startupGate) {
      const gate = this.startupGate
      await gate
      if (this.startupGate === gate) this.startupGate = null
    }
    // One scheduling pass at a time: a call during a pass asks for one more.
    if (this.pumping) {
      this.pumpAgain = true
      return
    }
    this.pumping = true
    try {
      do {
        this.pumpAgain = false
        await this.pumpOnce()
      } while (this.pumpAgain)
    } finally {
      this.pumping = false
    }
  }

  private async pumpOnce(): Promise<void> {
    const handled = new Set<string>()
    this.noteHeldTasks()
    // Dependents of a task that failed fail too, however long the chain.
    for (let changed = true; changed;) {
      changed = false
      for (const taskId of this.queue) {
        if (handled.has(taskId)) continue
        const task = getTask(taskId)
        if (!task || task.status !== "queued") { handled.add(taskId); continue }
        const state = this.dependencyState(task)
        if (!state.failed) continue
        this.failBlockedTask(task, state.failed)
        handled.add(taskId)
        changed = true
      }
    }
    const ready: Array<{ task: ProjectTaskView; provider: string }> = []
    for (const taskId of this.queue) {
      if (handled.has(taskId)) continue
      const task = getTask(taskId)
      if (!task || task.status !== "queued") { handled.add(taskId); continue }
      if (this.dependencyState(task).open.length > 0) continue
      ready.push({ task, provider: this.engineProviderOf(task) })
    }
    if (ready.length > 0) {
      // Critical path first: a task with the most work waiting behind it takes a free slot before one nothing waits for (stable: the queue's order otherwise).
      const downstream = this.downstreamCounts()
      ready.sort((a, b) => (downstream.get(b.task.id) ?? 0) - (downstream.get(a.task.id) ?? 0))
      const limit = this.projectLimit()
      const headroom = await this.headroomOf(ready.map(item => item.provider))
      // From here to the starts nothing awaits, so the counts the checks read are the ones the starts change.
      for (const { task, provider } of ready) {
        if (this.running.has(task.id)) { handled.add(task.id); continue }
        const fresh = getTask(task.id)
        if (!fresh || fresh.status !== "queued") { handled.add(task.id); continue }
        const check = this.slotCheck(fresh, provider, limit, headroom)
        if (!check.ok) {
          this.noteLimitedWait(fresh, provider, check)
          continue
        }
        handled.add(task.id)
        this.limitedSince.delete(task.id)
        void this.runTask(fresh, null)
      }
    }
    this.queue = this.queue.filter(id => !handled.has(id))
    for (const id of [...this.limitedSince.keys()]) if (!this.queue.includes(id)) this.limitedSince.delete(id)
  }

  /** A task that has waited a long time for an engine at its usage limit is reported once, so the main chat can move it. */
  private noteLimitedWait(task: ProjectTaskView, provider: string, check: { ok: false; reason: string; engineLimited?: boolean }): void {
    if (!check.engineLimited) { this.limitedSince.delete(task.id); return }
    const entry = this.limitedSince.get(task.id) ?? { since: Date.now(), notified: false }
    this.limitedSince.set(task.id, entry)
    if (entry.notified || Date.now() - entry.since < LIMITED_ENGINE_NOTICE_MS) return
    entry.notified = true
    const minutes = Math.round((Date.now() - entry.since) / 60_000)
    this.notifyOrchestrator(task.orchestratorChatId, `${TASK_UPDATE_PREFIX} "${task.title}" (${task.id}) is still queued after ${minutes} minutes: ${check.reason}.\n` +
      `It waits for ${provider}'s limit to lift. To run it now, move it to another provider: project_tasks action=retry {taskId: "${task.id}", provider: …} (action=providers lists what is available); otherwise it starts by itself when the limit lifts.`)
  }

  /** The project's task slots: how many run, and how many each of the given engines can still take. */
  async slotsFor(projectId: string, providers: readonly string[]): Promise<ProjectSlotsView> {
    const limit = this.projectLimit()
    const headroom = await this.headroomOf(providers)
    const running = this.runningCount(projectId)
    let queued = 0
    for (const taskId of this.queue) if (getTask(taskId)?.projectId === projectId) queued += 1
    return {
      project: { running, queued, limit, free: Math.max(0, limit - running) },
      engines: [...new Set(providers)].map((provider): EngineSlotView => {
        const engine = engineSlotCap(provider, limit, headroom.get(provider) ?? null, getSlotTaskCap(provider, slotKeyOf))
        const key = slotKeyOf(provider)
        const onEngine = this.runningOnSlot(key, projectId, this.slotIsShared(engine, limit))
        const children = childrenOnSlot(key)
        const childCap = engineSlotCap(provider, MAX_CHILDREN_GLOBAL, headroom.get(provider) ?? null).cap
        return {
          provider, running: onEngine, cap: engine.cap, free: Math.max(0, Math.min(engine.cap - onEngine, limit - running)),
          ...(children ? { children } : {}),
          childCap,
          ...(engine.note ? { note: engine.note } : {}),
          ...usageView(headroom.get(provider)),
        }
      }),
    }
  }

  /** Why a queued task has not started and its place in line; null for a task that is not queued. */
  async queueInfo(taskId: string): Promise<TaskQueueInfo | null> {
    const task = getTask(taskId)
    if (!task || task.status !== "queued") return null
    const limit = this.projectLimit()
    const state = this.dependencyState(task)
    const projectRunning = this.runningCount(task.projectId)
    const blockedBy = state.open.map(item => ({ taskId: item.task.id, title: item.task.title, status: item.task.status, implicit: item.implicit }))
    const provider = this.engineProviderOf(task)
    const headroom = await this.headroomOf([provider])
    const engine = engineSlotCap(provider, limit, headroom.get(provider) ?? null, getSlotTaskCap(provider, slotKeyOf))
    const shared = this.slotIsShared(engine, limit)
    const engineView = { provider, running: this.runningOnSlot(slotKeyOf(provider), task.projectId, shared), cap: engine.cap, ...(engine.note ? { note: engine.note } : {}) }
    if (state.failed) {
      return { position: null, reason: `its prerequisite "${state.failed.title}" ${state.failed.status}; it will be marked failed`, blockedBy, projectRunning, projectLimit: limit, engine: engineView }
    }
    if (this.isHeld(task, state)) {
      const list = state.held.map(item => `"${item.title}" (${item.id})`).join(", ")
      return {
        position: null, held: true, blockedBy, projectRunning, projectLimit: limit, engine: engineView,
        reason: `HELD, not failed: the task it depends on, ${list}, was cancelled. Reopen it (action=retry on it) and this task starts after it; start this one without it (action=send {taskId, message}); re-point it (action=retry {taskId, dependsOn: [...]}); or cancel it`,
      }
    }
    if (blockedBy.length > 0) {
      const list = blockedBy.map(item => `"${item.title}" (${item.status}${item.implicit ? ", shares files" : ""})`).join(", ")
      const stuck = blockedBy.some(item => !item.implicit && ["failed", "needs_input", "stalled"].includes(item.status))
      const tail = stuck
        ? "; a prerequisite that is not running holds this task and everything behind it: retry it, answer it, or cancel it (cancelling fails this task)"
        : `; it starts by itself when ${blockedBy.length === 1 ? "that is" : "they are"} done`
      return { position: null, reason: `waiting for ${list}${tail}`, blockedBy, projectRunning, projectLimit: limit, engine: engineView }
    }
    // Place among this project's queued tasks that wait for the same engine slot, oldest first.
    const key = slotKeyOf(provider)
    let position = 0
    for (const id of this.queue) {
      const other = getTask(id)
      if (!other || other.status !== "queued" || other.projectId !== task.projectId) continue
      if (this.dependencyState(other).open.length > 0) continue
      if (slotKeyOf(this.engineProviderOf(other)) !== key) continue
      position += 1
      if (id === taskId) break
    }
    const check = this.slotCheck(task, provider, limit, headroom)
    const reason = check.ok ? "a slot is free, it starts in a moment" : `${check.reason}; it starts when a slot frees`
    return { position: position || null, reason, blockedBy, projectRunning, projectLimit: limit, engine: engineView }
  }

  /** Resolves when no scheduling pass is running (every queued task that could start has been started). */
  async whenIdle(): Promise<void> {
    for (let i = 0; i < 400 && (this.pumping || this.pumpAgain); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }

  private emitTasksChanged(task: Pick<ProjectTaskView, "orchestratorChatId" | "projectId" | "id">): void {
    // A task that is over holds no release lock any more (a waiter is woken by the next sweep).
    try {
      const status = getTask(task.id)?.status
      if (status === "done" || status === "failed" || status === "cancelled") releaseTaskLocks(task.id, this.lockContext())
    } catch { /* the sweep frees it */ }
    emit({ type: "tasks-changed", orchestratorChatId: task.orchestratorChatId, projectId: task.projectId, taskId: task.id })
  }

  private lockContext(): LockContext {
    return { now: Date.now(), taskStatus: (id) => getTask(id)?.status ?? null }
  }

  private resolveTaskContext(task: ProjectTaskView): {
    cwd: string
    projectPath: string
    baseBranch: string | null
    subChat: Omit<SubChatRow, "messages">
  } | null {
    const db = getDatabase()
    const chat = db.select().from(chats).where(eq(chats.id, task.taskChatId)).get()
    if (!chat) return null
    const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get()
    const subChat =
      (task.taskSubChatId
        ? db.select(subChatColumns.withoutTranscript).from(subChats).where(eq(subChats.id, task.taskSubChatId)).get()
        : null) ??
      db.select(subChatColumns.withoutTranscript).from(subChats).where(eq(subChats.chatId, chat.id)).get()
    if (!subChat || !project) return null
    return {
      cwd: chat.worktreePath || project.path,
      projectPath: project.path,
      baseBranch: chat.baseBranch,
      subChat,
    }
  }

  /**
   * Run one turn of a task. `message` null = first run or resume; otherwise a
   * follow-up from the orchestrator or user.
   */
  private async runTask(task: ProjectTaskView, message: string | null, origin?: AgentOrigin, carried: readonly string[] = []): Promise<void> {
    const context = this.resolveTaskContext(task)
    if (!context) {
      const failed = updateTask(task.id, { status: "failed", lastError: "Task chat no longer exists", finishedAt: new Date() })
      this.emitTasksChanged(failed)
      return
    }
    const { subChat } = context
    const provider = this.engineProviderOf(task)
    const run: RunningTask = {
      taskId: task.id,
      projectId: task.projectId,
      provider,
      slotKey: slotKeyOf(provider),
      chatId: task.taskChatId,
      subChatId: subChat.id,
      handle: null,
      cancelled: false,
      lastActivity: Date.now(),
      startedAtMs: Date.now(),
      lastActivityWrite: 0,
      waitingForUser: false,
      redirect: [],
      afterTurn: [],
      pendingIds: [],
      carried: [...carried],
      reportBefore: task.report,
      finishedBefore: (task.status === "done" && task.report?.status === "completed" && !task.report.generated) ||
        (task.status === "running" && this.doneFollowUps.has(task.id)),
    }
    if (run.finishedBefore) this.doneFollowUps.add(task.id)
    this.running.set(task.id, run)
    this.lastTurn.set(task.id, run)
    // The task runs again: it is no longer «прервано перезапуском».
    if (taskCancelActors([task.id]).get(task.id) === "restart") clearTaskCancelActor(task.id)
    // An automatic continuation (after a drain or a restart) keeps the questions the earlier turn left open: they are
    // answered later, as a message. Any other new turn supersedes them (an answer would arrive too late to matter).
    const autoResume = message === null ? takeAutoResume(task.id) : undefined
    // A turn that starts with a message (held message, retry, replay) overtakes the note: it must not fire on a later start.
    if (message !== null) clearAutoResume(task.id)
    this.drained.delete(task.id)
    if (!autoResume && !this.drainTold.has(task.id)) {
      try { this.broker.supersedeOrphans(task.id) } catch (error) { console.warn("[project-orchestrator] question cleanup failed:", error) }
    }

    const messages = inContext(parseMessages(transcriptsSync().text(subChat.id)))
    const last = messages.findLast((message) => !isServiceJobNote(message))
    let prompt =
      message ??
      autoResume?.note ??
      (last?.role === "user"
        ? userText(last)
        : "Continue working on this task from where you stopped (the previous run was interrupted). When finished, call task_report.")
    // Helpers the drain stopped with this task: its first real turn after the update is told so, once.
    let stoppedKept: ReturnType<typeof takeDrainStoppedChildren> = []
    let turnStarted = false
    if (!isDraining()) {
      const stopped = takeDrainStoppedChildren(task.id)
      stoppedKept = stopped
      if (stopped.length) prompt = `${prompt}\n\n${drainChildrenNote(stopped)}`
    }
    // Messages sent to this task that the interrupted turn never received (a restart), or while it waited in the queue: they come with this turn.
    if (message === null) {
      try {
        const lost = listPendingMessages(task.id)
        if (lost.length) {
          run.carried = lost.map((item) => item.id)
          prompt = `${prompt}\n\n${pendingMessagesBlock(lost)}`
        }
      } catch (error) {
        console.warn("[project-orchestrator] pending task messages not read:", error)
      }
    }

    // The stored report stays: a follow-up that ends without task_report must not wipe the agent's real one.
    const started = updateTask(task.id, {
      status: "running",
      startedAt: task.startedAt ? undefined : new Date(),
      finishedAt: null,
      lastError: null,
      lastActivityAt: new Date(),
    })
    run.reportBefore = started.report
    clearTaskWaiting(task.id)
    this.emitTasksChanged(started)

    let outcome: { failed: boolean; errorText: string | null } = { failed: true, errorText: null }
    try {
      // Another turn of this chat is running (the owner typed in it, a run started outside the runner): this one queues
      // behind it and starts when it ends. It is never a failure (that was a false «failed» update and a wasted turn).
      if (await this.isStreaming(subChat.id)) {
        // The message is stored before the wait (a restart in the middle must not lose it); Gora's own nudges and wakes are not:
        // delivered an hour late they are stale, and the next sweep sends a fresh one if it is still needed.
        let storedId: string | null = null
        if (message !== null && origin?.from !== GORA_ORIGIN.from) {
          try { storedId = addPendingMessage({ taskId: task.id, delivery: "after_turn", text: message, origin: origin ?? null }) } catch { /* best effort */ }
        }
        // That copy holds the whole message, the rows it was built from included.
        if (storedId && run.carried?.length) {
          try { removePendingMessages(run.carried); run.carried = [] } catch { /* best effort */ }
        }
        const waited = await waitForTurnEnd({
          isStreaming: () => this.isStreaming(subChat.id), cancelled: () => run.cancelled,
          tick: () => { run.lastActivity = Date.now() }, pollMs: this.turnWait.pollMs, maxMs: this.turnWait.maxMs,
        })
        if (waited === "timeout") {
          // Hours of one turn: the message is kept for the task's next turn, and the main agent decides.
          const parked = updateTask(task.id, { status: "needs_input", lastError: null, finishedAt: null, lastActivityAt: new Date() })
          this.emitTasksChanged(parked)
          this.notifyOrchestratorForTask(parked, {
            note: "Another turn of this task chat has been running for over half an hour, so the message for the task was kept and the task was parked. Look at the task (action=get); stop the running turn or continue it with action=send.",
          })
          return
        }
        // The turn ended and this one starts with the message itself: the stored copy goes once it has started.
        if (storedId) (run.carried ??= []).push(storedId)
      }
      // Never start a turn on a model the provider no longer offers (it would
      // fail, or hang as "active" until the stall watchdog).
      // The owner's routing policy for turns nobody typed (a recovery, the main agent's message): an engine that is forbidden now or
      // stopped on its limit is replaced inside the rules, or the turn fails with the reason. A line the owner typed keeps its engine.
      // An exit recorded by a turn this runner did not judge (a foreign run) must not turn this turn's «no report» into a wait.
      takeBackgroundExit(subChat.id)
      await this.applyRoutingOnResume(task, message !== null && !origin)
      await this.ensureTaskModel(task.id)
      const notice = this.pendingModelNotices.get(task.id) ?? null
      this.pendingModelNotices.delete(task.id)
      const engineRow = getDatabase().select({ provider: subChats.provider, model: subChats.model })
        .from(subChats).where(eq(subChats.id, subChat.id)).get()
      const current = getTask(task.id) ?? task
      if (run.cancelled) throw new Error("Cancelled")
      // A task working in the project folder itself: remember what was already modified, so the owner's own
      // uncommitted files never show up as this task's changes (rt #1).
      if (context.cwd === context.projectPath && isInsideGitRepo(context.cwd)) await this.ensureBaseline(task.id, context.cwd)
      if (run.cancelled) throw new Error("Cancelled")
      // A task that waited for others gets their finished work in its worktree before its first turn. Done once
      // (a marker, not `startedAt`, which is set before this point): a retry after a failed start, or a resume after
      // a restart, still merges; an old task's later follow-ups do not.
      const mergeNow = task.dependsOn.length > 0 && !dependenciesMerged(task.id) && (message === null || !task.startedAt)
      const dependencyNote = mergeNow ? await this.mergeDependencies(task, context) : null
      if (run.cancelled) throw new Error("Cancelled")
      // Where the worktree starts (after its prerequisites' work was merged in): «files changed» count from here, not from main.
      if (context.cwd !== context.projectPath && !loadTaskBaseCommit(task.id)) {
        const base = await headCommit(context.cwd)
        if (base) saveTaskBaseCommit(task.id, base)
      }
      const notices = [notice, dependencyNote].filter(Boolean).join(" ")
      this.markHeadless(task.taskChatId, subChat.id, true)
      run.handle = await this.startTurn({
        chatId: task.taskChatId,
        subChatId: subChat.id,
        prompt: notices ? `[${notices}]\n\n${prompt}` : prompt,
        ...(origin && message !== null ? { origin } : {}),
        provider: isProjectTaskProvider(engineRow?.provider) ? engineRow!.provider : current.provider,
        model: engineRow?.model ?? current.model,
        effort: current.effort ?? null,
        mode: task.mode,
        cwd: context.cwd,
        projectPath: context.projectPath,
        sessionId: subChat.sessionId,
        onChunk: (chunk) => this.onTaskChunk(run, chunk),
      })
      turnStarted = true
      // The turn has the messages now.
      if (run.carried?.length) {
        try { removePendingMessages(run.carried); run.carried = [] } catch (error) { console.warn("[project-orchestrator] delivered messages not cleared:", error) }
      }
      if (run.cancelled || run.redirect.length) stopRun(run)
      outcome = await run.handle.done
    } catch (error) {
      outcome = { failed: true, errorText: error instanceof Error ? error.message : String(error) }
      // The turn never began: the helpers' note was not delivered, keep it for the next start.
      if (!turnStarted) for (const child of stoppedKept) addDrainStoppedChild(task.id, child)
    } finally {
      this.markHeadless(task.taskChatId, subChat.id, false)
      this.running.delete(task.id)
      // A finished or failed task gets its one budget nudge again if it is ever retried.
      try {
        const ended = getTask(task.id)
        if (ended && (ended.status === "done" || ended.status === "failed" || ended.status === "cancelled")) {
          this.budgetNudged.delete(task.id)
          kv.remove(`task_budget_nudge:${task.id}`)
          // A finished task has no pending work to resume: a stale «helpers were stopped» note must not reach a later turn.
          clearDrainStoppedChildren(task.id)
        }
      } catch { /* best effort */ }
    }

    if (!run.cancelled && run.redirect.length && !isDemoMode()) {
      // Interrupted to deliver a correction: continue in the same session now.
      const next = getTask(task.id)
      if (next && next.status !== "cancelled") {
        const queued = [...run.redirect, ...run.afterTurn]
        void this.runTask(next, `${REDIRECT_PREFIX}\n\n${queued.join("\n\n---\n\n")}`, MAIN_CHAT_ORIGIN, run.pendingIds ?? [])
        return
      }
    }
    this.settling.set(task.id, run)
    try {
      await this.finishTask(task.id, run, outcome, context)
    } catch (error) {
      console.error("[project-orchestrator] finishing task failed:", error)
    }
    if (this.settling.get(task.id) === run) this.settling.delete(task.id)
    this.drainTold.delete(task.id)
    this.doneFollowUps.delete(task.id)
    if (this.continueQueued(task.id, run)) return
    // Nothing will deliver what a cancelled run still held. A task moved to another engine keeps its queued messages:
    // they stay in the table and the new run takes them with its first turn (runTask reads them when it starts).
    if (run.cancelled && !run.reassigning) removePendingMessages([...(run.pendingIds ?? []), ...(run.carried ?? [])])
    void this.pump()
  }

  /** Start the turn for what was queued to follow `run`; false when there is nothing to start here (it stays stored). */
  private continueQueued(taskId: string, run: RunningTask): boolean {
    // Demo mode: no self-continuation after a turn.
    // A drain holds follow-ups: they stay stored (task_pending_messages) and the task takes them with its first turn after it.
    if (run.cancelled || !run.afterTurn.length || isDemoMode() || isDraining()) return false
    // The database may be closed already (shutdown): nothing to continue then.
    let next: ReturnType<typeof getTask> = null
    try { next = getTask(taskId) } catch { /* shutting down */ }
    // Cancelled, or back in the queue (retried meanwhile): the start from the queue takes the stored rows.
    if (!next || next.status === "cancelled" || next.status === "queued") return false
    const live = this.running.get(taskId)
    if (live) {
      this.queueBehind(live, listPendingMessages(taskId).filter((row) => run.pendingIds?.includes(row.id)))
      return false
    }
    void this.runTask(next, run.afterTurn.join("\n\n---\n\n"), run.afterOwner ? undefined : run.afterOrigin, run.pendingIds ?? [])
    return true
  }

  /** Stored messages wait for the end of a turn that is live; never twice (not those it already holds). */
  private queueBehind(live: RunningTask, rows: ReturnType<typeof listPendingMessages>): void {
    for (const row of rows) {
      if (live.pendingIds?.includes(row.id) || live.carried?.includes(row.id)) continue
      ;(live.pendingIds ??= []).push(row.id)
      live.afterTurn.push(row.text)
      if (row.origin) live.afterOrigin = row.origin
      else live.afterOwner = true
    }
  }

  /**
   * Merge the done prerequisites' branches into the task's own worktree; the note for its prompt, or null.
   * Marked done unless the merge itself could not run (then the next start tries again).
   */
  private async mergeDependencies(task: ProjectTaskView, context: { cwd: string; projectPath: string }): Promise<string | null> {
    // A task working in the project folder itself never merges into it.
    if (context.cwd === context.projectPath) { markDependenciesMerged(task.id); return null }
    try {
      const db = getDatabase()
      const works: DependencyWork[] = []
      for (const dependency of task.dependsOn) {
        const target = getTask(dependency.taskId)
        if (!target || target.status !== "done") continue
        const chat = db.select().from(chats).where(eq(chats.id, target.taskChatId)).get()
        let live = this.running.has(target.id) || this.keptForChildren.has(target.id) || this.waking.has(target.id)
        try { live = live || getTaskExecutionView(target).execution.activeRunIds.length > 0 } catch { /* no run metadata: not live */ }
        works.push({ title: target.title, branch: chat?.branch ?? null, worktreePath: chat?.worktreePath ?? null, live })
      }
      if (!works.length) return null
      const note = describeDependencyMerge(await mergeDependencyWork(context.cwd, works))
      // Only when every explicit prerequisite was merged: one still open means a later start has more to bring in.
      if (works.length >= task.dependsOn.filter(dependency => !dependency.implicit).length) markDependenciesMerged(task.id)
      return note
    } catch (error) {
      console.warn("[project-orchestrator] merging prerequisite work failed:", error)
      return null
    }
  }

  private onTaskChunk(run: RunningTask, chunk: any): void {
    const now = Date.now()
    run.lastActivity = now
    // A late chunk of a cancelled turn must not reopen the task.
    if (run.cancelled) return
    const type = chunk?.type
    if (type === "ask-user-question" && !run.waitingForUser) {
      run.waitingForUser = true
      const t = updateTask(run.taskId, { status: "needs_input", lastActivityAt: new Date(now) })
      this.emitTasksChanged(t)
      // The broker stored the question and told whoever is asked first (the main agent, with the question text). Only a
      // question it did not take (not routed) falls back to the plain "needs input" update.
      const routed = typeof chunk.toolUseId === "string" ? this.broker.byToolUse(chunk.toolUseId, run.subChatId) : null
      if (!routed) this.notifyOrchestratorForTask(t)
      // A task parked on the owner's answer holds no slot: whatever waits for one may start now.
      void this.pump()
      return
    }
    // The question went unanswered (stop mode): the turn that follows ends because nobody answered, never because it finished.
    if (type === "ask-user-question-timeout") run.questionExpired = true
    if ((type === "ask-user-question-result" || type === "ask-user-question-timeout") && run.waitingForUser) {
      run.waitingForUser = false
      const t = updateTask(run.taskId, { status: "running", lastActivityAt: new Date(now) })
      this.emitTasksChanged(t)
      return
    }
    const current = getTask(run.taskId)
    if (current?.status === "stalled") {
      const t = updateTask(run.taskId, { status: "running", lastActivityAt: new Date(now) })
      this.emitTasksChanged(t)
      run.lastActivityWrite = now
      return
    }
    if (now - run.lastActivityWrite > ACTIVITY_WRITE_INTERVAL_MS) {
      run.lastActivityWrite = now
      touchTaskActivity(run.taskId, new Date(now))
    }
  }

  /** The baseline of a project-folder task, taken once (when it first starts) and kept for its whole life. */
  private async ensureBaseline(taskId: string, cwd: string): Promise<void> {
    if (loadTaskBaseline<TaskBaseline>(taskId)) return
    const baseline = await snapshotTaskBaseline(cwd)
    if (baseline) saveTaskBaseline(taskId, baseline)
  }

  /**
   * A task's turn ended (done, failed, cancelled): kill what it left running, remove its containers, sweep core dumps,
   * give back its heavy-job slots. Returns an out-of-memory note for a failed turn, else null. Never throws.
   */
  private async cleanupTaskLeftovers(
    task: { id: string; taskChatId: string; startedAt?: number | null },
    context: { cwd: string; projectPath?: string } | null,
    failed: boolean,
    opts: { startedAt?: number; attributeByPath?: boolean } = {},
  ): Promise<string | null> {
    try {
      // Only a task's own worktree is swept: a task that works in the project folder itself has none.
      let worktreePath = context && context.projectPath && context.cwd !== context.projectPath ? context.cwd : null
      if (!context) {
        // A cancel through the API has no run context: take the worktree from the task's chat.
        const chat = getDatabase().select().from(chats).where(eq(chats.id, task.taskChatId)).get()
        const projectPath = chat?.projectId ? getDatabase().select().from(projects).where(eq(projects.id, chat.projectId)).get()?.path : undefined
        worktreePath = chat?.worktreePath && chat.worktreePath !== projectPath ? chat.worktreePath : null
      }
      const result = await cleanupAfterTask({ taskId: task.id, chatId: task.taskChatId, worktreePath, startedAt: opts.startedAt, failed, attributeByPath: opts.attributeByPath })
      const removed = result.containersRemoved.length ? `Gora removed containers started by this run: ${result.containersRemoved.join(", ")} (label a stack gora.keep=true to keep it).` : null
      return [result.oomNote, removed].filter(Boolean).join("\n") || null
    } catch (error) {
      console.warn("[project-orchestrator] task cleanup failed:", error)
      return null
    }
  }

  private async finishTask(
    taskId: string,
    run: RunningTask,
    outcome: { failed: boolean; errorText: string | null },
    context: { cwd: string; baseBranch: string | null; projectPath?: string },
    settleAttempt = 0,
  ): Promise<void> {
    const task = getTask(taskId)
    if (!task) return
    if (run.resolved || run.reassigning) {
      this.emitTasksChanged(task)
      return
    }
    // The turn is over: whatever question it held can only be answered as a message now.
    try { this.broker.orphanRun({ subChatId: run.subChatId, taskId }) } catch (error) { console.warn("[project-orchestrator] orphaning questions failed:", error) }
    // The engine process died of a stop Gora asked for (an interrupt, an engine switch under the turn): a cancel, and
    // nothing for the orchestrator to decide, whatever way the exit was seen first.
    const stoppedOnRequest = outcome.failed && isTerminationMessage(outcome.errorText) && hasCancelIntent(run.subChatId)
    if (run.cancelled || task.status === "cancelled" || stoppedOnRequest) {
      const t = updateTask(taskId, { status: "cancelled", finishedAt: new Date() })
      this.cleanupTaskLeftovers(t ?? task, context, false, { startedAt: run.startedAtMs, attributeByPath: true })
      if (!taskCancelActors([taskId]).has(taskId)) markTaskCancelActor(taskId, run.cancelActor ?? "system")
      this.emitTasksChanged(t)
      return
    }
    // Only a report submitted during this turn speaks for it.
    const reportBefore = run.reportBefore
    const submitted = task.report && !sameReport(task.report, reportBefore) ? task.report : null
    // The agent's own earlier report: a finished one. A generated report and a `waiting` one say nothing about the work being done.
    const ownBefore = reportBefore && !reportBefore.generated && reportBefore.status !== "waiting" ? reportBefore : null
    // Stopped by a drain (told to save its work): the task goes back to the queue and continues once after the restart.
    if (!submitted && !outcome.failed && this.drainTold.has(taskId) && ownBefore && run.finishedBefore) {
      // A follow-up turn of a task that had already reported: its finished work is not re-opened. The task stays done
      // and the follow-up is stored; the start after the restart answers it (replayDurableState).
      this.drainTold.delete(taskId)
      try { addPendingMessage({ taskId, delivery: "after_turn", text: DRAIN_FOLLOWUP_NOTE, origin: null }) } catch (error) { console.warn("[project-orchestrator] follow-up note not stored:", error) }
      const kept = updateTask(taskId, { status: "done", lastError: null, finishedAt: new Date() })
      this.emitTasksChanged(kept)
      return
    }
    if (!submitted && !outcome.failed && this.drainTold.has(taskId)) {
      this.drainTold.delete(taskId)
      this.drained.add(taskId)
      setAutoResume(taskId, DRAIN_RESUME_NOTE)
      markTaskCancelActor(taskId, "restart")
      const parked = updateTask(taskId, { status: "queued", lastError: null, finishedAt: null, lastActivityAt: new Date() })
      this.emitTasksChanged(parked)
      return
    }
    // A turn that ended with a question still unanswered (its wait ran out) is parked on it, never "done": the work is
    // not finished, and merging half-done work as if it were would be wrong. The question is already with whoever it
    // goes to; the answer arrives as a message.
    if (!submitted && !outcome.failed && this.broker.pending({ taskId }).length > 0) {
      const parked = updateTask(taskId, { status: "needs_input", lastError: null, finishedAt: null, lastActivityAt: new Date() })
      this.emitTasksChanged(parked)
      return
    }
    // A turn that ended cleanly without a report while its subagents still run is not finished: the task stays
    // running and settles when they end (rt #1).
    if (!submitted && !outcome.failed && settleAttempt < MAX_CHILD_SETTLE_ROUNDS) {
      const live = getTaskExecutionView(task).execution.activeRunIds
      if (live.length > 0) {
        this.settleWhenChildrenEnd(taskId, run, outcome, context, live, settleAttempt)
        return
      }
    }
    // A wait the agent declared: a `waiting` report, a turn that ended on ScheduleWakeup, or a task_wait still in force.
    // The task is parked (needs_input, never done) and Gora wakes it when the condition holds.
    const now = Date.now()
    const declared = getTaskWaiting(taskId, now)
    let waiting: TaskWaiting | null = null
    if (submitted?.status === "waiting") waiting = declared?.durable ? declared : waitingFromReport(submitted, now)
    let transcriptText: string | null | undefined
    const backgroundExit = takeBackgroundExit(run.subChatId)
    if (!submitted) {
      transcriptText = transcriptsSync().text(run.subChatId)
      if (!outcome.failed && !(run.questionExpired || run.waitingForUser)) {
        const wakeup = trailingScheduleWakeup(parseMessages(transcriptText))
        if (wakeup) waiting = waitingFromWakeup(wakeup, now)
        // A turn that ended with background jobs still running (or just stopped after the longest wait) is a wait for them, not «done without a report».
        else if (backgroundExit) waiting = waitingFromBackgroundExit(backgroundExit, now)
      }
    }
    if (waiting && (!outcome.failed || submitted?.status === "waiting")) {
      const parked = updateTask(taskId, {
        status: "needs_input", report: submitted ?? ownBefore, lastError: null, finishedAt: null, lastActivityAt: new Date(),
      })
      setTaskWaiting(taskId, this.sameProjectWake(parked, waiting))
      this.emitTasksChanged(parked)
      if (!run.cancelled) this.reprobeAfterSuccess(run.provider)
      // A finished result that only waits for the owner's look is not a wait for work: the main chat is told now, the idle sweep reminds.
      if (isOwnerReviewWait(submitted)) this.notifyOwnerReview(parked)
      // Otherwise nobody is asked to decide anything: a task that waits on purpose costs the main agent no turn.
      return
    }
    let generated: TaskReport | null = null
    let unreported: UnreportedReason | null = null
    const turn = this.lastTurn.get(taskId)
    if (!submitted) {
      const assistantText = extractAssistantTextFromMessages(parseMessages(transcriptText))
      const baseline = context.cwd === context.projectPath ? loadTaskBaseline<TaskBaseline>(taskId) : null
      const filesChanged = await getTaskChangedFiles(context.cwd, context.baseBranch, baseline, loadTaskBaseCommit(taskId))
      // A local / ACP engine that ended its turn with no text at all, no change and no report returned an empty response:
      // that is a failed run with a reason (so retry and the limit parser see it), not a quiet finish (rt #2).
      if (!outcome.failed && !(run.questionExpired || run.waitingForUser) && !ownBefore && filesChanged.length === 0 && assistantText.trim() === "" && isLocalOrAcpEngine(run.provider)) {
        outcome = { failed: true, errorText: tm("srvMisc.orchestrator.unreported.empty_response") }
      }
      generated = buildFallbackReport({
        assistantText,
        filesChanged,
        turnFailed: outcome.failed,
        errorText: outcome.errorText,
      })
      // A follow-up turn of a task that already reported its work may be a plain answer: only a lost question flags it.
      const questionExpired = Boolean(run.questionExpired || run.waitingForUser)
      if (!outcome.failed && (questionExpired || !ownBefore)) {
        unreported = classifyUnreportedTurn({
          submitted: false,
          filesChanged: filesChanged.length,
          assistantText,
          mode: task.mode,
          provider: run.provider,
          questionExpired,
        })
      }
    }
    // Reading the changes took a while: a newer turn, a cancel, «resolved», a retry or a report may have the task now.
    const latest = getTask(taskId)
    if (!latest || latest.status !== task.status || this.lastTurn.get(taskId) !== turn) return
    // The agent's own earlier report outlives a turn that brought none; a generated one is replaced.
    const kept = !submitted ? ownBefore : null
    const status = statusAfterTurn({ turnFailed: outcome.failed, report: submitted, unreported })
    // A limit failure is resumed later: its containers stay unless they carry the task label.
    const resumable = status === "failed" && Boolean(outcome.errorText && parseLimitError(outcome.errorText, { now: Date.now() }))
    // ONE automatic nudge after a turn that ended without a report (never a loop): the agent is asked to report or to
    // say it is waiting, and only if that turn ends without a report too is the main agent told.
    const nudge = Boolean(unreported && unreported !== "question_expired" && !run.cancelled && !isDemoMode() &&
      taskNudgeCount(taskId) === 0 && run.afterTurn.length === 0)
    if (nudge) {
      countTaskNudge(taskId)
      // Stored first: a drain or a restart right after this turn must not lose the one nudge (replayDurableState delivers it).
      try { (run.pendingIds ??= []).push(addPendingMessage({ taskId, delivery: "after_turn", text: NO_REPORT_NUDGE, origin: GORA_ORIGIN })) } catch (error) { console.warn("[project-orchestrator] nudge not stored:", error) }
      run.afterTurn.push(NO_REPORT_NUDGE)
      run.afterOrigin = GORA_ORIGIN
      run.afterOwner = false
    } else if (submitted) {
      resetTaskNudges(taskId)
    }
    const finished = updateTask(taskId, {
      status,
      report: submitted ?? kept ?? generated,
      lastError: outcome.failed ? outcome.errorText : unreported ? unreportedReason(unreported) : null,
      finishedAt: status === "needs_input" ? null : new Date(),
      lastActivityAt: new Date(),
    })
    clearTaskWaiting(taskId)
    this.emitTasksChanged(finished)
    if (finished.status === "done" || finished.status === "failed") this.broker.closeTask(taskId)
    // A failed turn: the status is written first; then its leftover processes and containers go, core dumps are swept,
    // and the error says so when the server may have run out of memory (docker is given a few seconds at most).
    if (status === "failed") {
      const cleanup = this.cleanupTaskLeftovers(task, context, true, { startedAt: run.startedAtMs, attributeByPath: !resumable })
      const oomNote = await Promise.race([cleanup, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000).unref?.())])
      const current = getTask(taskId)
      if (oomNote && current?.status === "failed" && current.lastError) {
        this.emitTasksChanged(updateTask(taskId, { lastError: `${current.lastError}\n${oomNote}` }))
      }
    }
    // A finished task leaves no dev server behind (the janitor keeps the ones of a chat that still has a run).
    if (finished.status === "done") this.cleanupTaskLeftovers(finished, context, false)
    if (!outcome.failed) resetRestartResumes(taskId)
    if (!outcome.failed) this.reprobeAfterSuccess(run.provider)
    // The nudge turn starts right after this (see runTask); a lead message already queued is delivered the same way.
    if (nudge || (unreported && unreported !== "question_expired" && run.afterTurn.length > 0 && !run.cancelled)) return
    const limit = outcome.failed && !submitted ? parseLimitError(outcome.errorText, { now: Date.now() }) : null
    const unreportedLine = unreported ? `${unreportedNote(unreported)}${generated ? `\n${generated.summary}` : ""}` : null
    this.notifyTaskWhenSettled(finished, limit
      ? { limit: await limitFailureLine(finished, limit) }
      : unreportedLine
        ? { unreported: unreportedLine, report: null }
        : kept ? { unreported: generated!.summary, report: kept, earlierReport: true } : undefined)
  }

  /** Wait for the subagents still running under a finished turn, then settle the task as if the turn had just ended. */
  private settleWhenChildrenEnd(
    taskId: string,
    run: RunningTask,
    outcome: { failed: boolean; errorText: string | null },
    context: { cwd: string; baseBranch: string | null; projectPath?: string },
    runIds: readonly string[],
    attempt: number,
  ): void {
    const kept = { runIds, since: Date.now(), lastActivity: run.lastActivity, stalled: false }
    this.keptForChildren.set(taskId, kept)
    void (async () => {
      try {
        await Promise.all(runIds.map((id) => getRunRegistry().whenFinished(id).catch(() => null)))
      } finally {
        if (this.keptForChildren.get(taskId) === kept) this.keptForChildren.delete(taskId)
      }
      const current = getTask(taskId)
      // Cancelled, retried or continued in the meantime: that path settles it. A task flagged stalled for its silence
      // while the children ran settles too, once they end.
      if (!current || this.running.has(taskId)) return
      if (current.status !== "running" && !(kept.stalled && current.status === "stalled")) return
      const newest = this.lastTurn.get(taskId)
      if (newest && newest !== run) return
      // Only what is queued from here on (the one nudge, a message that arrives now): what the turn held before has been started.
      Object.assign(run, { afterTurn: [], pendingIds: [], afterOwner: undefined, afterOrigin: undefined })
      this.settling.set(taskId, run)
      try {
        await this.finishTask(taskId, run, outcome, context, attempt + 1)
      } finally {
        if (this.settling.get(taskId) === run) this.settling.delete(taskId)
      }
      this.continueQueued(taskId, run)
    })().catch((error) => console.warn("[project-orchestrator] settling after subagents failed:", error))
  }

  /** Tasks being woken right now (a sweep must not wake one twice while the first message is being delivered). */
  private readonly waking = new Set<string>()
  /** Consecutive wakes by a subagent / background condition alone, per task (a loop guard; see MAX_CONDITION_WAKES). */
  private readonly conditionWakes = new Map<string, number>()

  /**
   * The wake sweep of durable waits: a parked task whose wake condition holds (its tasks reported done, the delay
   * passed, the file exists, the process exited) gets a message and continues. The records are in the profile
   * database, so a wait set before a restart is woken after it.
   */
  private async wakeWaitingTasks(now: number): Promise<void> {
    const parked = listTasksWithStatus(["needs_input"])
    if (!parked.length) return
    const records = durableWaitings(parked.map((task) => task.id))
    for (const id of [...this.conditionWakes.keys()]) {
      const status = getTask(id)?.status
      if (!status || status === "done" || status === "failed" || status === "cancelled") this.conditionWakes.delete(id)
    }
    for (const task of parked) {
      const waiting = records.get(task.id)
      if (!waiting || this.running.has(task.id) || this.waking.has(task.id)) continue
      const cwd = this.resolveTaskContext(task)?.cwd ?? null
      const probe: WakeProbe = {
        taskStatus: (id) => getTask(id)?.status ?? null,
        // Only the task's own worktree or its project's evidence folder: any other path would be an existence oracle for hidden files.
        fileExists: (path) => {
          try {
            const full = isAbsolute(path) ? resolvePath(path) : cwd ? resolvePath(cwd, path) : null
            if (!full) return false
            const roots = [cwd, projectArtifactsPath(task.projectId)].filter((root): root is string => Boolean(root))
            return roots.some((root) => full === root || full.startsWith(`${root.replace(/\/+$/, "")}/`)) && existsSync(full)
          } catch { return false }
        },
        pidAlive: (pid) => { try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException)?.code === "EPERM" } },
        subagentsRunning: () => getTaskExecutionView(task).execution.activeRunIds.length > 0,
        backgroundSupported: this.engineProviderOf(task) === "claude-code",
        ignoreConditionWakes: (this.conditionWakes.get(task.id) ?? 0) >= MAX_CONDITION_WAKES,
        lockFree: (target) => lockIsFreeFor(task.projectId, target, task.id, { now, taskStatus: (id) => getTask(id)?.status ?? null }),
        backgroundJobsRunning: () => Boolean(task.taskSubChatId) && (hasAnyLiveClaudeTail(task.taskSubChatId!) || Boolean(getRunRegistry().activeForSubChat(task.taskSubChatId!))),
      }
      const decision = evaluateWake(waiting, now, probe)
      if (!decision.due) continue
      // A wait on the task's own background job that ended some other way (its delay, the 24 h cap): the hung process must not outlive it.
      if (!decision.condition && waiting.wake?.backgroundJob && task.taskSubChatId) stopClaudeTailsOf(task.taskSubChatId)
      if (decision.condition) this.conditionWakes.set(task.id, (this.conditionWakes.get(task.id) ?? 0) + 1)
      else this.conditionWakes.delete(task.id)
      // A wake takes a slot like any start: with the project, engine or provider full (or out of usage) it waits for the next sweep.
      if (await this.slotBlocker(task)) continue
      this.waking.add(task.id)
      try {
        clearTaskWaiting(task.id)
        await this.sendToTask(task.id, wakeMessage(decision.why, waiting.reason), "after_turn", GORA_ORIGIN)
      } catch (error) {
        // Not woken (a slot, a stopped project): the wait stays, the next sweep tries again.
        setTaskWaiting(task.id, waiting)
        console.warn("[project-orchestrator] waking a waiting task failed:", error instanceof Error ? error.message : error)
      } finally {
        this.waking.delete(task.id)
      }
    }
  }

  /** A wait may only watch tasks of its own project: others' ids are dropped (their timing is not the agent's to learn). */
  private sameProjectWake(task: ProjectTaskView, waiting: TaskWaiting): TaskWaiting {
    const ids = waiting.wake?.tasks
    if (!ids?.length) return waiting
    const own = ids.filter((id) => getTask(id)?.orchestratorChatId === task.orchestratorChatId)
    return { ...waiting, wake: { ...waiting.wake, tasks: own.length ? own : undefined } }
  }

  private checkStalls(): void {
    if (isDemoMode()) return
    const now = Date.now()
    const registry = getRunRegistry()
    // A task can wait for a limit to lift or an engine slot: look again on every sweep.
    if (this.queue.length > 0) void this.pump()
    void this.reprobeAdvisoryLimits().catch(() => undefined)
    for (const run of this.running.values()) {
      if (run.waitingForUser) continue
      // A task agent waiting for its subagents is silent itself: their events count as its own.
      const lastActivity = Math.max(run.lastActivity, registry.latestActivityForSubChat(run.subChatId) ?? 0)
      if (now - lastActivity < STALL_AFTER_MS) continue
      // Silent by design: the turn waits for the owner's answer or has a background job still running.
      if (registry.isWaitingInSilence(run.subChatId)) continue
      // A tool call still in flight (a build, a test run, a deploy watch) is silent but not hung.
      if (this.toolCallInFlight(run.subChatId)) continue
      // The agent said itself that it is waiting (a lock, a deploy it watches, a long command).
      const declared = getTaskWaiting(run.taskId, now)
      if (declared && !declared.durable) continue
      // Its process tree is busy (a test run, a build, a dev server it started): silent, not hung.
      if (this.processTreeBusy(run.chatId, now)) continue
      const task = getTask(run.taskId)
      if (!task || task.status !== "running") continue
      // The turn in flight has already delivered its report: it is only wrapping up.
      const report = task.report
      // Only a report of this very run counts: an older one (or one that predates run ids) says nothing about it.
      if (report && !report.generated && report.runId !== undefined && report.runId === registry.activeForSubChat(run.subChatId)?.id) continue
      const stalled = updateTask(run.taskId, { status: "stalled" })
      this.emitTasksChanged(stalled)
      this.notifyOrchestratorForTask(stalled)
    }
    this.checkKeptForChildren(now)
    // Release locks: a holder that works or waits on purpose keeps its lock, a dead or silent one loses it (before the wake sweep, so a waiter is woken at once).
    try { sweepLocks(this.lockContext(), (id) => this.running.has(id) || holdsLockWhileWaiting(getTaskWaiting(id, now))) } catch (error) { console.warn("[project-orchestrator] release lock sweep failed:", error) }
    void this.wakeWaitingTasks(now).catch((error) => console.warn("[project-orchestrator] waking waiting tasks failed:", error))
    this.budgetSweep(now)
    void this.idleSweep(now).catch((error) => console.warn("[project-orchestrator] idle sweep failed:", error))
    void this.superviseTick(now).catch((error) => console.warn("[project-orchestrator] supervisor tick failed:", error))
  }

  /**
   * A tool call that has not returned is «work in flight» (a build, a test run) only for as long as its tool is
   * believed to take: a screenshot (own timeout 45 s) out for minutes is stuck, a Bash build may run for 45 min.
   * Given a sub-chat id: the call in that chat's run or its descendants; given run ids: the calls of those runs.
   */
  private toolCallInFlight(target: string | readonly string[]): boolean {
    const registry = getRunRegistry()
    const byRuns = typeof target !== "string"
    const age = byRuns ? registry.oldestLiveToolCallAgeForRuns(target) : registry.oldestLiveToolCallAge(target)
    if (age === null || age >= LIVE_TOOL_CALL_GRACE_MS) return false
    const overdue = byRuns ? registry.liveToolCallOverdueForRuns?.(target, toolGraceMs) : registry.liveToolCallOverdue?.(target, toolGraceMs)
    return !overdue
  }

  /** Tasks that already got their one time-budget nudge (kept in kv too, so a restart does not repeat it). */
  private readonly budgetNudged = new Set<string>()

  /**
   * The soft time budget (time-budget.ts): a task with a small scope that has run 30 minutes is asked, once and without
   * interrupting its step, for a short status and whether only verification is left; the main chat gets a quiet row.
   */
  private budgetSweep(now: number): void {
    if (isDemoMode() || isDraining()) return
    for (const run of this.running.values()) {
      const task = getTask(run.taskId)
      if (!task) continue
      const key = `task_budget_nudge:${task.id}`
      let already = this.budgetNudged.has(task.id)
      if (!already) { try { already = kv.get(key) === "1" } catch { already = false } }
      if (!budgetNudgeDue({ status: task.status, scopePaths: task.scopePaths, startedAt: task.startedAt ?? null }, now, already)) continue
      this.budgetNudged.add(task.id)
      try { kv.set(key, "1") } catch { /* best effort */ }
      void this.sendToTask(task.id, BUDGET_NUDGE_MESSAGE, "after_turn", GORA_ORIGIN).catch((error) => console.warn("[project-orchestrator] budget nudge failed:", error instanceof Error ? error.message : error))
      // i18n-ignore: text for the main agent
      this.notifyOrchestrator(task.orchestratorChatId, `${TASK_UPDATE_PREFIX} [Budget] "${task.title}" (${task.id}) has a small scope (${task.scopePaths.length} file(s)) and has run 30 min. It was asked for a short status; look at it if you expected it to be done.`, { decision: false, kind: "stalled", taskId: task.id, dedupeKey: `budget:${task.id}` })
    }
  }

  /**
   * The idle watchdog (idle-watchdog.ts): a task with no turn at all, not waiting for anything, gets one automatic
   * nudge and a `stalled` row for the main agent; a task parked for input over a day is told to the owner.
   */
  private loadIdleState(): void {
    if (this.idleStateLoaded) return
    this.idleStateLoaded = true
    try {
      const saved = kv.getJson<{ told?: Record<string, [number, number]>; nudges?: Record<string, { count: number; at: number }> }>(IDLE_STATE_KEY)
      for (const [key, value] of Object.entries(saved?.told ?? {})) { this.idleTold.set(key, value[0]); this.idleToldCount.set(key, value[1]) }
      for (const [id, value] of Object.entries(saved?.nudges ?? {})) this.idleNudges.set(id, value)
    } catch { /* no stored state: start fresh */ }
  }

  /** The watchdog's counters survive a restart: otherwise every restart gives each task fresh nudges and re-tells every old finding at once. */
  private saveIdleState(): void {
    try {
      const told: Record<string, [number, number]> = {}
      for (const [key, at] of this.idleTold) told[key] = [at, this.idleToldCount.get(key) ?? 1]
      kv.setJson(IDLE_STATE_KEY, { told, nudges: Object.fromEntries(this.idleNudges) })
    } catch { /* best effort */ }
  }

  private noteIdleTold(key: string, now: number): void {
    this.idleTold.set(key, now)
    this.idleToldCount.set(key, (this.idleToldCount.get(key) ?? 0) + 1)
  }

  private async idleSweep(now: number): Promise<void> {
    if (isDemoMode() || isDraining()) return
    this.loadIdleState()
    try { await this.idleSweepInner(now) } finally { this.saveIdleState() }
  }

  private async idleSweepInner(now: number): Promise<void> {
    const open = listTasksWithStatus(["running", "stalled", "needs_input"])
    const ids = new Set(open.map((task) => task.id))
    for (const id of [...this.idleNudges.keys()]) if (!ids.has(id)) this.idleNudges.delete(id)
    if (!open.length) return
    const waits = durableWaitings(open.map((task) => task.id))
    const byId = new Map(open.map((task) => [task.id, task]))
    const snapshot: IdleTask[] = []
    for (const task of open) {
      const idleSince = Math.max(task.lastActivityAt ?? 0, task.finishedAt ?? 0, task.startedAt ?? 0, task.createdAt ?? 0)
      let foreign = false
      try { foreign = getTaskExecutionView(task).execution.activeRunIds.length > 0 } catch { /* no run metadata: not foreign */ }
      const activeRun = this.running.has(task.id) || this.keptForChildren.has(task.id) || this.waking.has(task.id) || this.queue.includes(task.id) || foreign
      const nudged = this.idleNudges.get(task.id)
      // The count starts again only when the task really produced something since the nudge (a report of its own),
      // not when a nudge turn merely ran for a while.
      if (nudged && task.report && !task.report.generated && (task.finishedAt ?? 0) > nudged.at) this.idleNudges.delete(task.id)
      // Any sign of life after a finding was told ends its backoff: the next silence is told from the start.
      for (const key of [`stalled-again:${task.id}`, `owner-wait:${task.id}`, `owner-review:${task.id}`]) {
        const toldAt = this.idleTold.get(key)
        if (toldAt !== undefined && idleSince > toldAt) { this.idleTold.delete(key); this.idleToldCount.delete(key) }
      }
      let openQuestion = false
      try { openQuestion = this.broker.pending({ taskId: task.id }).length > 0 } catch { /* the broker is optional here */ }
      const reported = task.report && !task.report.generated && (task.report.status === "blocked" || task.report.status === "partial")
      snapshot.push({
        id: task.id, title: task.title, provider: this.engineProviderOf(task), status: task.status as IdleTask["status"],
        idleSince: idleSince || now, activeRun, durableWait: waits.has(task.id), openQuestion,
        ownerReview: task.status === "needs_input" && waits.has(task.id) && isOwnerReviewWait(task.report),
        reportedBlocked: Boolean(reported), parkedByRestart: Boolean(task.status === "needs_input" && task.lastError?.startsWith(INTERRUPTED_BY_RESTART)),
        nudges: this.idleNudges.get(task.id)?.count ?? 0, lastNudgeAt: this.idleNudges.get(task.id)?.at ?? 0,
      })
    }
    const notNudged = new Set<string>()
    for (const action of watchIdleTasks({ now, tasks: snapshot, told: this.idleTold, toldCount: this.idleToldCount })) {
      const task = byId.get(action.taskId)
      if (!task) continue
      if (action.kind === "nudge") {
        // A nudge starts a turn: it takes a slot like any start, so with the slots full it waits for the next sweep.
        if (this.running.has(task.id) || await this.slotBlocker(task)) { notNudged.add(task.id); continue }
        // Charged only when the message landed: a send that failed (provider limit, gated engine) costs no nudge.
        const before = this.idleNudges.get(task.id)?.count ?? 0
        try {
          await this.sendToTask(task.id, action.message, "after_turn", GORA_ORIGIN)
          this.idleNudges.set(task.id, { count: before + 1, at: now })
        } catch (error) {
          notNudged.add(task.id)
          console.warn("[project-orchestrator] idle nudge failed:", error instanceof Error ? error.message : error)
        }
      } else if (action.kind === "inbox") {
        if (notNudged.has(task.id) && !action.decision) continue
        this.noteIdleTold(action.key, now)
        this.notifyOrchestrator(task.orchestratorChatId, action.text, { decision: action.decision, kind: "stalled", taskId: task.id, dedupeKey: action.dedupeKey ?? action.key })
      } else {
        this.noteIdleTold(action.key, now)
        postOrchestratorStatus(task.orchestratorChatId, action.text)
        this.emitTasksChanged(task)
      }
    }
    for (const [key, at] of this.idleTold) if (now - at > 14 * 24 * 3_600_000) { this.idleTold.delete(key); this.idleToldCount.delete(key) }
  }

  /**
   * A task whose own turn ended but whose subagents still run is not in `running`, so the sweep above never saw it.
   * Its silence is the silence of the task and of all its children together: only when nothing of the family has
   * produced an event for the stall window, with no tool call in flight and no declared wait, it is flagged.
   */
  private checkKeptForChildren(now: number): void {
    const registry = getRunRegistry()
    for (const [taskId, kept] of this.keptForChildren) {
      if (kept.stalled || this.running.has(taskId)) continue
      const lastActivity = Math.max(kept.since, kept.lastActivity, registry.latestActivityForRuns(kept.runIds) ?? 0)
      if (now - lastActivity < STALL_AFTER_MS) continue
      if (this.toolCallInFlight(kept.runIds)) continue
      const declared = getTaskWaiting(taskId, now)
      if (declared && !declared.durable) continue
      const task = getTask(taskId)
      if (!task || task.status !== "running") continue
      kept.stalled = true
      const stalled = updateTask(taskId, { status: "stalled" })
      this.emitTasksChanged(stalled)
      this.notifyOrchestratorForTask(stalled, {
        note: "The task's own turn is over and it is waiting for its subagents, but neither the task nor any of its subagents has produced anything for a long time. " +
          "Check them (subagent_status, action=get); stop what hangs, or continue the task with action=send.",
      })
    }
  }

  /**
   * The supervisor: questions the main agent left unanswered go to the owner, and a task that is silent on the critical
   * path, far past its siblings, or under an engine that hit its limit becomes a coalesced `[Supervisor]` inbox row
   * (one row per finding, replaced instead of repeated; a finding still true is told again only after 30 minutes).
   */
  private async superviseTick(now: number): Promise<void> {
    const escalated = this.broker.expireDue()
    const open = listTasksWithStatus(["queued", "running", "stalled"])
    const byChat = new Map<string, ProjectTaskView[]>()
    for (const task of open) byChat.set(task.orchestratorChatId, [...(byChat.get(task.orchestratorChatId) ?? []), task])
    for (const question of escalated) if (!byChat.has(question.orchestratorChatId)) byChat.set(question.orchestratorChatId, [])
    if (byChat.size === 0) return
    const registry = getRunRegistry()
    const downstream = this.downstreamCounts()
    const providers = [...new Set(open.map((task) => this.engineProviderOf(task)))]
    const headroom = providers.length ? await this.headroomOf(providers) : new Map<string, EngineHeadroom>()
    const limited = new Map<string, number | null>()
    for (const provider of providers) {
      const reading = headroom.get(provider)
      if (reading?.limited && !reading.advisory) limited.set(provider, reading.until ?? null)
    }
    for (const [orchestratorChatId, tasks] of byChat) {
      const finished = listTasks(orchestratorChatId, { limit: -1 }).filter((task) => task.status === "done" && task.startedAt && task.finishedAt)
        .map((task) => task.finishedAt! - task.startedAt!).filter((ms) => ms > 0)
      const supervised: SupervisedTask[] = tasks.map((task) => {
        const run = this.running.get(task.id)
        const childSign = run ? registry.latestActivityForSubChat(run.subChatId) ?? 0 : 0
        const lastActivity = Math.max(run?.lastActivity ?? 0, childSign, task.lastActivityAt ?? 0)
        return {
          id: task.id, title: task.title, provider: this.engineProviderOf(task), status: task.status as SupervisedTask["status"],
          // Age is measured from the current execution (a task cut by restarts is not "190 min old").
          startedAt: run?.startedAtMs ?? task.startedAt ?? null, lastActivityAt: lastActivity || null,
          downstream: downstream.get(task.id) ?? this.downstreamOf(task.id),
          quiet: Boolean(run && (run.waitingForUser || registry.isWaitingInSilence(run.subChatId) || this.workInFlight(run, task, now))),
        }
      })
      const findings = superviseProject({
        now, tasks: supervised, finishedDurationsMs: finished, limitedProviders: limited,
        escalated: escalated.flatMap((question) => (question.orchestratorChatId === orchestratorChatId && question.taskId !== null ? [question as typeof question & { taskId: string }] : [])).map((question) => ({
          taskId: question.taskId, title: getTask(question.taskId)?.title ?? question.taskId,
          question: oneLine(question.questions.map((item) => item.question).join(" / "), 300),
        })),
        notified: this.supervisorNotified,
      })
      for (const finding of findings) {
        this.supervisorNotified.set(finding.key, now)
        this.notifyOrchestrator(orchestratorChatId, finding.text, { decision: finding.decision, kind: "supervisor", dedupeKey: `supervisor:${finding.key}` })
      }
    }
    // Findings about tasks that are gone must not pile up in memory.
    for (const key of [...this.supervisorNotified.keys()]) {
      if (now - (this.supervisorNotified.get(key) ?? 0) > 24 * 60 * 60_000) this.supervisorNotified.delete(key)
    }
  }

  /**
   * Whether a running task is silent because work is in flight, not because it hangs: a tool call that has not
   * returned (within the grace), a wait the agent declared, or a busy process tree of its chat (a test run, a build).
   */
  private workInFlight(run: RunningTask, task: ProjectTaskView, now: number): boolean {
    if (this.toolCallInFlight(run.subChatId)) return true
    if (getTaskWaiting(task.id, now)) return true
    // A held heavy slot means a long e2e or build the agent is waiting on: busy, not stuck.
    if (ownerHoldsSlot(createSlotDeps(), run.chatId)) return true
    return this.processTreeBusy(run.chatId, now)
  }

  /** A process group of the chat is alive (not an engine's own process) and started within the tool-call grace. */
  private processTreeBusy(chatId: string, now: number): boolean {
    try {
      return this.processGroups().some((group) => group.chatId === chatId && group.kind !== "engine" && now - group.startedAt < LIVE_TOOL_CALL_GRACE_MS)
    } catch {
      return false
    }
  }

  // ── Deploy drain ────────────────────────────────────────────────────────

  /**
   * Enter the drain (see drain.ts): running tasks are told to save and stop, new turns are held. Safe to call again
   * (it extends the deadline). A drain nobody ends ends by itself at its deadline.
   */
  startDrain(input: { reason?: string | null; ttlMs?: number } = {}): DrainState {
    const state = beginDrain(input)
    if (!this.drainTimer) {
      this.drainTimer = setInterval(() => this.drainTick(), 2_000)
      this.drainTimer.unref?.()
    }
    this.drainTick()
    return state
  }

  /** Leave the drain without a restart: what was held goes on (parked tasks are queued, the inbox and stored messages are delivered). */
  endDrain(): { ended: boolean; resumed: number } {
    const ended = endDrainState()
    if (this.drainTimer) clearInterval(this.drainTimer)
    this.drainTimer = null
    this.drainTold.clear()
    this.drainChildStopped.clear()
    let resumed = 0
    for (const taskId of [...this.drained]) {
      this.drained.delete(taskId)
      const task = getTask(taskId)
      if (!task || task.status !== "queued" || this.queue.includes(taskId)) continue
      this.queue.push(taskId)
      resumed += 1
    }
    if (ended && !isDemoMode()) {
      try { this.replayDurableState() } catch (error) { console.warn("[project-orchestrator] replay after the drain failed:", error) }
      void this.pump()
    }
    return { ended, resumed }
  }

  private drainTick(): void {
    const state = drainState()
    if (!state) {
      if (this.drainTimer) this.endDrain()
      return
    }
    const now = Date.now()
    const elapsed = now - state.since
    const registry = getRunRegistry()
    for (const run of this.running.values()) {
      if (run.cancelled || run.resolved || run.reassigning || this.drainTold.has(run.taskId)) continue
      // A build or test run in flight gets a short time to finish; a turn waiting for an answer has nothing to wait for.
      const callAge = registry.oldestLiveToolCallAge(run.subChatId)
      if (callAge !== null && !run.waitingForUser && elapsed < DRAIN_TOOL_WAIT_MS) continue
      this.drainTold.add(run.taskId)
      run.redirect.push(DRAIN_MESSAGE)
      stopRun(run)
    }
    try { this.drainStopChildren(elapsed) } catch (error) { console.warn("[project-orchestrator] drain could not stop helpers:", error) }
    if (elapsed >= DRAIN_ORCHESTRATOR_WAIT_MS) {
      for (const [chatId, orchestrator] of this.orchestrators) {
        if (!orchestrator.running || orchestrator.stopping) continue
        // The cut turn may have acted on part of its batch: the told-again rows say so (it checks before it repeats a send).
        markOrchestratorCut(chatId, true)
        orchestrator.handle?.cancel()
      }
    }
  }

  /**
   * Helpers (runs with a parent: subagents, workflow agents, API-agent children) go down with their task. A task told to
   * save and stop takes its helpers with it at once; a task that already parked (or finished) has none that may go on
   * (they would hold the deploy gate for good); a helper of a running task that is not told yet is left to its parent.
   * The main agent's helpers stop when its own turn is cut. The task is told about them in its resume prompt.
   */
  private drainStopChildren(elapsed: number): void {
    const registry = this.runRegistryOf()
    for (const child of registry.listActive()) {
      if (!isChildRun(child) || this.drainChildStopped.has(child.id)) continue
      const task = getTaskByChat(child.chatId)
      if (task) {
        const told = this.drainTold.has(task.id)
        if (this.running.has(task.id) && !told) continue
        // A task that is not running any more has nobody to wait for: its helper only gets time to finish a call in flight.
        if (!told) {
          const callAge = registry.oldestLiveToolCallAgeForRuns([child.id])
          if (callAge !== null && elapsed < DRAIN_TOOL_WAIT_MS) continue
        }
        this.drainChildStopped.add(child.id)
        // Only a task that can still continue is told: a finished or failed one has nothing to resume.
        if (task.status === "queued" || task.status === "running" || task.status === "needs_input") {
          addDrainStoppedChild(task.id, { id: child.id, label: this.childLabel(registry, child.id) })
        }
        registry.cancel(child.id, DRAIN_CHILD_REASON)
      } else if (isProjectChat(child.chatId)) {
        // The main agent's own helper: it gets the same time to finish a call in flight (a deploy, a payment), then goes,
        // and the main agent hears about it in its next prompt (even if it is idle now).
        if (elapsed < DRAIN_ORCHESTRATOR_WAIT_MS) continue
        const callAge = registry.oldestLiveToolCallAgeForRuns([child.id])
        if (callAge !== null && elapsed < DRAIN_TOOL_WAIT_MS) continue
        this.drainChildStopped.add(child.id)
        addDrainStoppedChatChild(child.chatId, { id: child.id, label: this.childLabel(registry, child.id) })
        registry.cancel(child.id, DRAIN_CHILD_REASON)
      }
    }
  }

  private childLabel(registry: Pick<RunRegistry, "getInput">, runId: string): string {
    try {
      const input = registry.getInput(runId)
      const name = typeof input?.agentName === "string" ? input.agentName : ""
      const prompt = typeof input?.prompt === "string" ? input.prompt.replace(/\s+/g, " ").trim().slice(0, 80) : ""
      return [name, prompt].filter(Boolean).join(": ") || "helper"
    } catch { return "helper" }
  }

  drainStatus(input: { ignoreRuns?: readonly string[] } = {}): DrainStatus {
    const state = drainState()
    const ignore = new Set(input.ignoreRuns ?? [])
    const active = this.activeRunsOf().filter((run) => !ignore.has(run.id))
    const tasks = [...this.running.values()].map((run) => ({ taskId: run.taskId, state: this.drainTold.has(run.taskId) ? "saving" as const : "running" as const }))
    // A task told to save whose WIP-commit turn has not started yet (its first turn is gone, the redirect turn is being set
    // up) has no run row and is not in `running`: it is still saving, not idle.
    for (const taskId of this.drainTold) if (!this.running.has(taskId)) tasks.push({ taskId, state: "saving" })
    // Helpers are listed apart: they are stopped with their task, and the deploy gate must not mistake them for a task.
    const childRuns: DrainChildRun[] = active.filter(isChildRun).map((run) => {
      let taskId: string | null = null
      try { taskId = run.chatId ? getTaskByChat(run.chatId)?.id ?? null : null } catch { /* a label only */ }
      return {
        id: run.id, status: run.status, target: run.target, parentRunId: run.parentRunId ?? null, taskId,
        state: this.drainChildStopped.has(run.id) ? "stopping" as const : "running" as const,
      }
    })
    let openQuestions = 0
    try { openQuestions = listQuestions({ states: UNANSWERED_STATES, limit: 500 }).length } catch { /* a count only */ }
    let heldMessages = 0
    try { heldMessages = taskIdsWithPendingMessages().length } catch { /* a count only */ }
    return {
      active: state !== null,
      since: state?.since ?? null,
      expiresAt: state?.expiresAt ?? null,
      reason: state?.reason ?? null,
      idle: active.length === 0 && tasks.length === 0,
      activeRuns: active,
      childRuns,
      tasks,
      parked: [...this.drained],
      openQuestions,
      heldMessages,
      backgroundChats: chatsWithLiveBackground(),
    }
  }

  /** Tasks (open, any status) waiting behind `taskId`, directly or not: what silence on it costs. */
  private downstreamOf(taskId: string): number {
    const all = listTasksWithStatus(["queued"])
    const seen = new Set<string>([taskId])
    const queue = [taskId]
    while (queue.length) {
      const current = queue.pop()!
      for (const task of all) {
        if (seen.has(task.id) || !task.dependsOn.some((dependency) => dependency.taskId === current)) continue
        seen.add(task.id)
        queue.push(task.id)
      }
    }
    return seen.size - 1
  }

  /**
   * Follow-up message into a task chat (from orchestrator tool or UI).
   * `after_turn` (the default) never interrupts: the message is read when the
   * turn that is running ends. `interrupt` stops that turn and continues in
   * the same session right away; it is for a message that must not wait.
   * The result is the task as it is after the message was handled (a task that
   * was idle is already running), with `delivery` saying what happens next.
   */
  async sendToTask(
    taskId: string,
    message: string,
    delivery: TaskMessageDelivery = "after_turn",
    origin?: AgentOrigin,
  ): Promise<TaskSendResult> {
    const task = getTask(taskId)
    if (!task) throw new Error("Task not found")
    if (task.status === "cancelled") throw new TaskCancelledError(taskId, taskCancelActors([taskId]).get(taskId) ?? null)
    const view = (info: TaskDeliveryInfo): TaskSendResult => ({ ...(getTask(taskId) ?? task), delivery: info })
    const run = this.running.get(taskId)
    if (isDraining()) {
      // A drain starts no new turn and interrupts none: the message is stored and the task takes it with its next turn.
      try { addPendingMessage({ taskId, delivery: "after_turn", text: message, origin: origin ?? null }) } catch (error) { console.warn("[project-orchestrator] message not stored:", error) }
      return view({ mode: "after_turn", queued: true, note: "Held: the server is being updated. The message is stored and the task reads it when it continues after the update." })
    }
    if (run) {
      // A turn is in flight: never reject — interrupt it, or queue for its end. The message is stored first, so a restart does not lose it.
      try { (run.pendingIds ??= []).push(addPendingMessage({ taskId, delivery, text: message, origin: origin ?? null })) } catch (error) { console.warn("[project-orchestrator] message not stored:", error) }
      if (delivery === "after_turn") {
        // TODO(question-broker stream): persist this queue (and `redirect`) so a restart before the turn ends does not drop it.
        run.afterTurn.push(message)
        if (origin) run.afterOrigin = origin
        else run.afterOwner = true
        return view({ mode: "after_turn", queued: true, note: "Queued: the agent reads it when its current turn ends (the turn is not interrupted)." })
      }
      run.redirect.push(message)
      stopRun(run)
      return view({ mode: "interrupt", queued: false, note: "The current turn was interrupted; the agent continues at once in the same session with your message." })
    }
    if (task.status === "queued" || this.queue.includes(taskId)) {
      // A task held by a cancelled prerequisite is started by the lead's message: that is the decision to go without it.
      if (this.isHeld(task)) {
        const kept = task.dependsOn.filter(dependency => getTask(dependency.taskId)?.status !== "cancelled")
        updateTask(taskId, { dependsOn: kept })
      }
      const fresh = getTask(taskId) ?? task
      // A message never starts a queued task around its prerequisites and the slots: they decide when it starts.
      const blocker = await this.queuedStartBlocker(fresh)
      // Started (or cancelled) during that look: the message goes the way it goes for a task in that state.
      if (this.running.has(taskId) || getTask(taskId)?.status === "cancelled") return this.sendToTask(taskId, message, delivery, origin)
      if (blocker) {
        // Stored, not refused: the task's first turn carries it (runTask reads the pending messages of a task that has not started).
        addPendingMessage({ taskId, delivery: "after_turn", text: message, origin: origin ?? null })
        return view({ mode: "stored_until_start", queued: true, note: `The task has not started (${blocker}). Your message is stored and goes to the agent with its first turn; it does not start the task earlier. ` +
          "To run it on another engine use action=retry {taskId, provider}; to drop it, action=cancel." })
      }
      this.queue = this.queue.filter(id => id !== taskId)
      this.runWithStored(fresh, message, origin)
      return view({ mode: "started", queued: false, note: "The task started with your message." })
    }
    // The turn is over and its result is being recorded: a turn started now would be written over by it.
    const settling = this.settling.get(taskId)
    if (settling && !settling.cancelled) {
      try { (settling.pendingIds ??= []).push(addPendingMessage({ taskId, delivery: "after_turn", text: message, origin: origin ?? null })) } catch (error) { console.warn("[project-orchestrator] message not stored:", error) }
      settling.afterTurn.push(message)
      if (origin) settling.afterOrigin = origin
      else settling.afterOwner = true
      return view({ mode: "after_turn", queued: true, note: "Queued: the agent reads it when its current turn ends (the turn is not interrupted)." })
    }
    const foreignRuns = getTaskExecutionView(task).execution.activeRunIds
    if (foreignRuns.length > 0) {
      if (delivery === "after_turn") {
        // A turn started outside the runner (e.g. runs.start): let it end, then continue here with the message.
        this.runAfterForeignRuns(task, foreignRuns, message, origin)
        return view({ mode: "after_foreign_run", queued: true, note: "Queued: the task's current turn is not interrupted; the message starts a new turn when it ends." })
      }
      // The turn is stopped, then continued here.
      markCancelIntent(task.taskSubChatId)
      for (const runId of foreignRuns) getRunRegistry().cancel(runId, "Interrupted by a follow-up")
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (getTaskExecutionView(getTask(taskId) ?? task).execution.activeRunIds.length === 0) break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      if (getTaskExecutionView(getTask(taskId) ?? task).execution.activeRunIds.length > 0) {
        throw new Error("The task's current turn could not be stopped; try again in a moment")
      }
      // A message that was waiting for that turn (or another correction) got there first: this one corrects its turn.
      if (this.running.has(taskId)) return this.sendToTask(taskId, message, delivery, origin)
      void this.runTask(getTask(taskId) ?? task, `${REDIRECT_PREFIX}\n\n${message}`, MAIN_CHAT_ORIGIN)
      return view({ mode: "interrupt", queued: false, note: "The current turn was interrupted; the agent continues at once with your message." })
    }
    this.runWithStored(task, message, origin)
    return view({ mode: "started", queued: false, note: "The task started a new turn with your message." })
  }

  /** A turn with `message`; what was kept for the task's next turn (a start that failed, a wait that ran out) goes with it. */
  private runWithStored(task: ProjectTaskView, message: string, origin?: AgentOrigin): void {
    let stored: ReturnType<typeof listPendingMessages> = []
    try { stored = listPendingMessages(task.id) } catch (error) { console.warn("[project-orchestrator] pending task messages not read:", error) }
    const text = stored.length ? `${pendingMessagesBlock(stored)}\n\n---\n\n${message}` : message
    void this.runTask(task, text, origin, stored.map((item) => item.id))
  }

  /**
   * Change a task that has not started: its prerequisites (explicit ones; shared-file ones stay unless removed by id) and a
   * note that goes to the agent with its first turn. Refused for a task that already ran. Ids, validated (no cycle).
   */
  async updateWaitingTask(taskId: string, change: { dependsOn?: string[]; addDependsOn?: string[]; removeDependsOn?: string[]; notes?: string }, origin?: AgentOrigin): Promise<{ ok: true; task: ProjectTaskView; changes: string[] } | { ok: false; error: string }> {
    const task = getTask(taskId)
    if (!task) return { ok: false, error: "Task not found." }
    const blocked = task.status === "failed" && Boolean(task.lastError?.startsWith(BLOCKED_REASON_PREFIX)) && !task.startedAt
    if ((task.status !== "queued" || this.running.has(taskId)) && !blocked) {
      return { ok: false, error: `update only changes a task that has not started (queued); this one is ${task.status}. Use action=send for a task that runs, or action=retry.` }
    }
    const changes: string[] = []
    if (change.dependsOn || change.addDependsOn?.length || change.removeDependsOn?.length) {
      const own = task.dependsOn.filter(dependency => !dependency.implicit).map(dependency => dependency.taskId)
      const implicit = task.dependsOn.filter(dependency => dependency.implicit)
      const remove = new Set(change.removeDependsOn ?? [])
      const explicit = [...new Set([...(change.dependsOn ?? own), ...(change.addDependsOn ?? [])])].filter(id => !remove.has(id))
      const problem = checkDependsOn(taskId, task.orchestratorChatId, explicit)
      if (problem) return { ok: false, error: problem }
      const next = [...explicit.map(id => ({ taskId: id })), ...implicit.filter(dependency => !remove.has(dependency.taskId) && !explicit.includes(dependency.taskId))]
      setTaskDependsOn(taskId, next)
      changes.push(`dependsOn: ${next.length ? next.map(dependency => dependency.taskId).join(", ") : "none"}`)
    }
    if (change.notes?.trim()) {
      addPendingMessage({ taskId, delivery: "after_turn", text: `Note from the project's main chat before you start:\n${change.notes.trim()}`, origin: origin ?? null })
      changes.push("note stored for the first turn")
    }
    if (!changes.length) return { ok: false, error: "update needs dependsOn, addDependsOn, removeDependsOn or notes." }
    let current = getTask(taskId) ?? task
    if (blocked) {
      current = updateTask(taskId, { status: "queued", lastError: null, finishedAt: null })
      if (!this.queue.includes(taskId)) this.queue.push(taskId)
    }
    this.emitTasksChanged(current)
    void this.pump()
    return { ok: true, task: current, changes }
  }

  /** Start a turn with `message` once the runs the task has outside the runner have ended. */
  private runAfterForeignRuns(task: ProjectTaskView, runIds: readonly string[], message: string, origin?: AgentOrigin): void {
    // Stored before the wait: a restart must not lose it, and of several waiting messages none is dropped.
    let storedId: string | null = null
    try { storedId = addPendingMessage({ taskId: task.id, delivery: "after_turn", text: message, origin: origin ?? null }) } catch (error) { console.warn("[project-orchestrator] message not stored:", error) }
    void (async () => {
      await Promise.all(runIds.map((id) => getRunRegistry().whenFinished(id).catch(() => null)))
      const current = getTask(task.id)
      if (!current || current.status === "cancelled") return
      const live = this.running.get(task.id) ?? this.settling.get(task.id)
      if (!storedId) {
        if (!live) await this.runTask(current, message, origin)
        return
      }
      const rows = listPendingMessages(task.id)
      // Gone: a turn has taken it (with another waiting message, or as it started from the queue).
      if (!rows.some((row) => row.id === storedId)) return
      if (live) return this.queueBehind(live, rows)
      // In the queue, or an update is under way: the start that follows takes the stored rows.
      if (current.status === "queued" || this.queue.includes(task.id) || isDraining()) return
      const owner = rows.some((row) => !row.origin)
      await this.runTask(current, rows.map((row) => row.text).join("\n\n---\n\n"), owner ? undefined : rows[rows.length - 1]!.origin!, rows.map((row) => row.id))
    })().catch((error) => console.warn("[project-orchestrator] delayed message failed:", error))
  }

  /** Why a queued task cannot start right now (a prerequisite, a full slot); null when it can. */
  private async queuedStartBlocker(task: ProjectTaskView): Promise<string | null> {
    const state = this.dependencyState(task)
    if (state.failed) return `its prerequisite "${state.failed.title}" is ${state.failed.status}`
    if (state.open.length > 0) return `it waits for ${state.open.map(item => `"${item.task.title}" (${item.task.status})`).join(", ")}`
    return this.slotBlocker(task)
  }

  /** Why a task cannot take a slot now (project / engine cap, provider cap or usage); null when it can. */
  private async slotBlocker(task: ProjectTaskView): Promise<string | null> {
    const provider = this.engineProviderOf(task)
    const headroom = await this.headroomOf([provider])
    const check = this.slotCheck(task, provider, this.projectLimit(), headroom)
    return check.ok ? null : check.reason
  }

  /** Stop a task. `actor` is who asked (kept on the task and in the run's reason: «отменила главный агент»). */
  async cancelTask(taskId: string, actor: TaskCancelActor = "system"): Promise<ProjectTaskView> {
    const task = getTask(taskId)
    if (!task) throw new Error("Task not found")
    this.queue = this.queue.filter((id) => id !== taskId)
    markTaskCancelActor(taskId, actor)
    clearAutoResume(taskId)
    clearDrainStoppedChildren(taskId)
    this.drainTold.delete(taskId)
    this.drained.delete(taskId)
    clearTaskWaiting(taskId)
    const run = this.running.get(taskId)
    if (run) {
      run.cancelled = true
      run.cancelActor = actor
    }
    markCancelIntent(task.taskSubChatId)
    // The registry keeps the first reason it is given: say who cancelled before the turn's own handle does.
    for (const runId of getTaskExecutionView(task).execution.activeRunIds) {
      getRunRegistry().cancel(runId, cancelReasonOf(actor))
    }
    if (run) stopRun(run)
    const cancelled = updateTask(taskId, { status: "cancelled", finishedAt: new Date() })
    void this.cleanupTaskLeftovers(cancelled ?? task, null, false, { attributeByPath: true })
    this.emitTasksChanged(cancelled)
    this.broker.closeTask(taskId)
    try { removePendingMessages(listPendingMessages(taskId).map((message) => message.id)) } catch (error) { console.warn("[project-orchestrator] pending messages not cleared:", error) }
    // Tasks that waited for this one can no longer start: they fail now, not at the next sweep.
    void this.pump()
    return cancelled
  }

  /** Replace the explicit prerequisites of a queued task (a held one re-pointed); implicit ordering stays unless its target is cancelled. */
  repointDependencies(taskId: string, dependsOn: readonly string[]): ProjectTaskView {
    const task = getTask(taskId)
    if (!task) throw new Error("Task not found")
    if (task.status !== "queued") throw new Error(`Only a queued task can be re-pointed (it is ${task.status}); a started task already has its prerequisites' work`)
    // A cycle would hold both tasks forever.
    const reaches = (from: string, seen = new Set<string>()): boolean => {
      if (from === taskId) return true
      if (seen.has(from)) return false
      seen.add(from)
      return (getTask(from)?.dependsOn ?? []).some((dependency) => reaches(dependency.taskId, seen))
    }
    for (const id of dependsOn) if (id !== taskId && reaches(id)) throw new Error(`Cannot depend on ${id}: it already depends on this task (a cycle).`)
    const implicit = task.dependsOn.filter(dependency => dependency.implicit && getTask(dependency.taskId)?.status !== "cancelled")
    const updated = updateTask(taskId, { dependsOn: [...[...new Set(dependsOn)].filter(id => id !== taskId).map(id => ({ taskId: id })), ...implicit] })
    this.emitTasksChanged(updated)
    if (!this.queue.includes(taskId)) this.queue.push(taskId)
    void this.pump()
    return updated
  }

  /**
   * «Повторить»: run a failed / parked task again, optionally on another
   * engine. The model is validated first (a dead one is substituted and the
   * turn says so). The turn resumes from the transcript: the failed user
   * message is re-sent, otherwise the agent is asked to continue.
   * `reopenCancelled` (the main agent's `action=retry`): a cancelled task runs
   * again as the same task instead of being created a second time; without it
   * `cancelled` stays final, as the owner's «Скрыть» expects.
   */
  async retryTask(
    taskId: string,
    engine?: { provider: ProjectTaskProvider; model?: string | null; effort?: string | null },
    options: { reopenCancelled?: boolean; /** The main agent's retry may run a finished task again, on another engine. */ reopenDone?: boolean; handover?: string } = {},
  ): Promise<TaskActionResult> {
    const task = getTask(taskId)
    if (!task) throw new Error("Task not found")
    const view = getTaskExecutionView(task)
    const live = this.running.has(taskId) || view.execution.activeRunIds.length > 0
    // One table for retry, reassign and send (task-policy.ts), read on the derived status the owner and monitor see.
    const refused = taskActionPolicy({ status: live ? "running" : view.status, live }).retry
    if (refused) throw new Error(refused)
    if (!RETRYABLE_STATUSES.has(view.status) && !(options.reopenCancelled && view.status === "cancelled") && !(options.reopenDone && view.status === "done")) {
      throw new Error(`A ${view.status} task cannot be retried here${view.status === "cancelled" ? ": " + taskActionPolicy({ status: "cancelled" }).reassign : ""}`)
    }
    const blocker = this.dependencyState(task).failed
    if (blocker) {
      throw new Error(`"${blocker.title}" (${blocker.id}), which this task depends on, was ${blocker.status === "cancelled" ? "cancelled" : "not started"}: reopen it first (action=retry on it), then this task is queued again by itself.`)
    }
    this.queue = this.queue.filter((id) => id !== taskId)
    const previous = getSubChatEngine(task).provider
    const substitution = await this.ensureTaskModel(taskId, engine)
    if (engine && engine.provider !== previous && !options.handover) {
      // The new engine may start without the earlier conversation: tell it where the work stands.
      this.addHandoverNotice(taskId, previous, engine.provider)
    }
    if (options.handover) {
      const notice = this.pendingModelNotices.get(taskId)
      this.pendingModelNotices.set(taskId, notice ? `${notice} ${options.handover}` : options.handover)
    }
    // A task the owner hid («Скрыть») is listed again once it runs again.
    if (task.status === "cancelled") clearTaskDismissed(taskId)
    clearTaskCancelActor(taskId)
    clearTaskWaiting(taskId)
    resetTaskNudges(taskId)
    // A retry is a new run: what an earlier run reported (a blocked or generated report of a dead run, or of the engine
    // it ran on before) must not be shown or told as this run's «earlier report» (rt #7, E).
    const queued = updateTask(taskId, { status: "queued", lastError: null, finishedAt: null, report: null })
    this.emitTasksChanged(queued)
    // Tasks failed only because this one was cancelled wait for it again instead of being retried one by one.
    this.reviveBlockedDependents(taskId, task.orchestratorChatId)
    this.enqueue(taskId)
    return { ...(getTask(taskId) ?? queued), ...(substitution ? { modelSubstitution: substitution } : {}) }
  }

  /**
   * The main agent moves a task to another engine: a running turn is stopped (the task is not cancelled: no terminal
   * status, its chat and worktree stay), then it is retried on `engine` with a handover note saying where the work
   * stands. Any other open state (failed, stalled, waiting, queued) goes straight to the retry.
   */
  async reassignTask(
    taskId: string,
    engine: { provider: ProjectTaskProvider; model?: string | null; effort?: string | null },
    handover?: string,
  ): Promise<TaskActionResult> {
    const task = getTask(taskId)
    if (!task) throw new Error("Task not found")
    // Same table as retry and send, on the same derived status; a done task is continued in its own worktree too.
    const derived = getTaskExecutionView(task).status
    const refused = taskActionPolicy({ status: task.status === "cancelled" ? "cancelled" : derived }).reassign
    if (refused) throw new Error(refused)
    const previous = getSubChatEngine(task)
    const run = this.running.get(taskId)
    const foreign = run ? [] : getTaskExecutionView(task).execution.activeRunIds
    if (run) {
      run.cancelled = true
      run.reassigning = true
      stopRun(run)
    }
    if (foreign.length) {
      markCancelIntent(task.taskSubChatId)
      for (const runId of foreign) getRunRegistry().cancel(runId, "Reassigned to another engine")
    }
    if (run || foreign.length) {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const fresh = getTask(taskId) ?? task
        if (!this.running.has(taskId) && getTaskExecutionView(fresh).execution.activeRunIds.length === 0) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      if (this.running.has(taskId)) throw new Error("The task's current turn could not be stopped; try again in a moment")
      // Parked, not terminal: retryTask takes it from here.
      this.emitTasksChanged(updateTask(taskId, { status: "stalled" }))
    }
    this.broker.orphanRun({ taskId })
    const note = [
      `This task was reassigned by the project's main chat from ${previous.provider}${previous.model ? ` (${previous.model})` : ""} to ${engine.provider}${engine.model ? ` (${engine.model})` : ""}.`,
      "Its working folder keeps everything done so far: run git status and git diff, read the recent commits and the task brief, then continue from there.",
      handover?.trim() ? `Handover: ${handover.trim()}` : "",
    ].filter(Boolean).join(" ")
    return this.retryTask(taskId, engine, { handover: note, reopenDone: true })
  }

  /**
   * «Скрыть»: dismiss a task the owner gave up on. Stored as `cancelled` (a
   * final status: no run outcome or recovery reopens it) plus a dismissed mark.
   */
  async dismissTask(taskId: string): Promise<ProjectTaskView> {
    const cancelled = await this.cancelTask(taskId, "owner")
    markTaskDismissed(taskId)
    this.emitTasksChanged(cancelled)
    return cancelled
  }

  /**
   * «Отметить решённым»: the owner settled what the task was waiting for. The
   * task becomes `done` (final); a later turn in its chat reopens it as usual.
   */
  async resolveTask(taskId: string): Promise<ProjectTaskView> {
    const task = getTask(taskId)
    if (!task) throw new Error("Task not found")
    const view = getTaskExecutionView(task)
    // A live turn waiting on AskUserQuestion is stored needs_input but shown running.
    const waiting = (status: string) => status === "needs_input" || status === "stalled"
    if (!waiting(view.status) && !waiting(task.status)) {
      throw new Error(`Only a task that needs input can be marked resolved (it is ${view.status})`)
    }
    const run = this.running.get(taskId)
    if (run) {
      run.cancelled = true
      run.resolved = true
      stopRun(run)
    }
    for (const runId of view.execution.activeRunIds) getRunRegistry().cancel(runId, "Resolved by the owner")
    this.queue = this.queue.filter((id) => id !== taskId)
    clearTaskWaiting(taskId)
    const resolved = updateTask(taskId, { status: "done", lastError: null, finishedAt: new Date() })
    this.emitTasksChanged(resolved)
    void this.pump()
    return resolved
  }

  /** Stop every running and queued task of a project. */
  async cancelProject(orchestratorChatId: string, actor: TaskCancelActor = "owner"): Promise<number> {
    let count = 0
    for (const task of getTaskExecutionViews(listTasks(orchestratorChatId, { limit: -1 }))) {
      if (task.orchestratorChatId !== orchestratorChatId ||
        !["queued", "running", "stalled", "needs_input"].includes(task.status)) continue
      await this.cancelTask(task.id, actor)
      count += 1
    }
    try { discardUndeliveredInbox(orchestratorChatId) } catch (error) { console.warn("[project-orchestrator] inbox not cleared:", error) }
    const state = this.orchestrators.get(orchestratorChatId)
    if (state) {
      state.stopping = true
      if (state.coalesceTimer) clearTimeout(state.coalesceTimer)
      state.coalesceTimer = null
      state.handle?.cancel()
    }
    return count
  }

  /**
   * Called when a task report arrives outside a runner-owned turn (the user
   * was driving the task chat): apply the status and tell the orchestrator.
   */
  onReportSubmitted(taskId: string): void {
    if (this.running.has(taskId)) return
    const task = getTask(taskId)
    if (!task || !task.report || task.status === "cancelled") return
    const status = statusAfterTurn({ turnFailed: false, report: task.report })
    const updated = updateTask(taskId, {
      status,
      finishedAt: status === "needs_input" ? null : new Date(),
    })
    this.emitTasksChanged(updated)
    // A waiting report parks the task and is woken by the sweep; nobody is asked to decide.
    if (task.report.status === "waiting") {
      if (!getTaskWaiting(taskId)?.durable) setTaskWaiting(taskId, this.sameProjectWake(task, waitingFromReport(task.report, Date.now())))
      if (isOwnerReviewWait(task.report)) this.notifyOwnerReview(updated)
      return
    }
    resetTaskNudges(taskId)
    this.notifyTaskWhenSettled(updated)
    void this.pump()
  }

  /** A task whose result is ready and waits for the owner's look: the main chat gets a turn with the summary, the owner a line, the idle sweep the reminders. */
  private notifyOwnerReview(task: ProjectTaskView): void {
    // i18n-ignore: text for the main agent and the owner's chat
    const note = "The result is ready and waits for the owner's look, not for a timer or for other work. Show the owner the summary (and any screenshots) in your next message, or tell them where to look. Gora reminds the owner after 30 min, 2 h and 6 h."
    this.notifyOrchestrator(task.orchestratorChatId, formatTaskUpdate({ ...task, note }), { taskId: task.id, taskStatus: task.status })
    postOrchestratorStatus(task.orchestratorChatId, `The result of "${task.title}" is ready for your look: ${oneLine(task.report?.summary ?? "", 200)}`)
  }

  private notifyTaskWhenSettled(updated: ProjectTaskView, extra?: TaskUpdateExtra): void {
    const execution = getTaskExecutionView(updated)
    if (execution.execution.activeRunIds.length === 0) {
      this.notifyOrchestratorForTask(execution, extra)
      return
    }
    // A report can arrive before the parent or its children have stopped.
    // Keep the report, but notify completion only for the same settled turn.
    const currentRunId = execution.execution.currentRunId
    void (async () => {
      let current = execution
      while (current.execution.activeRunIds.length > 0) {
        const settled = await Promise.all(current.execution.activeRunIds.map(id => getRunRegistry().whenFinished(id)))
        if (settled.some(run => run.status === "accepted" || run.status === "running")) return
        const fresh = getTask(updated.id)
        if (!fresh) return
        current = getTaskExecutionView(fresh)
        if (current.execution.currentRunId !== currentRunId) return
      }
      this.notifyOrchestratorForTask(current, extra)
    })().catch(error => console.warn("[project-orchestrator] waiting for task execution failed:", error))
  }

  private markHeadless(chatId: string, subChatId: string, active: boolean): void {
    if (active) this.headless.set(subChatId, chatId)
    else this.headless.delete(subChatId)
    // Renderer skips its auto-start for sub-chats that have a stream id.
    transcriptsSync().setHeadlessStream(subChatId, active)
    emit({ type: "run-changed", chatId, subChatId, active })
  }

  // ── Orchestrator auto-react ─────────────────────────────────────────────

  private notifyOrchestratorForTask(task: ProjectTaskView, extra?: TaskUpdateExtra): void {
    if (!["done", "failed", "needs_input", "stalled"].includes(task.status)) return
    // A blocked report was already told to the main agent as a question (the broker's row has the full text and who answers it).
    if (task.status === "needs_input" && this.broker.pending({ taskId: task.id }).some((question) => question.source === "report")) return
    let resolvedModel: string | null = null
    try {
      resolvedModel = getTaskExecutionView(task).execution?.resolvedModel ?? null
    } catch {
      // Run metadata is optional in the update.
    }
    // While a turn is in flight (stalled, waiting for an answer), a report stored before it began is an earlier turn's.
    const run = this.running.get(task.id)
    const earlierReport = Boolean(run && task.report && sameReport(task.report, run.reportBefore))
    const behind = this.dependentsNote(task)
    const note = [extra?.note, behind].filter(Boolean).join(" ") || undefined
    // A needs_input / stalled notice of a turn in flight must not carry the report of an earlier run: it would read as this run's.
    const staleReport = earlierReport && extra?.report === undefined && (task.status === "needs_input" || task.status === "stalled")
    const update = formatTaskUpdate({ ...task, resolvedModel, earlierReport, ...(staleReport ? { report: null } : {}), ...extra, ...(note ? { note } : {}) })
    // A clean "done" is normally only a status line. The main chat still gets a turn when it asked to be woken by this
    // task, or when this was its last open task: nothing else would ever wake it to take the result further.
    const wake = task.status === "done" && (wakeOnDoneRequested(task.id) || !this.hasOtherOpenTasks(task))
    const decision = wake || updateNeedsDecision(task, { limit: extra?.limit, unreported: extra?.unreported, note, earlierReport })
    this.notifyOrchestrator(task.orchestratorChatId, update, decision ? { taskId: task.id, taskStatus: task.status } : {
      decision: false,
      taskId: task.id,
      status: tm("srvMisc.orchestrator.taskDone", { title: task.title, summary: oneLine(task.report?.summary ?? "") }),
    })
  }

  private isStaleUpdate(row: { id: string; taskId: string | null }): boolean {
    const announced = this.announcedStatus.get(row.id)
    if (!row.taskId || (announced !== "needs_input" && announced !== "stalled")) return false
    const current = getTask(row.taskId)
    return !current || current.status !== announced
  }

  /** Whether the same main chat has another task that is still open (queued, running, stalled or waiting for input). */
  private hasOtherOpenTasks(task: ProjectTaskView): boolean {
    try {
      return listTasks(task.orchestratorChatId, { limit: -1 })
        .some(other => other.id !== task.id && ["queued", "running", "stalled", "needs_input"].includes(other.status))
    } catch {
      return true
    }
  }

  /** What the main chat should know about the queued tasks that wait for this one. */
  private dependentsNote(task: ProjectTaskView): string | null {
    const waiting = this.waitingDependents(task.id)
    if (!waiting.length) return null
    const names = waiting.slice(0, 5).map(item => `"${item.title}"`).join(", ") + (waiting.length > 5 ? ` and ${waiting.length - 5} more` : "")
    if (task.status === "done") {
      return task.report?.status === "partial"
        ? `${waiting.length} queued task(s) wait for it (${names}) and start on this PARTIAL work: if it is not enough for them, cancel or fix them now.`
        : null
    }
    return `${waiting.length} queued task(s) wait for it (${names}) and keep waiting: they start by themselves once it is done. ` +
      "Retry it (action=retry, on another engine if its provider is limited) or answer it; cancelling it holds them (you can re-point or start them)."
  }

  /**
   * Tell the project's main chat that a task changed. An update that needs a
   * decision joins the next orchestrator turn; updates arriving within the
   * coalescing window are one turn. One that needs none (`decision: false`:
   * a finished task with a clean report and nothing to review) never costs a
   * turn: the chat gets a one-line status and the orchestrator reads it with
   * its next turn.
   */
  notifyOrchestrator(
    orchestratorChatId: string,
    update: string,
    options: { decision?: boolean; status?: string; kind?: InboxKind; taskId?: string | null; taskStatus?: string; questionId?: string | null; dedupeKey?: string | null } = {},
  ): void {
    // Demo mode: the orchestrator never reacts on its own (no headless turn).
    if (isDemoMode()) return
    // A task the Hub created reports to the Hub (which tells the owner), not to a main chat that did not create it.
    if (options.taskId && (options.kind ?? "task_update") === "task_update" && this.routeToHub(options.taskId, update, options.taskStatus)) return
    const state = this.orchestratorState(orchestratorChatId)
    state.stopping = false
    const decision = options.decision !== false
    // Written before anything is scheduled: what the main agent was not told yet survives a restart.
    try {
      const row = enqueueInbox({
        orchestratorChatId, kind: options.kind ?? "task_update", decision, taskId: options.taskId ?? null, questionId: options.questionId ?? null,
        dedupeKey: options.dedupeKey ?? null,
        text: decision ? update : oneLine(update.replace(TASK_UPDATE_PREFIX, "").trim(), 400),
      })
      if (options.taskStatus) this.announcedStatus.set(row.id, options.taskStatus)
    } catch (error) {
      console.error("[project-orchestrator] the inbox row was not written:", error)
      return
    }
    if (!decision) {
      if (options.status) postOrchestratorStatus(orchestratorChatId, options.status)
      return
    }
    this.scheduleFlush(orchestratorChatId)
  }

  private routeToHub(taskId: string, update: string, taskStatus?: string): boolean {
    try {
      const task = getTask(taskId)
      if (!task) return false
      return routeTaskUpdateToHub(task, update, originStatusOfTaskStatus(taskStatus ?? task.status))
    } catch (error) {
      console.warn("[project-orchestrator] could not route a task update to the Hub:", error)
      return false
    }
  }

  /**
   * The Hub hands the owner's request to a project's main agent. It is a turn of the main chat like any update: queued behind
   * a turn in flight and behind the owner's own typing. The closing answer of that turn goes back to the Hub (`flushOrchestrator`).
   */
  deliverFromHub(orchestratorChatId: string, input: { message: string; files?: readonly string[]; projectName: string; hubSubChatId?: string | null }): { deliveryId: string; state: "starting" | "queued" } {
    const text = buildDelegationText({ message: input.message, files: input.files, projectName: input.projectName })
    const state = this.orchestratorState(orchestratorChatId)
    const subChat = getOrchestratorSubChat(orchestratorChatId)
    const busy = state.running || state.coalesceTimer !== null || Boolean(subChat && getRunRegistry().isActive(subChat.id))
    const row = enqueueInbox({ orchestratorChatId, kind: HUB_DELEGATION_KIND as InboxKind, decision: true, text })
    rememberDelegation(row.id, { subChatId: input.hubSubChatId ?? null, project: input.projectName })
    state.stopping = false
    // The owner waits for this one: an idle main chat starts at once, a busy one takes it when its turn ends.
    if (busy) this.scheduleFlush(orchestratorChatId)
    else void this.flushOrchestrator(orchestratorChatId)
    return { deliveryId: row.id, state: busy ? "queued" : "starting" }
  }

  /** What the main agent said last in its chat (the closing words of its newest turn). */
  private lastMainAnswer(subChatId: string): string {
    try {
      // The newest turn only: its owner message ends the walk.
      return transcriptsSync().findLast(subChatId, (message) =>
        message?.role === "user" ? "" : extractAssistantTextFromMessages([message]) || undefined) ?? ""
    } catch {
      return ""
    }
  }

  /** The main agent has something to hear: gather updates for the coalescing window, then start its turn. */
  private scheduleFlush(orchestratorChatId: string): void {
    if (isDemoMode()) return
    const state = this.orchestratorState(orchestratorChatId)
    if (this.coalesceMs <= 0) {
      void this.flushOrchestrator(orchestratorChatId)
      return
    }
    // A turn in flight flushes what arrived meanwhile when it ends; otherwise gather for the window, then go.
    if (state.running || state.coalesceTimer || state.retryTimer) return
    state.coalesceTimer = setTimeout(() => {
      state.coalesceTimer = null
      void this.flushOrchestrator(orchestratorChatId)
    }, this.coalesceMs)
    state.coalesceTimer.unref?.()
  }

  private orchestratorState(orchestratorChatId: string): OrchestratorState {
    const existing = this.orchestrators.get(orchestratorChatId)
    if (existing) return existing
    const state: OrchestratorState = { running: false, handle: null, retryTimer: null, coalesceTimer: null, stopping: false }
    this.orchestrators.set(orchestratorChatId, state)
    return state
  }

  private async flushOrchestrator(orchestratorChatId: string): Promise<void> {
    if (isDemoMode()) return
    const state = this.orchestratorState(orchestratorChatId)
    if (state.running) return
    // A drain holds the main agent's automatic turns: what arrives stays in the inbox (a table) and is told after it.
    if (isDraining()) return
    // A question that was answered (by the owner, from its card) while it waited in the inbox is not news any more.
    const stale = listUndeliveredInbox(orchestratorChatId).filter((row) => {
      if (row.kind !== "question" || !row.questionId) return false
      const question = getQuestion(row.questionId)
      return !question || !UNANSWERED_STATES.includes(question.state) || question.routedTo === "owner"
    })
    if (stale.length) markInboxDelivered(stale.filter((row) => row.decision).map((row) => row.id))
    const rows = listUndeliveredInbox(orchestratorChatId)
    const decisionRows = rows.filter((row) => row.decision)
    if (decisionRows.length === 0) return
    const db = getDatabase()
    const projectChat = db.select().from(chats).where(eq(chats.id, orchestratorChatId)).get()
    const subChat = getOrchestratorSubChat(orchestratorChatId, db)
    if (!projectChat || !subChat) {
      markInboxDelivered(rows.map((row) => row.id))
      return
    }
    const retryLater = () => {
      if (state.retryTimer) return
      state.retryTimer = setTimeout(() => {
        state.retryTimer = null
        void this.flushOrchestrator(orchestratorChatId)
      }, this.busyRetryMs)
      state.retryTimer.unref?.()
    }
    // The owner is talking to the orchestrator right now: the automatic turn waits for them, never the other way round.
    if (await this.isStreaming(subChat.id)) {
      retryLater()
      return
    }
    const project = db.select().from(projects).where(eq(projects.id, projectChat.projectId)).get()
    // A «needs input» or «stalled» notice whose task has moved on (answered, resumed, retried, finished) is dropped:
    // it was true when written and is false now (rt #7).
    const goneStale = decisionRows.filter((row) => this.isStaleUpdate(row))
    if (goneStale.length) markInboxDelivered(goneStale.map((row) => row.id))
    const live = decisionRows.filter((row) => !this.isStaleUpdate(row))
    if (live.length === 0) return
    const delegations = live.filter((row) => (row.kind as string) === HUB_DELEGATION_KIND)
    const updates = live.filter((row) => (row.kind as string) !== HUB_DELEGATION_KIND).map((row) => row.text)
    const texts = live.map((row) => row.text)
    const heard = rows.filter((row) => !row.decision).map((row) => row.text).slice(-MAX_DIGEST_LINES)
    const cut = takeOrchestratorCut(orchestratorChatId)
    const stoppedHelpers = takeDrainStoppedChatChildren(orchestratorChatId)
    // Told here: they do not bring the chat back once more.
    if (stoppedHelpers.length) withParentWake((wake) => wake.seen(subChat.id, stoppedHelpers.map((helper) => helper.id)))
    // The owner's request through the Hub comes first, as its own message; task updates follow as one block.
    const body = [...delegations.map((row) => row.text), ...(updates.length ? [withDigest(combineTaskUpdates(updates), heard)] : [])].join("\n\n---\n\n")
    const prompt = (cut ? `${DRAIN_ORCHESTRATOR_CUT_NOTE}\n\n` : "") + (stoppedHelpers.length ? `${drainChildrenNote(stoppedHelpers)}\n\n` : "") + (updates.length ? body : withDigest(body, heard))
    state.running = true
    this.markHeadless(orchestratorChatId, subChat.id, true)
    let interrupted = false
    let ran = false
    let turnOutcome: { failed: boolean; errorText: string | null; cancelled?: boolean } | null = null
    try {
      state.handle = await this.startTurn({
        chatId: orchestratorChatId,
        subChatId: subChat.id,
        prompt,
        origin: originOfTaskUpdates(texts),
        // The chat's own engine, mode and reasoning level: the report never goes to another provider.
        provider: isStorableSubChatProvider(subChat.provider) ? subChat.provider as EngineTurnInput["provider"] : "claude-code",
        model: subChat.model,
        mode: subChat.mode === "plan" ? "plan" : "agent",
        reasoning: lastOwnerReasoning(subChat.id, subChat.provider ?? "claude-code"),
        cwd: project?.path ?? projectChat.worktreePath ?? process.cwd(),
        projectPath: project?.path,
        sessionId: subChat.sessionId,
        onlyIfIdle: true,
      })
      const outcome = await state.handle.done
      ran = true
      turnOutcome = outcome
      // The owner's message took the sub-chat while this turn ran: what it was told is not lost, it stays in the inbox and goes again after them.
      interrupted = !state.stopping && Boolean(outcome.cancelled) && !outcome.failed
      if (outcome.failed && outcome.errorText !== "Cancelled") {
        console.warn("[project-orchestrator] orchestrator turn failed:", outcome.errorText)
      }
    } catch (error) {
      if (error instanceof SubChatBusyError || (error as { name?: string } | null)?.name === "SubChatBusyError") {
        // The owner's turn started between the check and this start: yield to it.
        interrupted = true
      } else {
        console.error("[project-orchestrator] orchestrator turn could not start:", error)
      }
    } finally {
      state.handle = null
      state.running = false
      this.markHeadless(orchestratorChatId, subChat.id, false)
      emit({ type: "tasks-changed", orchestratorChatId, projectId: projectChat.projectId })
    }
    if (interrupted && !state.stopping) {
      retryLater()
      return
    }
    // Told (the turn ran, or failed on its own): the rows are done. A turn that could not start leaves them for the next flush.
    if (!ran || state.stopping) return
    // The main agent answered the owner's request that came through the Hub: its closing words go back to the Hub.
    if (delegations.length && turnOutcome) {
      try { relayDelegationAnswer(delegations.map((row) => row.id), turnOutcome, turnOutcome.failed ? "" : this.lastMainAnswer(subChat.id)) } catch (error) { console.warn("[project-orchestrator] the answer was not passed to the Hub:", error) }
    }
    markInboxDelivered(rows.map((row) => row.id))
    if (listUndeliveredInbox(orchestratorChatId).some((row) => row.decision)) void this.flushOrchestrator(orchestratorChatId)
  }
}

/** Always-visible one-liner: the first line, no longer than `max` characters. */
function oneLine(text: string, max = 240): string {
  const line = text.split("\n").map(part => part.trim()).find(Boolean) ?? ""
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

/** The decisions-needed updates, then the one-line facts that came in without needing a turn. */
function withDigest(prompt: string, digest: readonly string[]): string {
  if (!digest.length) return prompt
  return `${prompt}\n\nAlso finished meanwhile, nothing to decide (the user already saw a status line for each):\n${digest.map(line => `- ${line}`).join("\n")}`
}

/** The reason a run is cancelled with: it ends up on the run, so «who stopped it» is never lost. */
export function cancelReasonOf(actor: TaskCancelActor): string {
  return `Cancelled by ${actor === "main_agent" ? "main agent" : actor}`
}

/** Stop a task's turn on request: the intent is marked before anything is killed, so the exit is read as a cancel. */
export interface DrainChildRun {
  id: string
  status: string
  target: string
  parentRunId: string | null
  /** The task whose chat the helper runs under (null for any other chat). */
  taskId: string | null
  state: "running" | "stopping"
}

export interface DrainStatus {
  active: boolean
  since: number | null
  expiresAt: number | null
  reason: string | null
  /** No run of any kind is active: the server can be recreated without cutting a turn. */
  idle: boolean
  activeRuns: Array<{ id: string; status: string; target: string; parentRunId?: string | null; chatId?: string | null }>
  /** The helper runs among `activeRuns` (subagents, workflow agents, API-agent children): `stopping` = the drain cancelled them with their task. */
  childRuns: DrainChildRun[]
  /** Tasks of the runner with a turn in flight: `saving` = told to commit and stop. */
  tasks: Array<{ taskId: string; state: "running" | "saving" }>
  /** Tasks the drain parked in the queue; they continue once after the restart. */
  parked: string[]
  openQuestions: number
  heldMessages: number
  /** Chats with no turn in flight whose helpers or workflows still work in the background: a restart cuts them (they go on by a new turn). */
  backgroundChats: string[]
}

function defaultActiveRuns(): Array<{ id: string; status: string; target: string; parentRunId: string | null; chatId: string | null }> {
  return getSqlite()
    .prepare("SELECT id, status, target, parent_run_id AS parentRunId, chat_id AS chatId FROM runs WHERE status IN ('accepted','running','queued','starting','pending')")
    .all() as Array<{ id: string; status: string; target: string; parentRunId: string | null; chatId: string | null }>
}

function stopRun(run: Pick<RunningTask, "subChatId" | "handle">): void {
  markCancelIntent(run.subChatId)
  run.handle?.cancel()
}

/**
 * The one line a task update carries when the task stopped on its provider's
 * usage limit: who is limited, until when in the owner's time zone, and how to
 * run the same task elsewhere (instead of the raw provider error, twice).
 */
async function limitFailureLine(task: Pick<ProjectTaskView, "id" | "provider">, limit: LimitErrorInfo): Promise<string> {
  const label = isAgentProviderId(task.provider) ? PROVIDER_LABELS[task.provider] : task.provider
  let state = "limited: usage limit reached"
  try {
    const { limitedTextForOwner, providerLimit } = await import("../usage-limits/runtime")
    state = limitedTextForOwner(limit.resetsAt ?? providerLimit(task.provider)?.until ?? null)
  } catch {
    // The limits runtime is optional here: the line still says what happened.
  }
  return `${label} (${task.provider}) is ${state}. The task's turn stopped on it; its chat and worktree are kept. ` +
    `Continue it on another provider: project_tasks action=retry {taskId: "${task.id}", provider: …} (action=providers lists the ones available now).`
}

export const projectTaskRunner = new ProjectTaskRunner()
questionBroker.bind(projectTaskRunner.brokerHost())
