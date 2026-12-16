import type BetterSqlite from "better-sqlite3"
import { getSqlite } from "../db"
import { tm } from "../i18n"
import {
  resolveTaskExecution,
  type ResolvedTaskExecution,
  type TaskExecutionRun,
} from "./execution-state"
import { buildOwnerQuestionBrief, type OwnerQuestionBrief } from "../../../shared/owner-question"
import { isProjectTaskProvider, type ProjectTaskView } from "./types"
import { firstLine, taskAttention, type TaskAttention } from "../../../shared/task-attention"
import { isAcpDynamicToolName, parseAcpProxyInput, unwrapAcpCall } from "../../../shared/acp-tool-unwrap"
import { INTERRUPTED_BY_RESTART } from "../runs/recovery"
import { dismissedTaskIds, durableWaitings, getTaskWaiting, isOwnJobWait, taskCancelActors, type TaskCancelActor, type TaskWaiting } from "./attention-marks"

/** The newest tool call of a task: its name and a short target (file, command, pattern, address). */
export interface TaskStep {
  tool: string
  label: string | null
  /** ms since the epoch: when the call was recorded. */
  at: number
}

const STEP_LABEL_MAX_CHARS = 120

/** One line from a tool input: the first of the usual target fields, cut short. */
export function stepLabel(input: { file_path?: unknown; path?: unknown; command?: unknown; pattern?: unknown; url?: unknown; query?: unknown; description?: unknown }): string | null {
  for (const value of [input.file_path, input.path, input.command, input.pattern, input.url, input.query, input.description]) {
    if (typeof value !== "string") continue
    const line = value.trim().split("\n")[0]?.trim()
    if (line) return line.length > STEP_LABEL_MAX_CHARS ? `${line.slice(0, STEP_LABEL_MAX_CHARS - 1)}…` : line
  }
  return null
}

/** The newest tool call recorded by any of `runIds` (null when none ran a tool). */
export function newestToolStep(runIds: readonly string[], sqlite: BetterSqlite.Database, prepared?: { statement?: BetterSqlite.Statement | null }): TaskStep | null {
  let best: TaskStep | null = null
  if (runIds.length === 0) return null
  let statement: BetterSqlite.Statement
  try {
    statement = prepared?.statement ?? sqlite.prepare(`
    SELECT json_extract(payload, '$.toolName') AS tool, created_at AS at,
      json_extract(payload, '$.input.file_path') AS file_path, json_extract(payload, '$.input.path') AS path,
      json_extract(payload, '$.input.command') AS command, json_extract(payload, '$.input.pattern') AS pattern,
      json_extract(payload, '$.input.url') AS url, json_extract(payload, '$.input.query') AS query,
      json_extract(payload, '$.input.description') AS description,
      CASE WHEN json_extract(payload, '$.toolName') LIKE 'acp%dynamic_tool' THEN payload END AS proxy
    FROM run_events WHERE run_id = ? AND type = 'tool-input-available' AND json_valid(payload)
    ORDER BY seq DESC LIMIT 1
  `)
    if (prepared) prepared.statement = statement
  } catch {
    return null // a profile without the runs tables has no steps
  }
  for (const runId of runIds) {
    const row = statement.get(runId) as ({ tool: unknown; at: unknown; proxy?: unknown } & Parameters<typeof stepLabel>[0]) | undefined
    if (!row || typeof row.tool !== "string" || !row.tool) continue
    const at = typeof row.at === "number" ? row.at : 0
    let tool = row.tool
    let fields: Parameters<typeof stepLabel>[0] = row
    // An ACP agent's call from before it was unwrapped: the tool is the library proxy, the facts are in its input.
    if (isAcpDynamicToolName(tool) && typeof row.proxy === "string") {
      try {
        const proxy = parseAcpProxyInput((JSON.parse(row.proxy) as { input?: unknown }).input)
        if (proxy) {
          const call = unwrapAcpCall(proxy)
          tool = call.tool ?? "Tool"
          fields = call.input
        }
      } catch { /* an unreadable payload stays as the proxy */ }
    }
    if (!best || at >= best.at) best = { tool, label: stepLabel(fields), at }
  }
  return best
}

