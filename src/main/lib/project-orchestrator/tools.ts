import { PASSPORT_TOOL_NAME } from "../../../shared/passport"
import { getRedactorForAll } from "../secrets/redactor"
import { createSecretsAcpTools, createSecretsMcpTools } from "../secrets/agent-tools"
import { createTelegramAcpTools, createTelegramMcpTools } from "../telegram/tool"
import { PASSPORT_TOOL_DESCRIPTION, passportToolShape, runPassportTool } from "../passport"
import { tool as aiTool } from "ai"
import { GORA_PROJECT_MCP_SERVER } from "../../../shared/gora-mcp-servers"
import { resolvePurpose } from "../models/config"
import { eq } from "drizzle-orm"
import { z } from "zod"
import { chats, getDatabase, projects, subChats } from "../db"
import { getSubagentCatalog } from "../subagents/catalog"
import type { SubagentCatalog } from "../../../shared/subagent-selection"
import { applyIntegration, previewIntegration } from "./git"
import { taskBranchProblem } from "./task-branch"
import {
  createProjectTask,
  getOrchestratorSubChat,
  getProjectChat,
  getSubChatEngine,
  getTask,
  getTaskByChat,
  getTaskByIdempotencyKey,
  listTasks,
  updateTask,
} from "./repository"
import { projectTaskRunner, requestWakeOnDone, TaskCancelledError, type TaskQueueInfo } from "./runner"
import { getRunRegistry } from "../runs/registry"
import { chatRoots } from "../chat-files/roots"
import { agentToolSpecs } from "../agent-toolsets"
import { getChatFiles } from "../chat-files"
import {
  runScreenshotTool,
  SCREENSHOT_DESCRIPTION,
  SCREENSHOT_TOOL_NAME,
  screenshotToolShape,
} from "../chat-files/screenshot-tool"
import {
  runSendFileTool,
  SEND_FILE_TOOL_NAME,
  sendFileDescription,
  sendFileToolShape,
  SHOW_IMAGE_DESCRIPTION,
  SHOW_IMAGE_TOOL_NAME,
} from "../chat-files/send-file-tool"
import { ARTIFACT_LIST_DESCRIPTION, ARTIFACT_PUBLISH_DESCRIPTION, artifactListShape, artifactPublishShape, runArtifactListTool, runArtifactPublishTool } from "../artifacts/tool"
import { ARTIFACT_LIST_TOOL_NAME, ARTIFACT_TOOL_NAME } from "../../../shared/artifacts"
import { PRESENTATION_DESCRIPTION, presentationToolShape, runPresentationTool } from "../presentations/tool"
import { PRESENTATION_TOOL_NAME } from "../../../shared/presentations/schema"
import { OFFICE_TOOL_DESCRIPTION, OFFICE_TOOL_NAME, officeToolShape, runOfficeTool } from "../office"
import {
  EVO_MEMORY_TOOL,
  evoMemoryToolShape,
  MEMORY_GRAPH_TOOL,
  memoryGraphToolShape,
  type LifeToolDefinition,
} from "../life/mcp-handlers"
import { createServerAcpTools, createServerMcpTools } from "../servers/agent-tools"
import { getTaskExecutionView, getTaskExecutionViews } from "./execution-view"
import { acquireLock, heartbeatLock, listProjectLocks, queuedLockTarget, releaseLock as releaseLockRecord, normalizeLockTarget, LOCK_MAX_TTL_MS, type LockContext } from "./release-lock"
import { clearTaskWaiting, isTaskCancelledByAgent, loadTaskBaseCommit, markTaskCancelledByAgent, setTaskWaiting } from "./attention-marks"
import { waitingFromReport } from "./waiting"
import { describeTaskActions } from "./task-policy"
import { taskActionState } from "./task-control"
import { fallbackNote, isUsableEntry, pickFallback } from "../subagents/routing"
import { explicitOnlyProblem, gateTaskEngine, gateWanted } from "./engine-gate"
import { defaultTaskEffort, TASK_SIZES } from "./task-effort-default"
import { applyEffortCeiling } from "../subagents/routing-policy"
import { getEffectiveRoutingPolicy } from "../subagents/routing-store"
import { ROUTING_REQUIREMENTS } from "../../../shared/model-profiles"
import { advisoryLimitNote, limitedProviderError, modelIdEffort, presentEngineCatalog, resolveTaskEngine } from "./engine-catalog"
import { formatTaskEngine } from "./brief"
import { briefLint } from "./time-budget"
import { isNoticeReport } from "./question-risk"
import { compactIntegration, compactTask, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, listRow } from "./task-compact"
import { parseModelId } from "./model-catalog"
import { TASK_EFFORT_MAX_LENGTH, ULTRA_EFFORT, ultraTaskEffort } from "../../../shared/task-effort"
import { applyAgentDefaults, resolveTaskAgent } from "../gora-agents/delegation"
import { findAgentRow } from "../gora-agents/store"
import type { GoraAgentView } from "../../../shared/gora-agents"
import {
  isProjectTaskProvider,
  taskBriefSchema,
  taskReportSchema,
  type ProjectTaskProvider,
  type ProjectTaskView,
} from "./types"

import { normalizeTaskReportInput } from "./report-input"
import { readTaskTail, runAnswerAction, runAskOwnerAction, runMonitorAction, runQuestionsAction, describeQuestion } from "./task-control"
import { questionBroker } from "./question-broker"
import { GOAL_BOARD_TOOL_DESCRIPTION, goalBoardToolShape, runGoalBoardTool } from "../goal-board/store"
import * as structureTool from "../structure/tool-registration"
import { designRoleFor } from "../structure/guide"
import { resolveChatInfo } from "../structure/tool-run"
import * as designTool from "../design/tool-registration"
import * as canvasTool from "../design/canvas-tool-registration"
import { designClosingBlock } from "../design/closing"
import { ownDefectNudge } from "./report-nudge"
import { GOAL_BOARD_TOOL_NAME } from "../../../shared/goal-board"

import { PROJECT_WORKSPACE_TOOL_DESCRIPTION, PROJECT_WORKSPACE_TOOL_NAME, projectWorkspaceToolShape, runProjectWorkspaceTool } from "./workspace-tool"
import { CODE_TOOL_NAME, codeInputShape, codeToolDescription, formatCodeResult, runCode } from "../code-mode"

export const PROJECT_TASKS_TOOL_NAME = "project_tasks"
export const TASK_REPORT_TOOL_NAME = "task_report"
export const TASK_WAIT_TOOL_NAME = "task_wait"
export const RELEASE_LOCK_TOOL_NAME = "release_lock"
export const PROJECT_MCP_SERVER_NAME = GORA_PROJECT_MCP_SERVER

/** One task of a create call: the fields of a single create, plus its prerequisites. */
const taskSpecSchema = z.object({
  title: z.string().min(1).max(200).describe("Short task title."),
  objective: z.string().min(1).max(4_000).describe("What the task must achieve."),
  context: z.string().max(8_000).optional(),
  inputFiles: z.array(z.string()).max(100).optional(),
  constraints: z.array(z.string()).max(50).optional(),
  successCriteria: z.array(z.string()).max(50).optional(),
  expectedOutput: z.string().max(2_000).optional(),
  scopePaths: z.array(z.string()).max(100).optional().describe("Paths (files or folders) this task may change. Two writing tasks whose paths overlap are run one after the other automatically."),
  provider: z.string().optional().describe("Engine for this task, exactly as action=providers lists it."),
  agent: z.string().max(80).optional().describe("A system agent (slug or id from \"# System agents\") to run this task as: its prompt and skills apply and its engine, model and effort are the defaults (provider/model/effort here override them)."),
  model: z.string().max(200).optional(),
  effort: z.string().max(TASK_EFFORT_MAX_LENGTH).optional(),
  size: z.enum(TASK_SIZES).optional().describe("Size of the work: small (a few lines, a copy or style tweak, one bug) runs at effort medium, normal (a feature) at high, hard (tricky logic, concurrency, security) at xhigh. Used only when no effort is named and the owner's Settings set none; omit it for the engine's own default."),
  ownerRequested: z.boolean().optional().describe("Set true ONLY when the owner explicitly asked in chat for the engine you name, and it is marked slow/unreliable (explicit only) in action=providers. Never set it on your own judgment."),
  taskKind: z.string().min(1).max(40).optional().describe("Kind of work (explore, implement, refactor, review, test, debug, research, docs, design, bulk). With no provider, the engine is chosen for it by the owner's routing rules and the models' profiles."),
  requires: z.array(z.enum(ROUTING_REQUIREMENTS)).max(4).optional().describe("What the engine must be able to do (tools, vision, long-context, readonly)."),
  mode: z.enum(["plan", "agent"]).optional(),
  useWorktree: z.boolean().optional(),
  baseBranch: z.string().min(1).max(200).optional().describe("Local git branch the task worktree starts from (default: the project's default branch). Use it for work that belongs on another checkout's branch."),
  branchName: z.string().min(1).max(200).optional().describe("Name for this task's git branch, e.g. feat/design-contract (a valid git ref name that does not exist yet; used as given, nothing is prefixed). Default: a generated name. Ignored without a worktree."),
  idempotencyKey: z.string().min(1).max(200).optional().describe("Stable key for this task (default: slug of the title). Other tasks name it in dependsOn."),
  dependsOn: z
    .array(z.string().min(1).max(200))
    .max(50)
    .optional()
    .describe("idempotencyKeys of tasks in this call (or of earlier tasks), or task ids, that must be done before this one starts. It then starts by itself when they are done; it fails without starting if one of them fails or is cancelled."),
  wakeOnDone: z.boolean().optional().describe("Wake the main chat when this task is done, even if it finishes cleanly. Set it when your next step depends on its result (rounds, a loop you drive, a review you will act on). The last open task always wakes you."),
})
export type TaskSpec = z.infer<typeof taskSpecSchema>

