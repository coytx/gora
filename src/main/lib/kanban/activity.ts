/**
 * What the task board cannot learn from its own window: the chats an agent is working in, and the chats waiting for an
 * answer, as the server sees them. The desktop only knows sub-chats that have a live Chat in that window; a run the
 * project's orchestrator started (a task chat, the orchestrator's own chat, a subagent child), an automation's run or a
 * run from another device is only here.
 *
 * Working: the chat of every active run; a child (subagent) run also marks the chat of its root parent run; a task chat
 * whose project task is queued, running or stalled; the orchestrator chat of a task that is queued or running.
 * Needs input: a task chat whose task waits for an answer (`needs_input`).
 * Unfinished: a task chat whose task failed, was cancelled or has stalled, so the board does not show it as done.
 */
import { getSqlite } from "../db"
import { dismissedTaskIds, durableWaitings, isOwnJobWait } from "../project-orchestrator/attention-marks"
import { getRunRegistry } from "../runs/registry"

type Sqlite = ReturnType<typeof getSqlite>

export type TaskOutcome = "failed" | "cancelled" | "stalled"

export interface KanbanActivity {
  working: string[]
  needsInput: string[]
  /** Task chats that did not finish; absent when there are none. */
  unfinished?: Array<{ chatId: string; outcome: TaskOutcome }>
}

/**
 * Tasks that ended without finishing: cancelled, or failed with no turn of their chat completing afterwards (the
 * stored status stays `failed` when the chat is continued by hand; same second-bucket rule as execution-state).
 */
export function endedUnfinishedTasks(sqlite: Sqlite): Array<{ id: string; taskChatId: string; status: "failed" | "cancelled" }> {
  return sqlite
    .prepare(
      `SELECT t.id AS id, t.task_chat_id AS taskChatId, t.status AS status FROM project_tasks t
       WHERE t.status = 'cancelled' OR (t.status = 'failed' AND NOT EXISTS (
         SELECT 1 FROM runs r WHERE r.chat_id = t.task_chat_id AND r.parent_run_id IS NULL AND r.status = 'completed'
           AND r.accepted_at >= (COALESCE(t.finished_at, t.updated_at) + 1) * 1000))`,
    )
    .all() as Array<{ id: string; taskChatId: string; status: "failed" | "cancelled" }>
}

export interface ActivityRun {
  id: string
  chatId: string
  parentRunId: string | null
}

export interface ActivityDeps {
  /** Runs that are active right now. */
  activeRuns(): ActivityRun[]
  /** The run a child was spawned from, active or finished; null when unknown. */
  runById(id: string): ActivityRun | null
  sqlite(): Sqlite
}

const MAX_PARENT_DEPTH = 8

export const defaultActivityDeps: ActivityDeps = {
  activeRuns: () => getRunRegistry().listActive(),
  runById: (id) => {
    const row = getSqlite().prepare("SELECT id, chat_id AS chatId, parent_run_id AS parentRunId FROM runs WHERE id = ?").get(id) as ActivityRun | undefined
    return row ?? null
  },
  sqlite: () => getSqlite(),
}

/** The chat of the top-level run a child run descends from (the run's own chat when it has no parent we can find). */
function rootChatOf(run: ActivityRun, byId: Map<string, ActivityRun>, deps: ActivityDeps): string {
  let chatId = run.chatId
  let parentId = run.parentRunId
  for (let depth = 0; parentId && depth < MAX_PARENT_DEPTH; depth++) {
    const parent = byId.get(parentId) ?? deps.runById(parentId)
    if (!parent) break
    chatId = parent.chatId
    parentId = parent.parentRunId
  }
  return chatId
}

export function computeKanbanActivity(deps: ActivityDeps = defaultActivityDeps): KanbanActivity {
  const working = new Set<string>()
  const needsInput = new Set<string>()
  const unfinished: NonNullable<KanbanActivity["unfinished"]> = []

  let runs: ActivityRun[] = []
  try {
    runs = deps.activeRuns()
  } catch {
    runs = []
  }
  const byId = new Map(runs.map((run) => [run.id, run]))
  for (const run of runs) {
    working.add(run.chatId)
    if (run.parentRunId) {
      try {
        working.add(rootChatOf(run, byId, deps))
      } catch {
        // the child's own chat is already marked
      }
    }
  }

  try {
    const rows = deps
      .sqlite()
      .prepare(
        `SELECT id, task_chat_id AS taskChatId, orchestrator_chat_id AS orchestratorChatId, status
         FROM project_tasks WHERE status IN ('queued', 'running', 'stalled', 'needs_input')`,
      )
      .all() as Array<{ id: string; taskChatId: string; orchestratorChatId: string; status: string }>
    // A task waiting for its own background job is working: it is no question for the owner.
    const ownJob = new Set<string>()
    try {
      const parked = rows.filter((row) => row.status === "needs_input").map((row) => row.id)
      for (const [id, waiting] of durableWaitings(parked, deps.sqlite())) if (isOwnJobWait(waiting)) ownJob.add(id)
    } catch {
      // No store: the task stays as it is.
    }
    // Only a question that is the owner's raises «Нужен ответ»: one the main agent answers is work in progress.
    const asked = new Map<string, { main: number; owner: number }>()
    try {
      const questionRows = deps.sqlite().prepare(
        `SELECT t.task_chat_id AS taskChatId, q.routed_to AS routedTo, COUNT(*) AS n FROM task_questions q
         JOIN project_tasks t ON t.id = q.task_id WHERE q.state IN ('open', 'escalated', 'orphaned') GROUP BY t.task_chat_id, q.routed_to`,
      ).all() as Array<{ taskChatId: string; routedTo: string; n: number }>
      for (const row of questionRows) {
        const entry = asked.get(row.taskChatId) ?? { main: 0, owner: 0 }
        if (row.routedTo === "owner") entry.owner += row.n
        else entry.main += row.n
        asked.set(row.taskChatId, entry)
      }
    } catch {
      // No questions table: every needs_input task is the owner's, as before.
    }
    for (const row of rows) {
      const questions = asked.get(row.taskChatId)
      const waitsForMain = row.status === "needs_input" && questions !== undefined && questions.owner === 0 && questions.main > 0
      if (row.status === "needs_input" && !waitsForMain && !ownJob.has(row.id)) needsInput.add(row.taskChatId)
      else working.add(row.taskChatId)
      if (row.status === "queued" || row.status === "running") working.add(row.orchestratorChatId)
      if (row.status === "stalled") unfinished.push({ chatId: row.taskChatId, outcome: "stalled" })
    }
    const ended = endedUnfinishedTasks(deps.sqlite())
    // A task the owner dismissed is his decision: it is not held up on the board (auto-archive takes it as usual)
    const dismissed = dismissedTaskIds(ended.map((task) => task.id), deps.sqlite())
    for (const task of ended) if (!dismissed.has(task.id)) unfinished.push({ chatId: task.taskChatId, outcome: task.status })
  } catch (error) {
    console.warn("[kanban] activity: tasks not read:", error)
  }

  // A chat that waits for an answer is not «in progress» too.
  for (const id of needsInput) working.delete(id)
  return { working: [...working], needsInput: [...needsInput], ...(unfinished.length ? { unfinished } : {}) }
}