export type ExecutionTaskView = ProjectTaskView &
  Pick<ResolvedTaskExecution, "execution" | "previousReport"> & {
    /**
     * Why the task wants the owner (failed / stalled / needs_input), as a
     * stable API field for desktop and mobile; null when it needs nothing.
     */
    attention: TaskAttention | null
    /** «Скрыть»: a cancelled task the owner dismissed after it failed. */
    dismissed: boolean
    /**
     * Who the task's open question waits for: `main` (the project's main agent: nothing for the owner to do),
     * `owner` (escalated: «Нужен ответ»), or null (no open question). A task with an open question is shown as needing
     * input even while its turn is live, but only `owner` raises the owner's attention.
     */
    waitingFor: "main" | "owner" | null
    /** How many questions of the task wait for an answer. */
    pendingQuestions: number
    /** The oldest open question that waits for the owner (answerable from a card); null when none does. */
    ownerQuestion: OwnerQuestionBrief | null
    /** The tool the task is on right now (a run is live); null otherwise. */
    currentStep: TaskStep | null
    /** The last tool the task ran, live or not; null when it ran none. */
    lastStep: TaskStep | null
    /** Who stopped a cancelled task (owner, main agent, Gora, a restart); null when it is not cancelled or the record is gone. */
    cancelledBy: TaskCancelActor | null
    /** A server restart interrupted the task and it has not run since (queued again, or parked): «прервано перезапуском сервера». */
    interruptedByRestart: boolean
    /**
     * The task's own «I am waiting for…» declaration while it holds (a lock, a deploy it watches); null otherwise. With
     * `durable` the turn has ended and Gora wakes the task itself (status stays `needs_input` for older clients; this
     * field is what says «waiting», and the owner has nothing to do).
     */
    waiting: TaskWaiting | null
    /**
     * The task waits for its own background job (`waiting.wake.backgroundJob`): only its turn has ended, the work goes on.
     * Its status reads `running`, it carries no attention and counts as no owner question.
     */
    ownJobWait: boolean
    /** Why a task is parked without being asked anything (no report, an empty result, a lost question); null otherwise. */
    parkedReason: string | null
  }

type TaskRunRow = TaskExecutionRun & { taskChatId: string }

/** Open questions per task, by who is asked (`main` / `owner`); a profile without the table has none. */
export function pendingQuestionCounts(taskIds: readonly string[], sqlite: BetterSqlite.Database): Map<string, { main: number; owner: number }> {
  const counts = new Map<string, { main: number; owner: number }>()
  if (!taskIds.length) return counts
  try {
    const rows = sqlite.prepare(`
      SELECT task_id AS taskId, routed_to AS routedTo, COUNT(*) AS n FROM task_questions
      WHERE state IN ('open', 'escalated', 'orphaned') AND task_id IN (SELECT value FROM json_each(?))
      GROUP BY task_id, routed_to
    `).all(JSON.stringify(taskIds)) as Array<{ taskId: string; routedTo: string; n: number }>
    for (const row of rows) {
      const entry = counts.get(row.taskId) ?? { main: 0, owner: 0 }
      if (row.routedTo === "owner") entry.owner += row.n
      else entry.main += row.n
      counts.set(row.taskId, entry)
    }
  } catch {
    // No questions table (an old profile or a test database): nothing waits.
  }
  return counts
}

/** The oldest open question that waits for the owner, per task (what the card and the rows show); a profile without the table has none. */
export function pendingOwnerQuestions(taskIds: readonly string[], sqlite: BetterSqlite.Database): Map<string, OwnerQuestionBrief> {
  const result = new Map<string, OwnerQuestionBrief>()
  if (!taskIds.length) return result
  try {
    const rows = sqlite.prepare(`
      SELECT id, task_id AS taskId, questions_json AS questionsJson, owner_question_json AS ownerQuestionJson,
        source, created_at AS createdAt, default_answer AS defaultAnswer
      FROM task_questions
      WHERE state IN ('open', 'escalated', 'orphaned') AND routed_to = 'owner' AND task_id IN (SELECT value FROM json_each(?))
      ORDER BY created_at ASC
    `).all(JSON.stringify(taskIds)) as Array<{ id: string; taskId: string; questionsJson: string; ownerQuestionJson: string | null; source: string; createdAt: number; defaultAnswer: string | null }>
    for (const row of rows) {
      if (result.has(row.taskId)) continue
      const brief = buildOwnerQuestionBrief(row)
      if (brief) result.set(row.taskId, brief)
    }
  } catch {
    // No questions table (an old profile or a test database): nothing waits.
  }
  return result
}