export const projectTasksToolShape = {
  action: z
    .enum(["providers", "create", "list", "get", "send", "cancel", "retry", "integrate", "questions", "answer", "ask_owner", "reassign", "monitor", "update"])
    .describe(
      "providers: engines for tasks (provider ids, models, efforts, what each is good at, availability, usage limits). create: start task chats: one (title, objective), or a whole plan in ONE call with tasks[] (each task with its own idempotencyKey, provider/model/effort, scopePaths and dependsOn; independent tasks start together, dependents start by themselves when their prerequisites are done; tasks beyond the free slots are queued and say why). list: compact, one short row per task (paged: limit/offset, status filter; detail=true for full rows); get: one task in full. send: follow-up message to a task; a task that has not started yet stores it and the agent reads it with its first turn (the message does not start it earlier; a task held by a cancelled prerequisite - state held, never failed - is started by it). update: change a task that has not started (queued): dependsOn / addDependsOn / removeDependsOn (ids or idempotencyKeys, no cycles; e.g. insert a new task into a chain) and notes for its first turn. cancel: stop a task. retry: run a failed or cancelled task again in its own chat and worktree, optionally on another provider/model/effort (e.g. after its provider hit a usage limit); on a queued task it only moves it to another engine. Retrying a prerequisite lets the dependents that waited for it continue; a held task can also be re-pointed with retry {taskId, dependsOn}. integrate: merge finished task branches (dryRun first). " +
      "questions: the questions your tasks' agents (and their subagents) ask, waiting for you, plus earlier decisions (query searches them). answer: answer one (questionId, text or answers, rationale) when it is technical and reversible: the agent gets it at once. ask_owner: put one to the owner (questionId, ONE concrete question, whyBlocking, options): it becomes an answerable card in this chat and on the task board, so do not repeat it in text; their answer reaches the task by itself. reassign: stop a running task WITHOUT cancelling it and continue its worktree on another engine (provider, model, effort, handover) or, with none named, on its own (also for an interrupted, parked or finished task). A task that ends a turn without task_report is never done: it is parked, nudged once, and you are told; a task that waits uses task_report status waiting. monitor: one digest per open task: age, last step, silence, pending question, blockers, queue reason.",
    ),
  title: z.string().min(1).max(200).optional().describe("create: short task title."),
  objective: z.string().max(4_000).optional().describe("create: what the task must achieve."),
  context: z.string().max(8_000).optional().describe("create: relevant project state and decisions. With tasks[], it is shared: it is put in front of every task's own context."),
  inputFiles: z.array(z.string()).max(100).optional().describe("create: files the agent should read first. With tasks[], added to every task's own list."),
  constraints: z.array(z.string()).max(50).optional().describe("create: rules the agent must respect. With tasks[], added to every task's own constraints."),
  successCriteria: z.array(z.string()).max(50).optional().describe("create: how to know the task is done. With tasks[], added to every task's own criteria."),
  expectedOutput: z.string().max(2_000).optional().describe("create: what to deliver."),
  scopePaths: z
    .array(z.string())
    .max(100)
    .optional()
    .describe("create: paths (files or folders) this task may change; used for overlap warnings."),
  provider: z
    .string()
    .optional()
    .describe(
      "create, retry, reassign, send: engine for the task, exactly as action=providers lists it: claude-code, codex, kimi, a custom ACP agent (acp:…) or a local model (acp:local-…). " +
      "Choose it on purpose per task. Omitted: the owner's default for new project tasks, or this main chat's own engine when none is available (action=providers shows which); on retry, the task's own engine. A provider at its usage limit is refused.",
    ),
  agent: z.string().max(80).optional().describe("create: a system agent (slug or id from \"# System agents\") to run the task as. Its prompt and skills apply to the task chat and its engine, model and effort are the defaults; an explicit provider/model/effort overrides them. Refused when system agents are off in this project."),
  model: z.string().max(200).optional().describe("create, retry, reassign, send: a model id that provider lists in action=providers. Omit for the provider's default (retry on the same provider: the task's model). Unknown ids are refused."),
  effort: z
    .string()
    .max(TASK_EFFORT_MAX_LENGTH)
    .optional()
    .describe("create, retry, send: reasoning level, one of the efforts action=providers lists for that model (Claude: low|medium|high|xhigh|max; Codex: its id suffixes; Kimi: its thinking values), or \"ultra\" where the model lists ultra (native: Claude ultracode, a Codex [ultra] id; fan-out: the model's level plus a guide to split the work over Task subagents). \"ultra:<level>\" runs ultra at that level (Claude, fan-out models). Pass the level here, not as a [suffix] of a Claude or Kimi model. Omit for the default."),
  size: z.enum(TASK_SIZES).optional().describe("create: Size of the work: small (a few lines, a copy or style tweak, one bug) runs at effort medium, normal (a feature) at high, hard (tricky logic, concurrency, security) at xhigh. Used only when no effort is named and the owner's Settings set none; omit it for the engine's own default."),
  ownerRequested: z.boolean().optional().describe("create, retry, reassign, send: Set true ONLY when the owner explicitly asked in chat for the engine you name, and it is marked slow/unreliable (explicit only) in action=providers. Never set it on your own judgment."),
  taskKind: z.string().min(1).max(40).optional().describe("create: kind of work (explore, implement, refactor, review, test, debug, research, docs, design, bulk). With no provider, the engine is chosen for it by the owner's routing rules and the models' profiles (action=providers and subagent_recommend show them)."),
  requires: z.array(z.enum(ROUTING_REQUIREMENTS)).max(4).optional().describe("create: what the engine must be able to do (tools, vision, long-context, readonly)."),
  mode: z.enum(["plan", "agent"]).optional().describe("create: agent (default) edits code; plan is read-only."),
  useWorktree: z.boolean().optional().describe("create: isolated git worktree (default true)."),
  baseBranch: z.string().min(1).max(200).optional().describe("create: local git branch the task worktree starts from (default: the project's default branch)."),
  branchName: z.string().min(1).max(200).optional().describe("create: name for the task's git branch, e.g. feat/design-contract (valid git ref name, must not exist yet; nothing is prefixed). Default: generated. In tasks[] give it per task."),
  idempotencyKey: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("create: stable key for this task (e.g. title slug). Reuse it on retries."),
  dependsOn: z
    .array(z.string().min(1).max(200))
    .max(50)
    .optional()
    .describe("create: idempotencyKeys or task ids of tasks that must be done before this one starts (it starts by itself when they are done)."),
  wakeOnDone: z.boolean().optional().describe("create: Wake the main chat when this task is done, even if it finishes cleanly. Set it when your next step depends on its result (rounds, a loop you drive, a review you will act on). The last open task always wakes you."),
  tasks: z
    .array(taskSpecSchema)
    .max(50)
    .optional()
    .describe("create: a whole plan in ONE call, instead of title/objective: every task with its own idempotencyKey, provider/model/effort, scopePaths and dependsOn. Independent tasks start together (up to the limits in action=providers); dependents start when their prerequisites are done. Nothing is created if any task is invalid; resend the fixed plan (idempotencyKeys make that safe)."),
  taskId: z.string().optional().describe("get/send/update/cancel/retry/reassign/monitor/questions: task id."),
  questionId: z.string().optional().describe("answer/ask_owner: the id of the question (action=questions lists them)."),
  text: z.string().max(20_000).optional().describe("answer: your answer in words (it answers the first question; use answers for several; an option label or an approval word like \"approve\" picks that option, e.g. to approve a plan). send: accepted as an alias of message."),
  answers: z.record(z.string(), z.string()).optional().describe("answer: {question text or number: answer} for one or several questions; pick one of the offered options by its label."),
  rationale: z.string().max(2_000).optional().describe("answer: one line why you decided so; it is kept in the decision log other answers are checked against."),
  question: z.string().max(2_000).optional().describe("ask_owner: the ONE concrete question for the owner, with your recommendation."),
  whyBlocking: z.string().max(1_000).optional().describe("ask_owner: why the work cannot go on without the owner's answer."),
  options: z.array(z.string().max(300)).max(8).optional().describe("ask_owner: the answers the owner can pick."),
  query: z.string().max(200).optional().describe("questions: search the decision log (answered questions and their rationale) instead of listing what waits."),
  handover: z.string().max(4_000).optional().describe("reassign: what the new engine must know (what is done, what is left, pitfalls)."),
  taskIds: z.array(z.string()).max(50).optional().describe("integrate: task ids in merge order."),
  message: z.string().max(20_000).optional().describe("send: follow-up message for the task agent. Works while the task is running."),
  delivery: z.enum(["interrupt", "after_turn"]).optional().describe("send while the task is running: after_turn (default) delivers it when the current turn ends and never interrupts the work; interrupt stops its current turn (and any command it started) and continues immediately in the same session with your message: use it only when the task is on the wrong track right now. A task waiting on a question gets action=answer, not send."),
  ownerApproved: z.boolean().optional().describe("retry of a cancelled task: true only after the owner told you to run it again. A task the owner cancelled or hid is not restarted without it."),
  status: z
    .array(z.enum(["queued", "running", "needs_input", "stalled", "done", "failed", "cancelled"]))
    .optional()
    .describe("list: filter by statuses."),
  detail: z.boolean().optional().describe("list: full rows (briefs aside) instead of one short row per task; integrate: every changed file and the full check output. The default is compact so the result stays small."),
  limit: z.number().int().min(1).max(LIST_MAX_LIMIT).optional().describe(`list: rows per page (default ${LIST_DEFAULT_LIMIT}); integrate without taskIds: how many of the newest done tasks to include (default 30).`),
  offset: z.number().int().min(0).optional().describe("list: skip this many rows (the previous answer's nextOffset)."),
  addDependsOn: z.array(z.string().min(1).max(200)).max(50).optional().describe("update: add prerequisites (task ids or idempotencyKeys) to a task that has not started."),
  removeDependsOn: z.array(z.string().min(1).max(200)).max(50).optional().describe("update: drop these prerequisites (ids or keys)."),
  notes: z.string().max(8_000).optional().describe("update: a note for the agent of a task that has not started; it reads it with its first turn."),
  dryRun: z.boolean().optional().describe("integrate: true (default) previews only; false merges and runs checks."),
}

const projectTasksInputSchema = z.object(projectTasksToolShape)
type ProjectTasksInput = z.infer<typeof projectTasksInputSchema>

/**
 * Lenient on purpose: agents answer in free text (a string for the next steps,
 * "pass (30/30)" for a result), and a strict schema made the whole report fail
 * with -32602. `normalizeTaskReportInput` reads what they wrote.
 */
export const taskReportToolShape = {
  status: z.string().describe("completed | partial | blocked | waiting. waiting: you are not finished and nothing blocks you, you only have to wait (other tasks, a long background run, a delay): give wake, end your turn, Gora wakes you with a message. Never end a turn with ScheduleWakeup or a bare \"I am waiting\" instead. When the work is finished and only the owner has to look at it, that is not a wait: report completed with the result (and screenshots), or waiting with wake {owner: true}; never a long afterMinutes timer."),
  summary: z.string().min(1).describe("What was done and the outcome, or what blocks you."),
  filesChanged: z.union([z.array(z.string()), z.string()]).optional(),
  tests: z
    .union([
      z.array(z.union([
        z.object({
          command: z.string().optional(),
          result: z.string().optional().describe("pass | fail | skipped (anything else is read as one of them; put the numbers in notes)."),
          notes: z.string().optional(),
        }).passthrough(),
        z.string(),
      ])),
      z.string(),
    ])
    .optional(),
  nextSteps: z.union([z.array(z.string()), z.string()]).optional().describe("What is still to do, one item each (a single string is split into items)."),
  verification: z.array(z.union([
    z.object({
      checkId: z.string().optional().describe("The check id (or adhoc:… id) `verify` answered with."),
      runId: z.string().optional().describe("The runId from the verify answer."),
      decision: z.string().optional().describe("cached | ran | deduped, as verify answered."),
      evidence: z.string().optional().describe("The evidence log path from the verify answer."),
    }).passthrough(),
    z.string(),
  ])).optional().describe("The checks this report rests on, copied from `verify` answers (checkId, runId, decision, evidence). Cite them instead of retelling logs; the main agent reads them and does not re-run a check that passed."),
  wake: z.object({
    tasks: z.array(z.string()).optional().describe("Task ids that must report done; you are also woken when one of them fails or is cancelled."),
    afterMinutes: z.number().optional().describe("Wake after this many minutes (at most 1440)."),
    untilFile: z.string().optional().describe("Wake when this file exists (a relative path is read in your working folder)."),
    untilPid: z.number().optional().describe("Wake when this process id has exited (a host pid; not one inside a docker/sandbox)."),
    subagents: z.boolean().optional().describe("Wake when every sub-agent you started has finished (use this instead of a blind afterMinutes wait)."),
    backgroundJob: z.boolean().optional().describe("Wake when your background job (a run_in_background shell, Monitor, workflow) has finished. Your background process is kept alive while you wait, and its end wakes you."),
    releaseLock: z.string().optional().describe("Wake when the release lock with this target (release_lock) is free and it is your turn. Use it after release_lock acquire answered that someone else holds it."),
    owner: z.boolean().optional().describe("The result is ready and only the owner has to look at it: the main chat is told at once and the owner is reminded. Use this (or status completed with screenshots) instead of a long afterMinutes timer."),
  }).passthrough().optional().describe("status waiting only: when Gora wakes you; the first condition that holds wakes you. With no condition you are woken after 24 hours."),
}

export interface ProjectToolContext {
  chatId: string
  subChatId?: string
  /** Server-owned capability captured when tools are created, never model input. */
  runId?: string | null
  /** Set when the Hub's own turn launches the work: the engine that turn runs on, the default for a task that names none (after Settings → Модели). */
  hubEngine?: { provider: string; model: string | null } | null
  /** Set when the Hub's own turn launches the work: the Hub sub-chat that asked, recorded as the task's creator so its updates come back to the Hub. */
  hubSubChatId?: string | null
  /** API agents (OpenAI-compatible endpoints): the short action set of the `design` tool. */
  compactTools?: boolean
}

/** The compact task (counts and clipped lines): what create, send, cancel, retry and reassign answer with. */
function taskLine(storedTask: ProjectTaskView) {
  return compactTask(taskSummary(storedTask))
}

function taskSummary(storedTask: ProjectTaskView) {
  const task = storedTask.execution ? storedTask : getTaskExecutionView(storedTask)
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    provider: task.provider,
    model: task.model,
    effort: task.effort ?? null,
    agent: task.agentId ? (findAgentRow(task.agentId)?.slug ?? task.agentId) : null,
    /** What the provider actually ran (e.g. opus → claude-opus-5-5), once a turn started. */
    resolvedModel: task.execution?.resolvedModel ?? null,
    mode: task.mode,
    scopePaths: task.scopePaths,
    dependsOn: (task.dependsOn ?? []).map(dependency => ({ taskId: dependency.taskId, ...(dependency.implicit ? { sharesFiles: true } : {}) })),
    branch: task.branch ?? null,
    report: task.report,
    previousReport: task.previousReport ?? null,
    execution: task.execution,
    lastError: task.lastError,
    taskChatId: task.taskChatId,
    ...(task.status === "cancelled" ? { cancelledBy: (task as { cancelledBy?: string | null }).cancelledBy ?? null } : {}),
    ...((task as { waiting?: { reason: string; until: number } | null }).waiting ? { waiting: (task as { waiting?: { reason: string; until: number } }).waiting } : {}),
  }
}

/** The shared fields of a batch create, merged into each task of `tasks[]` (the schema accepts them, so they must act). */
export function applyBatchDefaults(specs: readonly TaskSpec[], shared: {
  context?: string; constraints?: string[]; inputFiles?: string[]; successCriteria?: string[]; expectedOutput?: string
  provider?: string; model?: string; effort?: string; mode?: "plan" | "agent"; useWorktree?: boolean; baseBranch?: string
}): TaskSpec[] {
  const list = (a?: string[], b?: string[]) => [...new Set([...(a ?? []), ...(b ?? [])])]
  return specs.map((spec) => {
    const context = [shared.context?.trim(), spec.context?.trim()].filter(Boolean).join("\n\n")
    const merged: TaskSpec = {
      ...spec,
      ...(context ? { context: context.slice(0, 8_000) } : {}),
      constraints: list(shared.constraints, spec.constraints).slice(0, 50),
      inputFiles: list(shared.inputFiles, spec.inputFiles).slice(0, 100),
      successCriteria: list(shared.successCriteria, spec.successCriteria).slice(0, 50),
      expectedOutput: spec.expectedOutput ?? shared.expectedOutput,
      mode: spec.mode ?? shared.mode,
      useWorktree: spec.useWorktree ?? shared.useWorktree,
      baseBranch: spec.baseBranch ?? shared.baseBranch,
    }
    // The engine of the call is the default of tasks that name none; a task that names its own provider keeps its own model and level.
    if (!spec.provider && shared.provider) {
      merged.provider = shared.provider
      merged.model = spec.model ?? shared.model
      merged.effort = spec.effort ?? shared.effort
    } else if (spec.provider && spec.provider === shared.provider) {
      merged.model = spec.model ?? shared.model
      merged.effort = spec.effort ?? (spec.model ? undefined : shared.effort)
    }
    return merged
  })
}