/** Resolve child-run events through ancestry rather than the child's chat. */
export function findTaskForRun(
  runId: string,
  sqlite?: BetterSqlite.Database,
): Pick<ProjectTaskView, "id" | "projectId" | "orchestratorChatId"> | null {
  return (sqlite ?? getSqlite()).prepare(`
    WITH RECURSIVE ancestors(id, chat_id, target, parent_run_id) AS (
      SELECT id, chat_id, target, parent_run_id FROM runs WHERE id = ?
      UNION
      SELECT parent.id, parent.chat_id, parent.target, parent.parent_run_id
      FROM ancestors JOIN runs AS parent ON parent.id = ancestors.parent_run_id
    )
    SELECT task.id, task.project_id AS projectId,
      task.orchestrator_chat_id AS orchestratorChatId
    FROM ancestors JOIN project_tasks AS task ON task.task_chat_id = ancestors.chat_id
    WHERE (ancestors.parent_run_id IS NULL OR ancestors.parent_run_id = '')
      AND ancestors.target IN ('workspace', 'project-task')
    LIMIT 1
  `).get(runId) as Pick<ProjectTaskView, "id" | "projectId" | "orchestratorChatId"> | undefined ?? null
}

/** Overlay durable execution metadata without rewriting a task or its history. */
export function getTaskExecutionView(
  task: ProjectTaskView,
  sqlite?: BetterSqlite.Database,
): ExecutionTaskView {
  return getTaskExecutionViews([task], sqlite)[0]
}