function slug(text: string): string {
  return text
    .toLowerCase()
    // i18n-ignore: slug regex over user text, not UI
    .replace(/[^a-z0-9а-яё]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
}

/** The catalog entry of one provider; null when discovery could not answer. */
async function loadCatalogFor(provider: string) {
  try {
    return await getSubagentCatalog({ provider })
  } catch {
    return null
  }
}

/**
 * The refusal for a provider at its usage limit, with the providers that can
 * take the work now; null when `provider` is not limited. `catalog` is that
 * provider's entry, so the alternatives come from the whole catalog.
 */
async function limitedRefusal(provider: string, catalog: SubagentCatalog | null): Promise<Record<string, unknown> | null> {
  const entry = catalog?.providers.find(item => item.id === provider)
  if (!entry?.limited || entry.limited.advisory) return null
  const all = await getSubagentCatalog().catch(() => null)
  return {
    ok: false,
    error: `${limitedProviderError(entry, all ?? { providers: [entry] })} Pass one of them as provider (action=providers lists their models), or wait for the reset.`,
    limited: { provider, until: entry.limited.until === null ? null : new Date(entry.limited.until).toISOString() },
  }
}

/** The answer for an idempotencyKey that already has a task: its state, and how to run it again when it failed or was cancelled. */
function existingTaskAnswer(storedTask: ProjectTaskView): Record<string, unknown> {
  const full = taskSummary(storedTask)
  const task = compactTask(full) as { id: string; status: string }
  const rerun = task.status === "failed" || task.status === "cancelled"
  return {
    ok: true,
    status: "existing",
    task,
    engine: formatTaskEngine(full),
    note: rerun
      ? `This idempotencyKey belongs to task ${task.id}, which is ${task.status}: nothing was started. To run it again, on the same or another engine, ` +
        `call action=retry {taskId: "${task.id}", provider?, model?, effort?}; it reuses the task chat and its worktree instead of creating a duplicate.`
      : `This idempotencyKey belongs to task ${task.id} (${task.status}): nothing new was started.`,
  }
}

/** What `create` runs on when provider is omitted (Settings → Models → new project tasks). */
async function describeOmittedProvider(context: ProjectToolContext): Promise<string> {
  const configured = await resolvePurpose("tasks").catch(() => null)
  if (configured && isProjectTaskProvider(configured.provider)) {
    return `${configured.provider}/${configured.modelId ?? "default model"} (Settings → Models → new project tasks)`
  }
  const own = getOrchestratorSubChat(getProjectChat(context.chatId)?.id ?? context.chatId)
  return `${isProjectTaskProvider(own?.provider) ? own!.provider : "claude-code"}/${own?.model ?? "default model"} (this main chat's own engine)`
}

// ── create (one task or a whole plan) ──────────────────────────────────────

type CreatePrepared =
  | { kind: "existing"; key: string; task: ProjectTaskView }
  | { kind: "error"; key: string; title: string; error: string; extra?: Record<string, unknown> }
  | {
      kind: "ready"
      key: string
      spec: TaskSpec
      provider: ProjectTaskProvider
      model: string | null
      effort: string | null
      notes: string[]
      source: string
      /** The system agent the task runs as. */
      agent: GoraAgentView | null
    }

/** Check one task of a create call against the provider catalog and limits; nothing is created. */
async function prepareTaskSpec(
  rawSpec: TaskSpec,
  projectChatId: string,
  catalogs: Map<string, Promise<SubagentCatalog | null>>,
  db: ReturnType<typeof getDatabase>,
  hubEngine: ProjectToolContext["hubEngine"] = null,
): Promise<CreatePrepared> {
  const key = rawSpec.idempotencyKey ?? slug(rawSpec.title)
  const existing = getTaskByIdempotencyKey(projectChatId, key, db)
  if (existing) return { kind: "existing", key, task: existing }
  const fail = (error: string, extra?: Record<string, unknown>): CreatePrepared => ({ kind: "error", key, title: rawSpec.title, error, extra })
  if (rawSpec.branchName !== undefined) {
    const problem = await taskBranchProblem(getProjectChat(projectChatId, db)?.projectId ?? "", rawSpec.branchName.trim())
    if (problem) return fail(problem)
  }
  // A system agent: its engine, model, effort and read-only flag are the defaults; what the orchestrator passes wins.
  let agent: GoraAgentView | null = null
  if (rawSpec.agent?.trim()) {
    const resolved = resolveTaskAgent(rawSpec.agent, getProjectChat(projectChatId, db)?.projectId ?? null)
    if (!resolved.ok) return fail(resolved.error)
    agent = resolved.agent
  }
  const spec: TaskSpec = agent ? applyAgentDefaults(rawSpec, agent) : rawSpec
  const orchestratorSubChat = getOrchestratorSubChat(projectChatId, db)
  if (spec.provider && !isProjectTaskProvider(spec.provider)) {
    const catalog = await getSubagentCatalog().catch(() => null)
    const valid = catalog ? presentEngineCatalog(catalog).filter(view => view.available && !view.limited).map(view => view.id) : []
    return fail(`Unknown provider "${spec.provider}".${valid.length ? ` Valid providers: ${valid.join(", ")}.` : ""} Use action=providers.`)
  }
  // Settings → Модели → «Новые задачи в проектах» (or the default) when the orchestrator names no engine.
  const configured = spec.provider ? null : await resolvePurpose("tasks").catch(() => null)
  const configuredProvider = configured && isProjectTaskProvider(configured.provider) ? configured.provider : null
  // Work the Hub launches runs on the Hub's own engine unless Settings name one: never silently on the project's (Claude) engine.
  // A local or direct model connection (openai:<id>) runs as a coding agent through its Qwen Code wrapper (acp:local-<id>); an engine
  // that cannot run project tasks at all is said so in the notes below instead of the task silently landing on Claude.
  let inherited: { provider: string; model: string | null } | null = null
  const hubNotes: string[] = []
  if (!spec.provider && !configuredProvider && hubEngine) {
    if (isProjectTaskProvider(hubEngine.provider)) inherited = hubEngine
    else {
      const wrapper = hubEngine.provider.startsWith("openai:") ? `acp:local-${hubEngine.provider.slice("openai:".length)}` : null
      const all = wrapper ? await getSubagentCatalog().catch(() => null) : null
      const found = wrapper ? all?.providers.find(item => item.id === wrapper && isUsableEntry(item)) : null
      if (found) {
        inherited = { provider: found.id, model: null }
        hubNotes.push(`The Hub runs on ${hubEngine.provider}; the task runs on its coding-agent wrapper ${found.id}.`)
      } else {
        hubNotes.push(`The Hub runs on ${hubEngine.provider}, which cannot run project tasks, so the task did not inherit it. Pass provider=... (see action=providers) to choose the engine.`)
      }
    }
  }
  // Work the Hub hands out with no engine named runs on the project's main agent engine (it planned that project's work; the Hub's own
  // engine may be a small local model); the Hub's engine is the fallback when the main engine cannot take it (usage limit, not connected).
  const mainEngine = isProjectTaskProvider(orchestratorSubChat?.provider) ? { provider: orchestratorSubChat!.provider as string, model: orchestratorSubChat!.model ?? null } : null
  const preferMain = Boolean(inherited && mainEngine)
  if (preferMain) {
    hubNotes.length = 0
    hubNotes.push(`The Hub named no engine, so the task runs on the project's main agent engine (${mainEngine!.provider}${mainEngine!.model ? ` / ${mainEngine!.model}` : ""}), not on the Hub's own (${hubEngine!.provider}). Pass provider/model to choose another.`)
  }
  let provider: ProjectTaskProvider =
    (spec.provider as ProjectTaskProvider | undefined) ??
    configuredProvider ??
    (inherited && !preferMain ? inherited.provider as ProjectTaskProvider : null) ??
    (isProjectTaskProvider(orchestratorSubChat?.provider) ? orchestratorSubChat!.provider : "claude-code")
  let requestedModel = spec.model ?? (spec.provider ? null : configuredProvider ? configured!.modelId : inherited && !preferMain ? inherited.model : orchestratorSubChat?.model ?? null)
  // The Settings choice's own level and «Ультракод» (a Codex level is in the model id already).
  let configuredEffort = configuredProvider ? settingsTaskEffort(configuredProvider, configured!) : null
  let requestedEffort = spec.effort ?? configuredEffort
  // Strict check against the provider's current catalog: an unknown provider, model or effort is refused with the valid values.
  if (!catalogs.has(provider)) catalogs.set(provider, loadCatalogFor(provider))
  let catalog = await catalogs.get(provider)!
  // The owner's routing policy, a named kind of work or a default that cannot take the task now (usage limit, not connected)
  // send the choice through the one gate: a named engine is checked and never moved, an unnamed one is ranked inside the rules.
  let movedNote: string | null = null
  const routingPolicy = getEffectiveRoutingPolicy(getProjectChat(projectChatId, db)?.projectId ?? null)
  const defaultEntry = spec.provider ? undefined : catalog?.providers.find(item => item.id === provider)
  const defaultUnusable = !!defaultEntry && !isUsableEntry(defaultEntry)
  const gateNotes: string[] = []
  if (spec.provider ? gateWanted({ policy: routingPolicy }) : defaultUnusable || gateWanted({ policy: routingPolicy, taskKind: spec.taskKind, requires: spec.requires })) {
    const all = await getSubagentCatalog().catch(() => null)
    if (all) {
      const gate = gateTaskEngine({
        projectId: getProjectChat(projectChatId, db)?.projectId ?? null, taskKind: spec.taskKind, requires: spec.requires, catalog: all, policy: routingPolicy,
        explicit: spec.provider ? { provider: spec.provider, model: spec.model ?? null, effort: spec.effort ?? null } : undefined,
        ownerRequested: spec.ownerRequested,
        defaults: spec.provider ? [] : [
          ...(configuredProvider ? [{ provider: configuredProvider, model: configured!.modelId ?? null, effort: configuredEffort, source: "the owner's default for new project tasks" }] : []),
          ...(preferMain && mainEngine!.provider !== configuredProvider ? [{ provider: mainEngine!.provider, model: mainEngine!.model, source: "this main chat's own engine" }] : []),
          ...(inherited ? [{ provider: inherited.provider, model: inherited.model, source: "the Hub's own engine" }] : []),
          ...(!preferMain && isProjectTaskProvider(orchestratorSubChat?.provider) && orchestratorSubChat!.provider !== configuredProvider && orchestratorSubChat!.provider !== inherited?.provider ? [{ provider: orchestratorSubChat!.provider, model: orchestratorSubChat!.model ?? null, source: "this main chat's own engine" }] : []),
        ],
      })
      if (!gate.ok) return fail(gate.error)
      gateNotes.push(...gate.notes)
      if (!spec.provider) {
        movedNote = gate.moved
        provider = gate.provider as ProjectTaskProvider
        requestedModel = gate.model
        // An effort the main agent asked for is lowered to the owner's ceiling like any other AI choice.
        const asked = applyEffortCeiling(spec.effort, routingPolicy)
        if (asked.note) gateNotes.push(asked.note)
        requestedEffort = asked.effort ?? gate.effort
        if (gate.moved) configuredEffort = null
        catalog = all
        catalogs.set(provider, Promise.resolve(all))
      } else if (gate.effort !== requestedEffort) {
        requestedEffort = gate.effort
      }
    }
  }
  // A provider at its usage limit starts nothing (the run would die in seconds).
  const refusal = await limitedRefusal(provider, catalog)
  if (refusal) return fail(String(refusal.error), { limited: refusal.limited })
  // An engine the AI names that is marked slow/unreliable is refused unless the owner asked for it (the gate above only runs
  // under a routing policy; this holds without one).
  if ((spec.provider || spec.model) && !spec.ownerRequested) {
    const problem = explicitOnlyProblem(catalog, provider, requestedModel)
    if (problem) return fail(problem)
  }
  // No level named and none in Settings: the one the size of the work calls for (small edits do not need a high level).
  let derivedEffort: string | null = null
  if (!requestedEffort) {
    const wanted = defaultTaskEffort(spec.size, spec.taskKind)
    if (wanted) {
      const ceiled = applyEffortCeiling(wanted, routingPolicy)
      requestedEffort = derivedEffort = ceiled.effort
    }
  }
  let model: string | null = requestedModel
  let effort: string | null = requestedEffort
  const notes: string[] = [...(movedNote ? [movedNote] : []), ...gateNotes, ...hubNotes]
  const advisory = advisoryLimitNote(catalog?.providers.find(item => item.id === provider))
  if (advisory) notes.push(advisory)
  if (catalog) {
    let choice = resolveTaskEngine({ provider, model: requestedModel, effort: requestedEffort }, catalog)
    // A Settings level the model no longer has: its default instead of a refused create.
    if (!choice.ok && derivedEffort) {
      choice = resolveTaskEngine({ provider, model: requestedModel, effort: null }, catalog)
      if (choice.ok) choice.notes.push(`The size-based level "${derivedEffort}" is not offered for this model; it runs at its default.`)
    } else if (derivedEffort && choice.ok && choice.effort) {
      choice.notes.push(`Effort ${choice.effort} chosen from the task's size${spec.size ? ` (${spec.size})` : ` (kind ${spec.taskKind})`}; pass effort to override.`)
    }
    if (!choice.ok && !spec.effort && configuredEffort) {
      choice = resolveTaskEngine({ provider, model: requestedModel, effort: null }, catalog)
      if (choice.ok) choice.notes.push(`The Settings level "${configuredEffort}" is not offered for this model; it runs at its default.`)
    }
    if (!choice.ok) return fail(`${choice.error} Use action=providers.`)
    model = choice.model
    effort = choice.effort
    notes.push(...choice.notes)
  } else {
    // The catalog could not answer (discovery timed out): the old check, never a silent swap.
    const modelCheck = await projectTaskRunner.validateModel(provider, requestedModel)
    if (modelCheck.status === "unavailable" || modelCheck.status === "substituted") {
      return fail(`Model "${modelCheck.from}" is not available for ${provider}. Valid models: ${modelCheck.available.join(", ")}. Use action=providers.`)
    }
    notes.push(`The ${provider} model catalog could not be read; the choice was not fully checked.`)
    // Even unchecked, a level is never part of a Claude model id: it is the task's effort.
    const inId = provider === "claude-code" ? modelIdEffort(requestedModel) : null
    if (inId && requestedModel) {
      model = parseModelId(requestedModel).base
      effort = requestedEffort ?? inId
      notes.push(`"${requestedModel}" is read as model "${model}" with effort "${effort}".`)
    }
  }
  // Say where an omitted provider came from: Settings only when it answered, else this chat's own engine.
  const source = spec.provider
    ? ""
    : movedNote
      ? " (the default engine could not take it now: see notes)"
    : configuredProvider
      ? " (owner's default for new project tasks)"
      : " (this main chat's own engine: no available default for new project tasks in Settings → Models; pass provider to choose)"
  const lint = briefLint(spec)
  if (lint) notes.push(lint)
  if (agent) notes.push(`Runs as the system agent "${agent.name}" (${agent.slug}).`)
  return { kind: "ready", key, spec, provider, model, effort, notes, source: agent ? `${source} · agent ${agent.slug}` : source, agent }
}

/** The order the tasks of a plan are created in (prerequisites first), or the first problem found. */
function orderPlan(
  ready: Array<Extract<CreatePrepared, { kind: "ready" }>>,
  resolveExisting: (ref: string) => ProjectTaskView | null,
): { ok: true; order: number[]; deps: Map<number, { batch: number[]; existing: string[] }> } | { ok: false; problems: Array<{ key: string; error: string }> } {
  const indexByKey = new Map(ready.map((item, index) => [item.key, index]))
  const problems: Array<{ key: string; error: string }> = []
  const deps = new Map<number, { batch: number[]; existing: string[] }>()
  ready.forEach((item, index) => {
    const entry = { batch: [] as number[], existing: [] as string[] }
    for (const ref of new Set(item.spec.dependsOn ?? [])) {
      const inBatch = indexByKey.get(ref)
      if (inBatch === index) { problems.push({ key: item.key, error: `dependsOn "${ref}": a task cannot wait for itself.` }); continue }
      if (inBatch !== undefined) { entry.batch.push(inBatch); continue }
      const found = resolveExisting(ref)
      if (found) entry.existing.push(found.id)
      else problems.push({ key: item.key, error: `dependsOn "${ref}": no task in this call or in the project has that idempotencyKey or id.` })
    }
    deps.set(index, entry)
  })
  if (problems.length) return { ok: false, problems }
  // Kahn's algorithm, keeping the plan's own order among tasks that are ready at once.
  const remaining = new Set(ready.map((_, index) => index))
  const order: number[] = []
  while (remaining.size) {
    const next = [...remaining].find(index => deps.get(index)!.batch.every(dep => !remaining.has(dep)))
    if (next === undefined) {
      const cycle = [...remaining].map(index => ready[index]!.key).join(", ")
      return { ok: false, problems: [{ key: cycle, error: `dependsOn forms a cycle between: ${cycle}.` }] }
    }
    remaining.delete(next)
    order.push(next)
  }
  return { ok: true, order, deps }
}

function describeQueue(queue: TaskQueueInfo | null, started: boolean): Record<string, unknown> {
  if (started || !queue) return { state: "running" }
  return {
    state: queue.held ? "held" : queue.blockedBy.length ? "waiting_for_tasks" : "queued_for_slot",
    ...(queue.position !== null ? { position: queue.position } : {}),
    why: queue.reason,
    ...(queue.blockedBy.length ? { waitingFor: queue.blockedBy } : {}),
    runningInProject: `${queue.projectRunning} of ${queue.projectLimit}`,
    ...(queue.engine ? { engineSlots: `${queue.engine.provider}: ${queue.engine.running} of ${queue.engine.cap} busy${queue.engine.note ? ` (${queue.engine.note})` : ""}` } : {}),
  }
}

async function createTasks(
  specs: TaskSpec[],
  batch: boolean,
  projectChat: { id: string; projectId: string },
  context: ProjectToolContext,
  db: ReturnType<typeof getDatabase>,
): Promise<Record<string, unknown>> {
  const catalogs = new Map<string, Promise<SubagentCatalog | null>>()
  // Check every task first: a plan with one bad task creates nothing, and resending the fixed plan is safe.
  const prepared = await Promise.all(specs.map(spec => prepareTaskSpec(spec, projectChat.id, catalogs, db, context.hubEngine ?? null)))
  const keys = prepared.map(item => item.key)
  const duplicate = keys.find((key, index) => keys.indexOf(key) !== index)
  if (duplicate) return { ok: false, error: `Two tasks of this call have the idempotencyKey "${duplicate}". Give each task its own key.` }
  const branchNames = specs.map(item => item.branchName?.trim()).filter((name): name is string => !!name)
  const sameBranch = branchNames.find((name, index) => branchNames.indexOf(name) !== index)
  if (sameBranch) return { ok: false, error: `Two tasks of this call have the branchName "${sameBranch}". Give each task its own branch name.` }
  const errors = prepared.filter((item): item is Extract<CreatePrepared, { kind: "error" }> => item.kind === "error")
  if (errors.length) {
    if (!batch) return { ok: false, error: errors[0]!.error, ...(errors[0]!.extra ?? {}) }
    return {
      ok: false,
      error: `Nothing was created: ${errors.length} of ${prepared.length} tasks are invalid. Fix them and send the whole plan again (the keys keep that safe).`,
      problems: errors.map(item => ({ key: item.key, title: item.title, error: item.error, ...(item.extra ?? {}) })),
    }
  }
  // A key that already has a task is reported as it is (the single-task answer keeps its shape).
  if (!batch && prepared[0]!.kind === "existing") return existingTaskAnswer((prepared[0] as Extract<CreatePrepared, { kind: "existing" }>).task)
  const ready = prepared.filter((item): item is Extract<CreatePrepared, { kind: "ready" }> => item.kind === "ready")
  const resolveExisting = (ref: string): ProjectTaskView | null => {
    const known = prepared.find((item): item is Extract<CreatePrepared, { kind: "existing" }> => item.kind === "existing" && item.key === ref)
    if (known) return known.task
    const byKey = getTaskByIdempotencyKey(projectChat.id, ref, db)
    if (byKey) return byKey
    const byId = getTask(ref, db)
    return byId && byId.orchestratorChatId === projectChat.id ? byId : null
  }
  const plan = orderPlan(ready, resolveExisting)
  if (!plan.ok) return { ok: false, error: `Nothing was created: ${plan.problems.map(problem => problem.error).join(" ")}`, problems: plan.problems }

  const createdIds = new Map<number, string>()
  const entries = new Map<string, Record<string, unknown>>()
  const toEnqueue: string[] = []
  const failures: Array<{ key: string; error: string }> = []
  for (const index of plan.order) {
    const item = ready[index]!
    const wanted = plan.deps.get(index)!
    const missing = wanted.batch.filter(dep => !createdIds.has(dep))
    if (missing.length) {
      const error = `Not created: its prerequisite "${ready[missing[0]!]!.key}" could not be created.`
      failures.push({ key: item.key, error })
      entries.set(item.key, { key: item.key, status: "error", error })
      continue
    }
    try {
      const { spec } = item
      const result = await createProjectTask({
        orchestratorChatId: projectChat.id,
        title: spec.title,
        brief: taskBriefSchema.parse({
          objective: spec.objective,
          context: spec.context,
          inputFiles: spec.inputFiles ?? [],
          constraints: spec.constraints ?? [],
          successCriteria: spec.successCriteria ?? [],
          expectedOutput: spec.expectedOutput,
        }),
        scopePaths: spec.scopePaths ?? [],
        provider: item.provider,
        model: item.model,
        effort: item.effort,
        agentId: item.agent?.id ?? null,
        mode: spec.mode ?? "agent",
        useWorktree: spec.useWorktree ?? true,
        ...(spec.baseBranch ? { baseBranch: spec.baseBranch } : {}),
        ...(spec.branchName?.trim() ? { branchName: spec.branchName.trim() } : {}),
        idempotencyKey: item.key,
        createdBySubChatId: context.subChatId ?? context.hubSubChatId ?? null,
        dependsOn: [...wanted.existing, ...wanted.batch.map(dep => createdIds.get(dep)!)],
      })
      createdIds.set(index, result.task.id)
      if (spec.wakeOnDone) requestWakeOnDone(result.task.id)
      if (!result.created) {
        entries.set(item.key, { key: item.key, ...existingTaskAnswer(result.task) })
        continue
      }
      toEnqueue.push(result.task.id)
      entries.set(item.key, {
        key: item.key,
        status: "created",
        task: taskLine(result.task),
        engine: `${item.provider}/${item.model ?? "default model"}${item.effort ? ` · effort ${item.effort}` : ""}${item.source}`,
        scopeOverlaps: (result.scopeWarnings ?? []).map(overlap => ({
          ...overlap,
          resolution: (result.implicitDependsOn ?? []).some(implicit => implicit.taskId === overlap.taskId)
            ? "this task starts after it is done (shared files)"
            : "not ordered (a read-only task, a task waiting for the owner's answer, or already ordered by dependsOn)",
        })),
        scopeWarnings: result.scopeWarnings,
        ...(item.notes.length ? { notes: item.notes } : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failures.push({ key: item.key, error: message })
      entries.set(item.key, { key: item.key, status: "error", error: message })
    }
  }
  // All tasks exist before the first one is scheduled, so a dependent never starts before its prerequisites are known.
  for (const id of toEnqueue) projectTaskRunner.enqueue(id)
  await projectTaskRunner.whenIdle()
  let started = 0
  let queued = 0
  for (const entry of entries.values()) {
    const id = (entry.task as { id?: string } | undefined)?.id
    if (!id || entry.status !== "created") continue
    const fresh = getTask(id, db)
    const isQueued = fresh?.status === "queued"
    const queue = isQueued ? await projectTaskRunner.queueInfo(id) : null
    if (isQueued) queued += 1
    else started += 1
    entry.queue = describeQueue(queue, !isQueued)
    if (fresh) entry.task = taskLine(fresh)
  }
  const ordered = ready.map(item => entries.get(item.key)!)
  const existingEntries = prepared
    .filter((item): item is Extract<CreatePrepared, { kind: "existing" }> => item.kind === "existing")
    .map(item => ({ key: item.key, ...existingTaskAnswer(item.task) }))
  if (!batch) {
    const only = ordered[0]
    if (only?.status === "error") return { ok: false, error: `Nothing was started: ${String(only.error)}` }
    return {
      ...(only ?? {}),
      ok: true,
      note: queued
        ? `The task is queued, not running yet (${String((only?.queue as any)?.why ?? "waiting")}). It starts by itself; you will receive a [Task update] message when it finishes, fails, stalls or needs input.`
        : "The task runs in the background. You will receive a [Task update] message when it finishes, fails, stalls or needs input.",
    }
  }
  const total = ordered.length + existingEntries.length
  // Shared files order writing tasks one after another: say so when that turned the plan into (mostly) a chain.
  const chained = ordered.filter(entry => ((entry.scopeOverlaps as Array<{ resolution?: string }> | undefined) ?? []).some(overlap => overlap.resolution?.startsWith("this task starts after"))).length
  const chainWarning = ordered.length >= 3 && chained * 2 >= ordered.length
    ? `${chained} of ${ordered.length} new tasks wait for another task only because their scopePaths overlap, so the plan runs largely one after another. ` +
      "If they are really independent, narrow the scopePaths (a directory like src/ overlaps everything under it) or move the shared files into one task; recreating them is not needed for the tasks that already run."
    : null
  return {
    ok: failures.length === 0,
    status: "created",
    summary: `${total} tasks: ${started} started now, ${queued} queued${existingEntries.length ? `, ${existingEntries.length} already existed` : ""}${failures.length ? `, ${failures.length} could not be created` : ""}.`,
    tasks: [...ordered, ...existingEntries],
    ...(failures.length ? { failures } : {}),
    ...(chainWarning ? { parallelismWarning: chainWarning } : {}),
    note: "Queued tasks start by themselves as slots free and as the tasks they wait for finish; do not wait to launch the next wave, and do not create them again. " +
      "You will receive a [Task update] message when each task finishes, fails, stalls or needs input. A task whose prerequisite is cancelled is marked failed without starting; one whose prerequisite failed keeps waiting and starts when that one is retried and done. " +
      "A prerequisite that ends partial still unblocks its dependents (they start on the partial work); one that needs input holds everything behind it until you answer it.",
  }
}

/**
 * The engine a retry or reassign names, checked like a create: limits, catalog, effort. `engine` is undefined when
 * nothing was named (the task keeps its own).
 */
async function prepareEngineChange(
  task: ProjectTaskView,
  input: ProjectTasksInput,
  db: ReturnType<typeof getDatabase>,
): Promise<{ ok: true; engine: { provider: ProjectTaskProvider; model: string | null; effort: string | null } | undefined; notes: string[] } | { ok: false; failure: Record<string, unknown> }> {
  const current = getSubChatEngine(task, db)
  // The owner's routing policy (one gate for create, retry, reassign and send): a named engine is checked and refused when
  // forbidden; an unnamed one keeps the task's engine while the policy allows it, else the next best inside the rules takes the work.
  const notes: string[] = []
  let named = { provider: input.provider as ProjectTaskProvider | undefined, model: input.model, effort: input.effort }
  const policy = getEffectiveRoutingPolicy(task.projectId)
  if (gateWanted({ policy })) {
    const all = await getSubagentCatalog().catch(() => null)
    if (all) {
      const sameModelProvider = (input.provider ?? current.provider) === current.provider
      const gate = gateTaskEngine({
        projectId: task.projectId, catalog: all, policy,
        ownerRequested: input.ownerRequested,
        explicit: input.provider !== undefined || input.model !== undefined || input.effort !== undefined
          ? { provider: input.provider ?? current.provider, model: input.model ?? (sameModelProvider ? current.model : null), effort: input.effort ?? null }
          : undefined,
        current: { provider: current.provider, model: current.model, effort: task.effort ?? null },
      })
      if (!gate.ok) return { ok: false as const, failure: { ok: false, error: gate.error } }
      notes.push(...gate.notes)
      if (gate.moved) {
        notes.push(gate.moved)
        named = { provider: gate.provider as ProjectTaskProvider, model: gate.model ?? undefined, effort: gate.effort ?? undefined }
      } else if (input.effort !== undefined && gate.effort !== input.effort) {
        named = { ...named, effort: gate.effort ?? undefined }
      }
    }
  }
  const provider = named.provider ?? current.provider
  const sameProvider = provider === current.provider
  const catalog = await loadCatalogFor(provider)
  if ((input.provider !== undefined || input.model !== undefined) && !input.ownerRequested) {
    const problem = explicitOnlyProblem(catalog, provider, named.model ?? (sameProvider ? current.model : null))
    if (problem) return { ok: false as const, failure: { ok: false, error: problem } }
  }
  const refusal = await limitedRefusal(provider, catalog)
  if (refusal) return { ok: false as const, failure: refusal }
  // Nothing named: the task's own engine, as it is. Anything named is checked like a create.
  const changed = named.provider !== undefined || named.model !== undefined || named.effort !== undefined
  let engine: { provider: ProjectTaskProvider; model: string | null; effort: string | null } | undefined
  const advisory = advisoryLimitNote(catalog?.providers.find(item => item.id === provider))
  if (advisory) notes.push(advisory)
  if (changed) {
    const model = named.model ?? (sameProvider ? current.model : null)
    const effort = named.effort ?? (sameProvider && model === current.model ? task.effort ?? null : null)
    engine = { provider, model, effort }
    if (catalog) {
      const choice = resolveTaskEngine({ provider, model, effort }, catalog)
      if (!choice.ok) return { ok: false as const, failure: { ok: false, error: `${choice.error} Use action=providers.` } }
      engine = { provider, model: choice.model, effort: choice.effort }
      notes.push(...choice.notes)
    } else {
      notes.push(`The ${provider} model catalog could not be read; the choice was not fully checked.`)
    }
  }
  return { ok: true, engine, notes }
}

export async function runProjectTasksTool(
  rawInput: unknown,
  context: ProjectToolContext,
): Promise<Record<string, unknown>> {
  const input: ProjectTasksInput = projectTasksInputSchema.parse(rawInput)
  const db = getDatabase()
  const projectChat = getProjectChat(context.chatId, db)
  if (!projectChat) {
    return { ok: false, error: "project_tasks is only available in a project chat." }
  }

  switch (input.action) {
    case "providers": {
      const catalog = await getSubagentCatalog()
      const omitted = await describeOmittedProvider(context)
      const views = presentEngineCatalog(catalog)
      const slots = await projectTaskRunner.slotsFor(projectChat.projectId, views.map(view => view.id))
      const slotsOf = new Map(slots.engines.map(engine => [engine.provider, engine]))
      return {
        ok: true,
        providers: views.map(view => {
          const engine = slotsOf.get(view.id)
          return engine ? { ...view, slots: { running: engine.running, max: engine.cap, free: engine.free, ...(engine.note ? { note: engine.note } : {}) }, ...(engine.usage ? { usage: engine.usage } : {}) } : view
        }),
        projectSlots: slots.project,
        defaults: { whenProviderOmitted: omitted },
        howToChoose:
          "Pass provider, model and effort exactly as listed. Pick per task: the strongest model for architecture and hard bugs, " +
          "a fast or local model for mechanical or bulk work, another provider for an independent review. Unknown ids are refused. " +
          "`slots` is how many more tasks an engine takes right now and `projectSlots` how many the project runs at once: a task beyond them is queued and starts by itself, so size a wave to the free slots and put the rest on engines with free ones. " +
          "`usage` (subscription engines) has the usage windows with their reset times (ISO, UTC) and, when stopped, `limitedUntil`: plan waves around when room opens. " +
          "A provider with `limited` has hit its usage limit: create and retry on it are refused until the time it names, unless it also has `limitedAdvisory` (only a usage reading, no run failed: tasks still start).",
      }
    }
    case "create": {
      if (input.tasks?.length && (input.title || input.objective)) {
        return { ok: false, error: "Pass either tasks[] (a whole plan) or title and objective (one task), not both." }
      }
      const batch = Boolean(input.tasks?.length)
      if (!batch && (!input.title || !input.objective)) {
        return { ok: false, error: "create needs title and objective, or tasks[]." }
      }
      const specs: TaskSpec[] = batch
        ? input.tasks!
        : [{
            title: input.title!, objective: input.objective!, context: input.context, inputFiles: input.inputFiles,
            constraints: input.constraints, successCriteria: input.successCriteria, expectedOutput: input.expectedOutput,
            scopePaths: input.scopePaths, provider: input.provider, agent: input.agent, model: input.model, effort: input.effort,
            mode: input.mode, useWorktree: input.useWorktree, baseBranch: input.baseBranch, branchName: input.branchName, idempotencyKey: input.idempotencyKey, dependsOn: input.dependsOn,
            wakeOnDone: input.wakeOnDone, taskKind: input.taskKind, requires: input.requires,
            size: input.size, ownerRequested: input.ownerRequested,
          }]
      return createTasks(batch ? applyBatchDefaults(specs, input) : specs, batch, projectChat, context, db)
    }
    case "list": {
      const all = getTaskExecutionViews(listTasks(projectChat.id, { limit: -1 }))
      const wanted = all.filter(task => !input.status?.length || input.status.includes(task.status))
      // Unfinished tasks first, so a long history never pushes them off the first page (newest first inside each group).
      const open = new Set(["queued", "running", "needs_input", "stalled"])
      const tasks = [...wanted.filter(task => open.has(task.status)), ...wanted.filter(task => !open.has(task.status))]
      const limit = input.limit ?? LIST_DEFAULT_LIMIT
      const offset = input.offset ?? 0
      const page = tasks.slice(offset, offset + limit)
      const rows = await Promise.all(page.map(async task => {
        const queue = task.status === "queued" ? describeQueue(await projectTaskRunner.queueInfo(task.id), false) : null
        if (input.detail) return { ...taskLine(task), ...(queue ? { queue } : {}) }
        return listRow(taskSummary(task), queue)
      }))
      const slots = await projectTaskRunner.slotsFor(projectChat.projectId, [...new Set(all.filter(task => ["queued", "running", "stalled"].includes(task.status)).map(task => task.provider))])
      const counts: Record<string, number> = {}
      for (const task of all) counts[task.status] = (counts[task.status] ?? 0) + 1
      return {
        ok: true,
        running: all.filter(task => task.status === "running").length,
        queued: all.filter(task => task.status === "queued").length,
        counts,
        total: tasks.length,
        shown: rows.length,
        ...(offset + rows.length < tasks.length ? { nextOffset: offset + rows.length, more: tasks.length - offset - rows.length } : {}),
        projectSlots: slots.project,
        // Why an engine takes fewer tasks than the project limit (a usage window, a local server), and the subplaces it has apart from them: the tasks and the Task children are counted separately.
        engineCaps: slots.engines.map(engine => ({
          provider: engine.provider, tasksRunning: engine.running, taskCap: engine.cap, childrenRunning: engine.children ?? 0, childCap: engine.childCap ?? null,
          ...(engine.note ? { reason: engine.note } : {}),
        })),
        tasks: rows,
        note: "Compact rows. action=get {taskId} reads one task in full; status filters, limit/offset page, detail=true widens the rows.",
      }
    }
    case "get": {
      if (!input.taskId) return { ok: false, error: "get needs taskId." }
      const task = getTask(input.taskId)
      if (!task || task.orchestratorChatId !== projectChat.id) return { ok: false, error: "Task not found." }
      const queue = task.status === "queued" ? describeQueue(await projectTaskRunner.queueInfo(task.id), false) : undefined
      return {
        ok: true,
        task: { ...taskSummary(task), brief: task.brief },
        ...(queue ? { queue } : {}),
        ...readTaskTail(task.taskSubChatId),
        pendingQuestions: questionBroker.pending({ taskId: task.id }).map((question) => describeQuestion(question)),
        actions: describeTaskActions(taskActionState(getTaskExecutionView(task))),
      }
    }
    case "send": {
      // `text` is accepted as `message`: agents use the name they know from action=answer.
      const message = input.message ?? input.text
      if (!input.taskId || !message) return { ok: false, error: `send needs taskId and message (the follow-up text; text is accepted too). Got: ${[input.taskId ? "taskId" : null, input.message ? "message" : null, input.text ? "text" : null].filter(Boolean).join(", ") || "neither"}.` }
      const task = getTask(input.taskId)
      if (!task || task.orchestratorChatId !== projectChat.id) return { ok: false, error: "Task not found." }
      // A task parked on a question is answered with action=answer: a queued message would wait for a turn that never ends.
      const waiting = input.delivery === undefined ? questionBroker.pending({ taskId: task.id }) : []
      if (waiting.length) {
        return { ok: false, error: `The task is waiting on question ${waiting[0]!.id}. Answer it with action=answer {questionId: "${waiting[0]!.id}", text, rationale}, or pass delivery=interrupt to stop its turn and send this message instead.` }
      }
      const notes: string[] = []
      // A follow-up can move the task to another engine, also when it is done or running: the engine goes through the same
      // policy gate as create, retry and reassign, and the next turn (a running one is interrupted only with delivery=interrupt) runs there.
      if (input.provider !== undefined || input.model !== undefined || input.effort !== undefined) {
        const prepared = await prepareEngineChange(task, input, db)
        if (!prepared.ok) return prepared.failure
        notes.push(...prepared.notes)
        if (prepared.engine) await projectTaskRunner.switchTaskEngine(task.id, prepared.engine)
      }
      try {
        const updated = await projectTaskRunner.sendToTask(task.id, message, input.delivery ?? "after_turn", { kind: "agent", from: "main chat", status: "info" })
        const { delivery, ...stored } = updated
        return { ok: true, task: taskLine(getTaskExecutionView(stored)), ...(delivery ? { delivery } : {}), ...(notes.length ? { notes } : {}) }
      } catch (error) {
        if (error instanceof TaskCancelledError) {
          return { ok: false, error: error.message, task: taskLine(task), ...(error.cancelledBy ? { cancelledBy: error.cancelledBy } : {}) }
        }
        throw error
      }
    }
    case "update": {
      if (!input.taskId) return { ok: false, error: "update needs taskId." }
      const task = getTask(input.taskId)
      if (!task || task.orchestratorChatId !== projectChat.id) return { ok: false, error: "Task not found." }
      // Keys and ids both name a prerequisite.
      const toIds = (refs: string[] | undefined): { ids: string[] } | { error: string } => {
        const ids: string[] = []
        for (const ref of refs ?? []) {
          const found = getTaskByIdempotencyKey(projectChat.id, ref, db) ?? (() => { const byId = getTask(ref, db); return byId && byId.orchestratorChatId === projectChat.id ? byId : null })()
          if (!found) return { error: `dependsOn "${ref}": no task with that id or idempotencyKey in this project.` }
          ids.push(found.id)
        }
        return { ids }
      }
      const resolved = { dependsOn: toIds(input.dependsOn), addDependsOn: toIds(input.addDependsOn), removeDependsOn: toIds(input.removeDependsOn) }
      for (const part of Object.values(resolved)) if ("error" in part) return { ok: false, error: part.error }
      const idsOf = (part: typeof resolved.dependsOn) => ("ids" in part ? part.ids : [])
      const result = await projectTaskRunner.updateWaitingTask(task.id, {
        ...(input.dependsOn ? { dependsOn: idsOf(resolved.dependsOn) } : {}),
        ...(input.addDependsOn?.length ? { addDependsOn: idsOf(resolved.addDependsOn) } : {}),
        ...(input.removeDependsOn?.length ? { removeDependsOn: idsOf(resolved.removeDependsOn) } : {}),
        ...(input.notes ? { notes: input.notes } : {}),
      }, { kind: "agent", from: "main chat", status: "info" })
      if (!result.ok) return { ok: false, error: result.error, task: taskLine(task) }
      const queue = result.task.status === "queued" ? describeQueue(await projectTaskRunner.queueInfo(task.id), false) : undefined
      return { ok: true, status: "updated", changes: result.changes, task: taskLine(getTask(task.id) ?? result.task), ...(queue ? { queue } : {}) }
    }
    case "cancel": {
      if (!input.taskId) return { ok: false, error: "cancel needs taskId." }
      const task = getTask(input.taskId)
      if (!task || task.orchestratorChatId !== projectChat.id) return { ok: false, error: "Task not found." }
      const cancelled = await projectTaskRunner.cancelTask(task.id, "main_agent")
      markTaskCancelledByAgent(task.id)
      return { ok: true, task: taskLine(cancelled) }
    }
    case "retry": {
      if (!input.taskId) return { ok: false, error: "retry needs taskId." }
      const task = getTask(input.taskId)
      if (!task || task.orchestratorChatId !== projectChat.id) return { ok: false, error: "Task not found." }
      if (input.provider && !isProjectTaskProvider(input.provider)) {
        return { ok: false, error: `Unknown provider "${input.provider}". Use action=providers.` }
      }
      // A cancelled task the owner stopped or hid is theirs to restart: ask first, then pass ownerApproved.
      if (task.status === "cancelled" && !input.ownerApproved && !isTaskCancelledByAgent(task.id)) {
        return {
          ok: false,
          error: "The owner cancelled (or hid) this task, so it was not restarted. Ask the owner whether to run it again; if they say yes, call retry again with ownerApproved: true.",
        }
      }
      // A queued task with dependsOn is re-pointed (a task held by a cancelled prerequisite): ids or idempotencyKeys.
      if (task.status === "queued" && input.dependsOn?.length) {
        const ids: string[] = []
        for (const ref of input.dependsOn) {
          const target = getTaskByIdempotencyKey(projectChat.id, ref) ?? getTask(ref)
          if (!target || target.orchestratorChatId !== projectChat.id) return { ok: false, error: `dependsOn: no task "${ref}" in this project.` }
          ids.push(target.id)
        }
        const repointed = projectTaskRunner.repointDependencies(task.id, ids)
        return { ok: true, status: "repointed", task: taskSummary(repointed), note: "Its prerequisites are replaced; it starts by itself when they are done." }
      }
      const prepared = await prepareEngineChange(task, input, db)
      if (!prepared.ok) return prepared.failure
      const { engine, notes } = prepared
      const retried = await projectTaskRunner.retryTask(task.id, engine, { reopenCancelled: true, reopenDone: true })
      if (retried.modelSubstitution) notes.push(retried.modelSubstitution.notice)
      return {
        ok: true,
        status: "retrying",
        task: taskLine(retried),
        engine: formatTaskEngine(retried),
        ...(notes.length ? { notes } : {}),
        note: "The same task runs again in its own chat and worktree. You will receive a [Task update] message when it finishes, fails, stalls or needs input.",
      }
    }
    case "questions":
      return runQuestionsAction(input, projectChat.id)
    case "answer":
      return runAnswerAction(input, projectChat.id)
    case "ask_owner":
      return runAskOwnerAction(input, projectChat.id)
    case "monitor":
      return runMonitorAction(input, projectChat.id, async (taskId) => {
        const info = await projectTaskRunner.queueInfo(taskId)
        return info ? { reason: info.reason, blockedBy: info.blockedBy } : null
      })
    case "reassign": {
      if (!input.taskId) return { ok: false, error: "reassign needs taskId." }
      const task = getTask(input.taskId)
      if (!task || task.orchestratorChatId !== projectChat.id) return { ok: false, error: "Task not found." }
      if (input.provider && !isProjectTaskProvider(input.provider)) return { ok: false, error: `Unknown provider "${input.provider}". Use action=providers.` }
      const prepared = await prepareEngineChange(task, input, db)
      if (!prepared.ok) return prepared.failure
      // No provider, model or effort named: the task continues on its own engine, in its own worktree (an interrupted or
      // stopped task is picked up where it stands).
      const engine = prepared.engine ?? { provider: task.provider, model: task.model, effort: task.effort ?? null }
      const moved = await projectTaskRunner.reassignTask(task.id, engine, input.handover)
      if (moved.modelSubstitution) prepared.notes.push(moved.modelSubstitution.notice)
      return {
        ok: true,
        status: "reassigned",
        task: taskLine(moved),
        engine: formatTaskEngine(moved),
        ...(prepared.notes.length ? { notes: prepared.notes } : {}),
        note: "The running turn was stopped (the task is not cancelled) and the same task continues in its own chat and worktree" + (prepared.engine ? " on the new engine" : " on its own engine") + ". You will receive a [Task update] message when it finishes, fails, stalls or needs input.",
      }
    }
    case "integrate": {
      const project = db.select().from(projects).where(eq(projects.id, projectChat.projectId)).get()
      if (!project) return { ok: false, error: "Project not found." }
      const allDone = input.taskIds?.length ? [] : getTaskExecutionViews(listTasks(projectChat.id, { limit: -1 })).filter(t => t.status === "done")
      // Applying merges every done task unless a limit is given; only the preview display is capped by default.
      const cap = input.limit ?? (input.dryRun === false ? allDone.length : 30)
      const omittedCount = Math.max(0, allDone.length - cap)
      const truncation = omittedCount > 0 ? { totalDone: allDone.length, omittedCount, warning: `Only the newest ${cap} of ${allDone.length} done tasks are included; pass taskIds or a larger limit for the rest.` } : {}
      const ids = input.taskIds?.length
        ? input.taskIds
        : allDone.slice(0, cap).map(t => t.id).reverse()
      const items = ids
        .map((id) => getTask(id))
        .filter((t): t is ProjectTaskView => Boolean(t && t.orchestratorChatId === projectChat.id))
        .map((storedTask) => {
          const task = getTaskExecutionView(storedTask)
          const chat = db.select().from(chats).where(eq(chats.id, task.taskChatId)).get()
          return {
            task,
            branch: chat?.branch ?? null,
            baseBranch: chat?.baseBranch ?? null,
            baseCommit: loadTaskBaseCommit(task.id),
            worktreePath: chat?.worktreePath ?? null,
          }
        })
      if (input.dryRun === false) {
        return { ok: true, ...truncation, ...compactIntegration(await applyIntegration(project.path, items) as Record<string, any>, input.detail === true) }
      }
      return { ok: true, dryRun: true, ...truncation, ...compactIntegration(await previewIntegration(project.path, items) as Record<string, any>, input.detail === true) }
    }
  }
}

export async function runTaskReportTool(
  rawInput: unknown,
  context: ProjectToolContext,
): Promise<Record<string, unknown>> {
  const task = getTaskByChat(context.chatId)
  if (!task) return { ok: false, error: "This chat is not a project task." }
  const run = context.runId === undefined
    ? getRunRegistry().activeForSubChat(context.subChatId ?? task.taskSubChatId ?? "") : null
  const runId = context.runId !== undefined ? context.runId
    : run?.chatId === context.chatId ? run.id : undefined
  const currentRunId = getTaskExecutionView(task).execution.currentRunId
  let reportRunId = runId
  if ((context.runId !== undefined && (!runId || currentRunId !== runId)) ||
      (runId && currentRunId && currentRunId !== runId)) {
    // A redirect cancels the turn that was running and continues in a new one. The cancelled turn's agent can
    // still finish a task_report call it had begun; its work is what the new turn continues from, and the
    // task's latest execution is running right now: the report is kept as that execution's (its own report,
    // when it brings one, replaces it). A run that was not cancelled, or no run at all, never reports for another.
    const capturedRun = runId ? getRunRegistry().get?.(runId) : undefined
    const activeNow = getRunRegistry().activeForSubChat(context.subChatId ?? task.taskSubChatId ?? "")
    if (runId && capturedRun?.status === "cancelled" && capturedRun.chatId === context.chatId &&
        currentRunId && activeNow?.id === currentRunId && activeNow.chatId === context.chatId) {
      reportRunId = currentRunId
    } else {
      return { ok: false, error: "This execution no longer owns the task report. The report was not applied." }
    }
  }
  const normalized = normalizeTaskReportInput(rawInput)
  // An executor that claimed a design screen cannot report «completed» while the screen has blocking violations.
  if (normalized.status === "completed") {
    const blocked = await designClosingBlock(context.chatId)
    if (blocked) return blocked
  }
  // A completed report whose own nextSteps name a defect in the task's scope gets ONE nudge back to fix or justify.
  if (normalized.status === "completed") {
    const nudge = ownDefectNudge(task.id, normalized.nextSteps)
    if (nudge) return nudge
  }
  const report = taskReportSchema.parse({
    ...normalized, generated: false,
    runId: reportRunId ?? undefined,
  })
  const updated = updateTask(task.id, { report })
  // A waiting report parks the task durably: Gora wakes it by itself (survives a restart), nothing behind it starts.
  if (report.status === "waiting") {
    // A task queued for a release lock is woken by that lock even when its report did not say so.
    const queuedFor = report.wake?.releaseLock ? null : queuedLockTarget(task.projectId, task.id)
    setTaskWaiting(task.id, waitingFromReport(queuedFor ? { ...report, wake: { ...report.wake, releaseLock: queuedFor } } : report, Date.now()))
  }
  else clearTaskWaiting(task.id)
  // A blocked report is a question for the project's main agent (or the owner, when the hard rules say it is theirs):
  // the broker keeps it, routes it with a deadline, and the answer reaches the task as its next message.
  // A «paused for a server update» or «WIP committed» notice is information, not a question: it opens none.
  if (report.status === "blocked" && !isNoticeReport(report.summary)) {
    try {
      questionBroker.open({
        taskId: task.id, subChatId: context.subChatId ?? task.taskSubChatId, runId: reportRunId ?? null, source: "report",
        questions: [{ question: report.summary, header: "Blocked", options: report.nextSteps.slice(0, 4).map((label) => ({ label })) }],
      })
    } catch (error) {
      console.warn("[project-orchestrator] blocked report not routed as a question:", error instanceof Error ? error.message : error)
    }
  }
  projectTaskRunner.onReportSubmitted(updated.id)
  return { ok: true, recorded: true, status: report.status }
}

/** The longest a task may declare it waits in one call; it extends by calling again. */
const TASK_WAIT_MAX_MINUTES = 240
const TASK_WAIT_DEFAULT_MINUTES = 30

export const taskWaitToolShape = {
  reason: z.string().min(1).max(300).describe("What you are waiting for: a lock another task holds, a deploy or CI run you watch, a long command."),
  minutes: z.number().int().min(1).max(TASK_WAIT_MAX_MINUTES).optional().describe(`How long you expect to wait, at most ${TASK_WAIT_MAX_MINUTES} (default ${TASK_WAIT_DEFAULT_MINUTES}). Call again to extend.`),
}

/**
 * The task says it is waiting on something silent: until then the stall check leaves it alone, and the main chat
 * sees the reason instead of «no activity». It ends with the turn.
 */
export function runTaskWaitTool(rawInput: unknown, context: ProjectToolContext): Record<string, unknown> {
  const task = getTaskByChat(context.chatId)
  if (!task) return { ok: false, error: "This chat is not a project task." }
  const input = z.object(taskWaitToolShape).parse(rawInput)
  const until = Date.now() + (input.minutes ?? TASK_WAIT_DEFAULT_MINUTES) * 60_000
  setTaskWaiting(task.id, { reason: input.reason.trim(), until })
  return { ok: true, waitingUntil: new Date(until).toISOString(), note: "Marked as waiting: it is not flagged as stalled until then. Keep working, or end your turn with task_report when you are done." }
}

const RELEASE_LOCK_DESCRIPTION =
  "Release lock: take a named lock for a deploy target (e.g. \"crm-prod\") BEFORE you deploy or publish to it, so two tasks never release the same target at once. action=acquire {target, ttlMinutes?, note?}: you get it, or the answer says who holds it and you are queued (then call task_report status waiting with wake {releaseLock: target} and end your turn: Gora wakes you when it is your turn, then acquire again). After acquiring, bring your work onto what is live NOW (rebase or merge the currently live revision, re-run the checks that matter), deploy, then action=release {target, revision?, note?} naming the revision you left live. action=heartbeat {target} while a long deploy runs; action=status lists the project's locks. The lock is freed by itself when your task ends or goes silent for its TTL."

export const releaseLockToolShape = {
  action: z.enum(["acquire", "heartbeat", "release", "status"]).describe("acquire | heartbeat | release | status"),
  target: z.string().optional().describe("The deploy target's name, e.g. crm-prod (acquire, heartbeat, release)."),
  ttlMinutes: z.number().int().min(1).max(LOCK_MAX_TTL_MS / 60_000).optional().describe("acquire / heartbeat: how long the lock lasts without a heartbeat (default 30, at most 240)."),
  note: z.string().max(300).optional().describe("acquire: what you deploy; release: what you left live."),
  revision: z.string().max(200).optional().describe("release: the revision (commit, tag, version) that is live now; the next holder starts from it."),
}

const lockContext = (): LockContext => ({ now: Date.now(), taskStatus: (id) => getTask(id)?.status ?? null })

/** A task takes, keeps, releases or lists the project's release locks (release-lock.ts). */
export function runReleaseLockTool(rawInput: unknown, context: ProjectToolContext): Record<string, unknown> {
  const task = getTaskByChat(context.chatId)
  if (!task) return { ok: false, error: "This chat is not a project task." }
  const input = z.object(releaseLockToolShape).parse(rawInput)
  const ctx = lockContext()
  const titleOf = (id: string) => getTask(id)?.title ?? id
  if (input.action === "status") {
    return {
      ok: true,
      locks: listProjectLocks(task.projectId, ctx).map((lock) => ({
        target: lock.target,
        heldBy: lock.holder ? { taskId: lock.holder.taskId, title: titleOf(lock.holder.taskId), sinceMinutes: Math.round((ctx.now - lock.holder.since) / 60_000), mine: lock.holder.taskId === task.id } : null,
        waiting: lock.queue.map((entry) => entry.taskId),
        lastRevision: lock.last?.revision ?? null,
      })),
    }
  }
  const target = normalizeLockTarget(input.target)
  if (!target) return { ok: false, error: "Give a target: a short name of what you deploy to (letters, digits, - _ . : /), e.g. crm-prod." }
  const ttlMs = input.ttlMinutes ? input.ttlMinutes * 60_000 : undefined
  if (input.action === "heartbeat") {
    return heartbeatLock({ projectId: task.projectId, target, taskId: task.id, ttlMs }, ctx)
      ? { ok: true, target, note: "Lock kept." }
      : { ok: false, error: `You do not hold the lock "${target}" (it expired or was never taken): acquire it again before you deploy.` }
  }
  if (input.action === "release") {
    return releaseLockRecord({ projectId: task.projectId, target, taskId: task.id, revision: input.revision, note: input.note }, ctx)
      ? { ok: true, target, released: true }
      : { ok: true, target, released: false, note: "You did not hold this lock (it may have expired); nothing to release." }
  }
  const result = acquireLock({ projectId: task.projectId, target, taskId: task.id, ttlMs, note: input.note }, ctx)
  if (result.acquired) {
    clearTaskWaiting(task.id)
    return {
      ok: true, acquired: true, target, ttlMinutes: Math.round((result.record.holder?.ttlMs ?? 0) / 60_000),
      lastRelease: result.last ? { byTask: result.last.taskId, revision: result.last.revision ?? null, note: result.last.note ?? null, minutesAgo: Math.round((ctx.now - result.last.at) / 60_000) } : null,
      next: "Before you deploy, bring your work onto what is live now: fetch, rebase or merge the currently live revision (lastRelease.revision, or what the target serves), resolve conflicts, re-run the checks that matter. Then deploy, then release_lock release with the revision you left live. Call heartbeat during a long deploy.",
    }
  }
  return {
    ok: true, acquired: false, target,
    heldBy: result.holder ? { taskId: result.holder.taskId, title: titleOf(result.holder.taskId), sinceMinutes: Math.round((ctx.now - result.holder.since) / 60_000), note: result.holder.note ?? null } : null,
    queuePosition: result.position,
    next: `Do not deploy. You are queued. Call task_report with status "waiting", a short summary and wake {releaseLock: "${target}"}, then end your turn: Gora wakes you when the lock is yours to take. Then call release_lock acquire again.`,
  }
}

export function toMcpContent(result: Record<string, unknown>) {
  // Every Gora tool result passes here: vault values (and their base64 / URL-encoded forms) never reach the model.
  const safe = getRedactorForAll().redactDeep(result)
  return {
    content: [{ type: "text" as const, text: JSON.stringify(safe, null, 2) }],
    ...(result.ok === false ? { isError: true } : {}),
  }
}

export async function safely(
  run: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  try {
    return await run()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** True when the task of this chat has submitted its own (not a generated) report in the run `runId`. */
export function taskReportedInRun(chatId: string, runId: string): boolean {
  try {
    const report = getTaskByChat(chatId)?.report
    return Boolean(report && !report.generated && report.runId === runId)
  } catch {
    return false
  }
}

/** True when the task of this chat reported `waiting` in this run for its own background job (its process is then kept alive). */
export function taskWaitsForBackgroundJob(chatId: string, runId: string): boolean {
  try {
    const report = getTaskByChat(chatId)?.report
    return Boolean(report && !report.generated && report.runId === runId && report.status === "waiting" && report.wake?.backgroundJob)
  } catch {
    return false
  }
}

/** Which orchestration tools a chat gets: project chat, task chat, or none. */
export function getProjectToolRole(chatId: string): "orchestrator" | "task" | null {
  try {
    if (getProjectChat(chatId)) return "orchestrator"
    return getTaskByChat(chatId) ? "task" : null
  } catch {
    return null
  }
}

/**
 * The role for the «Схема» tools (structure, design, canvas). An ordinary project chat has no orchestrator role, but its
 * prompt carries the same guide, so it gets the tools too: as the orchestrator in the project's own folder, as a task in a
 * working copy of its own (the rule the guide uses, `designRoleFor`). The project's toggle still decides whether there are any.
 */
export function schemaToolRole(chatId: string, role: "orchestrator" | "task" | null): "orchestrator" | "task" | null {
  if (role) return role
  const info = resolveChatInfo(chatId)
  return info ? (designRoleFor(info.root, info.projectPath) === "orchestrator" ? "orchestrator" : "task") : null
}

export const PROJECT_TASKS_DESCRIPTION =
  "Project orchestrator tool: list the engines a task can run on (providers, models, efforts, local models, usage limits), create task chats (one, or a whole plan with tasks[] and dependsOn; each runs its own agent on the provider/model you choose, in its own worktree; independent tasks run in parallel, up to the free slots listed under providers), list/get task status and reports, send follow-ups, cancel tasks, retry a failed or cancelled task (optionally on another engine), and integrate finished task branches. Long work is started only with action=create: say it started only after the result shows ok and the task id and status (running or queued) - never before the call returns; if the result is an error, nothing started and you must say so. A queued task is listed with its state too. Do not use the Workflow tool for long work: it is not a project task, is not in the task list and is stopped by the next message. Background Bash jobs are shown only as uncertain rows and stop at the next turn."
const TASK_REPORT_DESCRIPTION =
  "Report this task's outcome to the project orchestrator. Call once when finished or blocked."
const TASK_WAIT_DESCRIPTION =
  "Declare that this task is waiting on something slow and silent (a lock held by another task, a deploy or CI run you watch, a long command), with the reason and how long. While it holds the task is not flagged as stalled."

export { chatRoots, SHOW_IMAGE_TOOL_NAME, SEND_FILE_TOOL_NAME, SCREENSHOT_TOOL_NAME }

const showImageToolShape = {
  paths: z.array(z.string().min(1).max(4096)).min(1).max(12).describe("Absolute paths of image files on this machine"),
  caption: z.string().optional().describe("Optional alt text shown with the images"),
}

/** The chat's scratch folder (created), or null when it cannot be made: the folder agents save files to send. */
function scratchDirOf(chatId: string): string | null {
  try { return getChatFiles().ensureScratchDir(chatId) } catch { return null }
}

interface FileToolSpec {
  name: string
  description: string
  shape: z.ZodRawShape
  run: (args: unknown, signal?: AbortSignal) => Promise<Record<string, unknown>>
}

/** send_file, its show_image alias, screenshot and passport: the same tools in every engine's tool map. */
function fileToolSpecs(context: ProjectToolContext): FileToolSpec[] {
  const target = { chatId: context.chatId }
  return [
    { name: SEND_FILE_TOOL_NAME, description: sendFileDescription(scratchDirOf(context.chatId)), shape: sendFileToolShape, run: (args) => runSendFileTool(args, target) },
    { name: SHOW_IMAGE_TOOL_NAME, description: SHOW_IMAGE_DESCRIPTION, shape: showImageToolShape, run: (args) => runSendFileTool(args, target) },
    { name: SCREENSHOT_TOOL_NAME, description: SCREENSHOT_DESCRIPTION, shape: screenshotToolShape, run: (args) => runScreenshotTool(args, target) },
    { name: ARTIFACT_TOOL_NAME, description: ARTIFACT_PUBLISH_DESCRIPTION, shape: artifactPublishShape, run: (args) => runArtifactPublishTool(args, target) },
    { name: ARTIFACT_LIST_TOOL_NAME, description: ARTIFACT_LIST_DESCRIPTION, shape: artifactListShape, run: async () => runArtifactListTool(target) },
    { name: PRESENTATION_TOOL_NAME, description: PRESENTATION_DESCRIPTION, shape: presentationToolShape, run: (args) => runPresentationTool(args, target) },
    { name: OFFICE_TOOL_NAME, description: OFFICE_TOOL_DESCRIPTION, shape: officeToolShape, run: (args) => runOfficeTool(args, target) },
    { name: PASSPORT_TOOL_NAME, description: PASSPORT_TOOL_DESCRIPTION, shape: passportToolShape, run: async (args) => runPassportTool(args, target) },
    // Студия image/video generation and media processing: only the sets the owner's policy turns on for this project.
    ...agentToolSpecs({ chatId: context.chatId, subChatId: context.subChatId ?? null }),
  ]
}

/** A Hub memory tool restricted to `shape` (its read actions); anything else is a tool error. */
function readOnlyMemoryTool(memory: LifeToolDefinition, shape: z.ZodRawShape, description: string): LifeToolDefinition {
  const schema = z.object(shape)
  return {
    name: memory.name,
    description,
    shape,
    handler: async (raw) => {
      const parsed = schema.safeParse(raw ?? {})
      if (parsed.success) return memory.handler(parsed.data)
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")
      return { content: [{ type: "text" as const, text: `${issues} (Gora memory is read-only in coding chats)` }], isError: true as const }
    },
  }
}

/**
 * Gora memory for coding chats on every provider: the Hub's graph and
 * experience tools, read actions only. Coding chats read untrusted repository
 * and web content while the Hub copies memory into its own system prompt, so
 * only the Hub writes memory. The handlers need no chat context.
 */
const MEMORY_TOOLS: LifeToolDefinition[] = [
  readOnlyMemoryTool(MEMORY_GRAPH_TOOL, {
    action: z.enum(["search", "get", "list", "neighborhood"]),
    query: memoryGraphToolShape.query,
    limit: memoryGraphToolShape.limit,
    nodeId: memoryGraphToolShape.nodeId,
    kind: memoryGraphToolShape.kind,
    depth: memoryGraphToolShape.depth,
  }, "The owner's knowledge graph in Gora (second brain), read-only: search (query, limit), get (nodeId), list (kind, limit), neighborhood (nodeId, depth)."),
  readOnlyMemoryTool(EVO_MEMORY_TOOL, {
    action: z.enum(["search", "synthesize"]),
    query: evoMemoryToolShape.query,
    limit: evoMemoryToolShape.limit,
  }, "Lessons from past agent work in Gora (Evo-Memory), read-only: search (query, limit), synthesize (query)."),
]

function createMemoryAcpTools(): Record<string, any> {
  return Object.fromEntries(MEMORY_TOOLS.map((memory) => [
    memory.name,
    aiTool({
      description: memory.description,
      inputSchema: z.object(memory.shape),
      execute: async (args) => memory.handler(args),
    }),
  ]))
}

/**
 * In-process Claude Agent SDK MCP server of a coding chat: send_file, show_image, screenshot, server
 * and the memory tools for every chat, plus project_tasks (project chats) or
 * task_report (task chats).
 */
export async function createProjectMcpServer(context: ProjectToolContext) {
  const role = getProjectToolRole(context.chatId)
  const activeRun = role === "task" && context.runId === undefined
    ? getRunRegistry().activeForSubChat(context.subChatId ?? getTaskByChat(context.chatId)?.taskSubChatId ?? "") : null
  // Capture before the async SDK import; a later turn in this same sub-chat
  // must never inherit a delayed callback's report capability.
  const toolContext: ProjectToolContext = role === "task" ? {
    ...context,
    runId: context.runId !== undefined ? context.runId
      : activeRun?.chatId === context.chatId ? activeRun.id : null,
  } : context
  const { createSdkMcpServer, tool } = await import("@anthropic-ai/claude-agent-sdk")
  const fileTools = fileToolSpecs(context).map((spec) =>
    tool(spec.name, spec.description, spec.shape, async (args, extra) => toMcpContent(await safely(() => spec.run(args, (extra as { signal?: AbortSignal } | undefined)?.signal)))),
  )
  const roleTools = !role ? [] :
    role === "orchestrator"
      ? [
          tool(PROJECT_TASKS_TOOL_NAME, PROJECT_TASKS_DESCRIPTION, projectTasksToolShape, async (args) =>
            toMcpContent(await safely(() => runProjectTasksTool(args, context))),
          ),
          tool(GOAL_BOARD_TOOL_NAME, GOAL_BOARD_TOOL_DESCRIPTION, goalBoardToolShape, async (args) =>
            toMcpContent(await safely(async () => runGoalBoardTool(args, context))),
          ),
          tool(PROJECT_WORKSPACE_TOOL_NAME, PROJECT_WORKSPACE_TOOL_DESCRIPTION, projectWorkspaceToolShape, async (args) =>
            toMcpContent(await safely(() => runProjectWorkspaceTool(args, context))),
          ),
        ]
      : [
          tool(TASK_REPORT_TOOL_NAME, TASK_REPORT_DESCRIPTION, taskReportToolShape, async (args) =>
            toMcpContent(await safely(() => runTaskReportTool(args, toolContext))),
          ),
          tool(TASK_WAIT_TOOL_NAME, TASK_WAIT_DESCRIPTION, taskWaitToolShape, async (args) =>
            toMcpContent(await safely(async () => runTaskWaitTool(args, toolContext))),
          ),
          tool(RELEASE_LOCK_TOOL_NAME, RELEASE_LOCK_DESCRIPTION, releaseLockToolShape, async (args) =>
            toMcpContent(await safely(async () => runReleaseLockTool(args, toolContext))),
          ),
        ]
  const schemaRole = schemaToolRole(context.chatId, role)
  const memory = MEMORY_TOOLS.map((definition) =>
    tool(definition.name, definition.description, definition.shape, async (args) => definition.handler(args)),
  )
  // Code Mode: a snippet calls the same Gora tools (their AI SDK twins, same handlers and scope).
  let codeRecord: Record<string, any> | null = null
  const codeTools = () => (codeRecord ??= createProjectAcpTools(toolContext))
  const code = tool(CODE_TOOL_NAME, codeToolDescription(codeTools()), codeInputShape, async (args, extra) => {
    const result = await runCode({ code: args.code, tools: codeTools, timeoutMs: args.timeoutSeconds ? args.timeoutSeconds * 1000 : undefined, signal: (extra as { signal?: AbortSignal } | undefined)?.signal })
    return { content: [{ type: "text" as const, text: formatCodeResult(result) }], ...(result.ok ? {} : { isError: true as const }) }
  })
  const tools = [...roleTools, ...fileTools, ...createServerMcpTools(tool, context), ...createSecretsMcpTools(tool, context), ...createTelegramMcpTools(tool, context), ...schemaMcpTools(tool, context, schemaRole), ...memory, code]
  return createSdkMcpServer({ name: PROJECT_MCP_SERVER_NAME, version: "1.0.0", tools })
}

type SchemaRole = ReturnType<typeof schemaToolRole>

/** The «Схема» tools (map, design system, canvas) for the Claude engine: one list for a chat and for its Task children. */
function schemaMcpTools(tool: Parameters<typeof structureTool.structureMcpTools>[0], context: ProjectToolContext, role: SchemaRole) {
  return [...structureTool.structureMcpTools(tool, context, role), ...designTool.designMcpTools(tool, context, role), ...canvasTool.canvasMcpTools(tool, context, role)]
}

/** The same list for ACP engines, Codex and API models. */
function schemaAcpTools(context: ProjectToolContext, role: SchemaRole): Record<string, any> {
  const short = { short: context.compactTools === true }
  return { ...structureTool.structureAcpTools(context, role), ...designTool.designAcpTools(context, role, short), ...canvasTool.canvasAcpTools(context, role, short) }
}

/**
 * What a Task child gets of the project's tools: the map, the design system and the canvas, with the rights of the chat that
 * started it. Null outside a project and where the owner turned «Схема» off. Several children may draw at once: canvas writes
 * of one working copy run one after another (canvas-tool-run.ts, `exclusive`).
 */
export async function createChildDesignMcpServer(context: ProjectToolContext) {
  const role = schemaToolRole(context.chatId, getProjectToolRole(context.chatId))
  if (!role) return null
  const { createSdkMcpServer, tool } = await import("@anthropic-ai/claude-agent-sdk")
  const tools = schemaMcpTools(tool, context, role) as any[]
  return tools.length ? createSdkMcpServer({ name: PROJECT_MCP_SERVER_NAME, version: "1.0.0", tools }) : null
}

/** The same tools for a child on an ACP engine, Codex or an API model. */
export function createChildDesignAcpTools(context: ProjectToolContext): Record<string, any> {
  const role = schemaToolRole(context.chatId, getProjectToolRole(context.chatId))
  return role ? schemaAcpTools(context, role) : {}
}

/** AI SDK tools for ACP engines and Codex (wrap with `acpTools`). */
export function createProjectAcpTools(context: ProjectToolContext): Record<string, any> {
  const role = getProjectToolRole(context.chatId)
  const activeRun = role === "task" && context.runId === undefined
    ? getRunRegistry().activeForSubChat(context.subChatId ?? getTaskByChat(context.chatId)?.taskSubChatId ?? "") : null
  const toolContext: ProjectToolContext = role === "task" ? {
    ...context,
    runId: context.runId !== undefined ? context.runId
      : activeRun?.chatId === context.chatId ? activeRun.id : null,
  } : context
  // Weak/compact-model chats skip the two heavy office tools (long descriptions, deeply nested schemas).
  const compactSkip = new Set(context.compactTools === true ? [PRESENTATION_TOOL_NAME, OFFICE_TOOL_NAME] : [])
  const showImage = Object.fromEntries(fileToolSpecs(context).filter((spec) => !compactSkip.has(spec.name)).map((spec) => [
    spec.name,
    aiTool({
      description: spec.description,
      inputSchema: z.object(spec.shape),
      execute: async (args, options) => toMcpContent(await safely(() => spec.run(args, (options as { abortSignal?: AbortSignal } | undefined)?.abortSignal))),
    }),
  ]))
  const serverTools = { ...createServerAcpTools(context), ...createSecretsAcpTools(context), ...createTelegramAcpTools(context) }
  const memoryTools = createMemoryAcpTools()
  // Weak API agents get the short design action set
  const schemaRole = schemaToolRole(context.chatId, role)
  const structureTools = schemaAcpTools(context, schemaRole)
  if (role === "orchestrator") {
    return {
      ...showImage,
      ...serverTools,
      ...memoryTools,
      ...structureTools,
      [PROJECT_TASKS_TOOL_NAME]: aiTool({
        description: PROJECT_TASKS_DESCRIPTION,
        inputSchema: z.object(projectTasksToolShape),
        execute: async (args) => toMcpContent(await safely(() => runProjectTasksTool(args, context))),
      }),
      [GOAL_BOARD_TOOL_NAME]: aiTool({
        description: GOAL_BOARD_TOOL_DESCRIPTION,
        inputSchema: z.object(goalBoardToolShape),
        execute: async (args) => toMcpContent(await safely(async () => runGoalBoardTool(args, context))),
      }),
      [PROJECT_WORKSPACE_TOOL_NAME]: aiTool({
        description: PROJECT_WORKSPACE_TOOL_DESCRIPTION,
        inputSchema: z.object(projectWorkspaceToolShape),
        execute: async (args) => toMcpContent(await safely(() => runProjectWorkspaceTool(args, context))),
      }),
    }
  }
  if (role === "task") {
    return {
      ...showImage,
      ...serverTools,
      ...memoryTools,
      ...structureTools,
      [TASK_REPORT_TOOL_NAME]: aiTool({
        description: TASK_REPORT_DESCRIPTION,
        inputSchema: z.object(taskReportToolShape),
        execute: async (args) => toMcpContent(await safely(() => runTaskReportTool(args, toolContext))),
      }),
      [TASK_WAIT_TOOL_NAME]: aiTool({
        description: TASK_WAIT_DESCRIPTION,
        inputSchema: z.object(taskWaitToolShape),
        execute: async (args) => toMcpContent(await safely(async () => runTaskWaitTool(args, toolContext))),
      }),
      [RELEASE_LOCK_TOOL_NAME]: aiTool({
        description: RELEASE_LOCK_DESCRIPTION,
        inputSchema: z.object(releaseLockToolShape),
        execute: async (args) => toMcpContent(await safely(async () => runReleaseLockTool(args, toolContext))),
      }),
    }
  }
  return { ...showImage, ...serverTools, ...memoryTools, ...structureTools }
}

/**
 * The task effort of a Settings choice («Новые задачи в проектах»), so a task
 * runs as a chat with the same choice does. «Ультракод» keeps the chosen
 * level (`ultra:<level>`; `ultra` alone = the mode's own level); a model id
 * that is the provider's `[ultra]` mode carries it already, and a level in
 * the id (Codex) stays there. A budget-only deep Claude choice → `high`.
 */
export function settingsTaskEffort(
  provider: string,
  configured: { modelId?: string | null; maxThinkingTokens?: number; reasoning?: { level: string | null; ultra: boolean } },
): string | null {
  const inId = modelIdEffort(configured.modelId)
  if (configured.reasoning?.ultra) {
    if (inId === ULTRA_EFFORT) return null
    return ultraTaskEffort(inId ? null : configured.reasoning.level)
  }
  if (inId || provider === "codex") return null
  if (configured.reasoning?.level) return configured.reasoning.level
  return provider === "claude-code" && configured.maxThinkingTokens ? "high" : null
}