/** Read all requested lineages together, including children in other chats. */
export function getTaskExecutionViews(
  tasks: readonly ProjectTaskView[],
  sqlite?: BetterSqlite.Database,
): ExecutionTaskView[] {
  if (!tasks.length) return []
  const taskChatIds = [...new Set(tasks.map(task => task.taskChatId))]
  const handle = sqlite ?? getSqlite()
  const rows = handle.prepare(`
    WITH RECURSIVE
      wanted(task_chat_id) AS (SELECT value FROM json_each(?)),
      lineage(task_chat_id, run_id) AS (
        SELECT wanted.task_chat_id, root.id
        FROM wanted JOIN runs AS root ON root.chat_id = wanted.task_chat_id
        WHERE (root.parent_run_id IS NULL OR root.parent_run_id = '')
          AND root.target IN ('workspace', 'project-task')
        UNION
        SELECT lineage.task_chat_id, child.id
        FROM lineage JOIN runs AS child ON child.parent_run_id = lineage.run_id
      )
    SELECT lineage.task_chat_id AS taskChatId,
      run.id, run.chat_id AS chatId, run.sub_chat_id AS subChatId,
      run.target, run.parent_run_id AS parentRunId, run.status, run.provider,
      CASE WHEN json_valid(run.input_json) THEN
        CASE
          WHEN json_type(run.input_json, '$.input.model') = 'text'
            THEN json_extract(run.input_json, '$.input.model')
          WHEN json_type(run.input_json, '$.input.selection.model') = 'text'
            THEN json_extract(run.input_json, '$.input.selection.model')
        END
      END AS model,
      CASE WHEN json_valid(run.input_json) THEN
        (json_extract(run.input_json, '$.input.backgroundWake') IN (1, 'true')
          OR (json_type(run.input_json, '$.input.prompt') = 'text'
            AND json_extract(run.input_json, '$.input.prompt') LIKE '[Background task update from Gora.%'))
      END AS backgroundWake,
      run.resolved_model AS resolvedModel,
      run.accepted_at AS acceptedAt, run.finished_at AS finishedAt, run.error_text AS errorText
    FROM lineage JOIN runs AS run ON run.id = lineage.run_id
  `).all(JSON.stringify(taskChatIds)) as TaskRunRow[]
  const byChat = new Map<string, TaskExecutionRun[]>()
  for (const row of rows) {
    const runs = byChat.get(row.taskChatId) ?? []
    runs.push(row)
    byChat.set(row.taskChatId, runs)
  }
  // Dismissed tasks are stored cancelled; only those need the mark lookup.
  const cancelledIds = tasks.filter(task => task.status === "cancelled").map(task => task.id)
  const dismissed = cancelledIds.length ? dismissedTaskIds(cancelledIds, handle) : new Set<string>()
  // The restart mark also sits on a task that was put back in the queue or parked: only those need the lookup besides the cancelled.
  const markedIds = tasks.filter(task => ["cancelled", "queued", "needs_input", "stalled"].includes(task.status)).map(task => task.id)
  const durable = durableWaitings(tasks.filter(task => task.status === "needs_input").map(task => task.id), handle)
  const cancelActors = markedIds.length ? taskCancelActors(markedIds, handle) : new Map<string, TaskCancelActor>()
  const now = Date.now()
  const stepStatement: { statement?: BetterSqlite.Statement | null } = {}
  const questions = pendingQuestionCounts(tasks.map(task => task.id), handle)
  const ownerQuestions = pendingOwnerQuestions(tasks.map(task => task.id), handle)
  return tasks.map(task => {
    const resolved = resolveTaskExecution(task, byChat.get(task.taskChatId) ?? [])
    const asked = questions.get(task.id)
    const waitingFor: "main" | "owner" | null = asked ? (asked.owner > 0 ? "owner" : "main") : null
    // An open question holds the task: it is waiting even while its turn is live. Terminal states stay as they are.
    if (waitingFor && (resolved.status === "running" || resolved.status === "needs_input")) resolved.status = "needs_input"
    const live = resolved.execution.activeRunIds.length > 0
    // A parked task that waits on purpose (durable wait, no turn, no open question) needs nothing from the owner.
    const durableWait = !live && !waitingFor && resolved.status === "needs_input" ? durable.get(task.id) ?? null : null
    // One that waits for its own background job is still working: shown running, never as a question for anybody.
    const ownJobWait = Boolean(durableWait && isOwnJobWait(durableWait))
    if (ownJobWait) resolved.status = "running"
    const runs = byChat.get(task.taskChatId) ?? []
    const newestRun = [...runs].sort((a, b) => b.acceptedAt - a.acceptedAt)[0]
    const lastStep = newestToolStep(
      live ? resolved.execution.activeRunIds.slice(0, 4) : newestRun ? [newestRun.id] : [],
      handle,
      stepStatement,
    )
    const error = resolved.status === "failed"
      ? (resolved.execution.errorText ?? task.lastError ?? null)
      : task.lastError
    return {
      ...task,
      ...resolved,
      // The owner is raised only by a question that is theirs; one that waits for the main agent is not their business yet.
      attention: waitingFor === "main" || durableWait || ownJobWait ? null : taskAttention({
        status: resolved.status,
        error,
        lastActivityAt: task.lastActivityAt,
        updatedAt: task.updatedAt,
        finishedAt: resolved.finishedAt,
      }, now, tm),
      waitingFor,
      pendingQuestions: asked ? asked.main + asked.owner : 0,
      ownerQuestion: ownerQuestions.get(task.id) ?? null,
      dismissed: dismissed.has(task.id),
      cancelledBy: task.status === "cancelled" ? cancelActors.get(task.id) ?? null : null,
      interruptedByRestart: task.status !== "cancelled" && !live && cancelActors.get(task.id) === "restart",
      ownJobWait,
      waiting: durableWait ?? (task.status === "running" || task.status === "stalled" ? getTaskWaiting(task.id, now, handle) : null),
      parkedReason: resolved.status === "needs_input" && !durableWait && task.lastError && !task.lastError.startsWith(INTERRUPTED_BY_RESTART) ? firstLine(task.lastError, 200) : null,
      currentStep: live ? lastStep : null,
      lastStep,
      ...(live ? {
        ...(isProjectTaskProvider(resolved.execution.provider)
          ? { provider: resolved.execution.provider } : {}),
        model: resolved.execution.model ?? null,
        lastError: null,
      } : {}),
    }
  })
}
