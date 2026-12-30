import { ensureTaskArtifactsDir } from "../project-workspace/artifacts"
import type BetterSqlite from "better-sqlite3"
import { and, asc, desc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm"
import {
  chats,
  getDatabase,
  projects,
  projectTasks,
  subChats,
  type ProjectTaskStatus,
} from "../db"
import {
  isAgentProviderId,
  type AgentProviderId,
} from "../../../shared/provider-policy"
import { designTaskStatusChanged } from "../design/task-lifecycle"
import { internalServiceProjectIds } from "../project-visibility"
import { parseModelId } from "./model-catalog"
import { withRunEngine } from "../runs/sub-chat-engine"
import {
  createWorkspaceChat,
  broadcastWorkspaceChanged,
} from "../workspace-creation"
import {
  deterministicTaskChatId,
  findScopeOverlaps,
  normalizeScopePath,
  renderTaskBrief,
} from "./brief"
import {
  ACTIVE_TASK_STATUSES,
  CHAT_KIND_PROJECT,
  isProjectTaskProvider,
  type ProjectTaskProvider,
  taskBriefSchema,
  taskReportSchema,
  type ProjectTaskView,
  type TaskBrief,
  type TaskDependency,
  type TaskReport,
} from "./types"
import { subChatColumns, transcriptsSync } from "../transcripts/store"

type Database = ReturnType<typeof getDatabase>
type TaskRow = typeof projectTasks.$inferSelect
type ChatRow = typeof chats.$inferSelect
type SubChatRow = typeof subChats.$inferSelect

export class ProjectTaskConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ProjectTaskConflictError"
  }
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function parseDependsOn(raw: string | null | undefined): TaskDependency[] {
  const parsed = parseJson<unknown>(raw, [])
  if (!Array.isArray(parsed)) return []
  return parsed.flatMap((item): TaskDependency[] =>
    item && typeof item === "object" && typeof (item as any).taskId === "string"
      ? [{ taskId: (item as any).taskId, ...((item as any).implicit ? { implicit: true } : {}) }]
      : [])
}

function ms(value: Date | null | undefined): number | null {
  return value instanceof Date ? value.getTime() : null
}

export function toTaskView(
  row: TaskRow,
  chat?: Pick<ChatRow, "branch" | "worktreePath"> | null,
): ProjectTaskView {
  const brief = taskBriefSchema.safeParse(parseJson(row.brief, {}))
  const report = row.report
    ? taskReportSchema.safeParse(parseJson(row.report, null))
    : null
  return {
    id: row.id,
    projectId: row.projectId,
    orchestratorChatId: row.orchestratorChatId,
    taskChatId: row.taskChatId,
    taskSubChatId: row.taskSubChatId,
    title: row.title,
    brief: brief.success ? brief.data : { objective: row.title, inputFiles: [], constraints: [], successCriteria: [] },
    scopePaths: parseJson<string[]>(row.scopePaths, []),
    dependsOn: parseDependsOn(row.dependsOn),
    provider: isProjectTaskProvider(row.provider) ? row.provider : "claude-code",
    model: row.model,
    agentId: row.agentId ?? null,
    effort: row.effort ?? null,
    mode: row.mode === "plan" ? "plan" : "agent",
    status: row.status as ProjectTaskStatus,
    report: report?.success ? report.data : null,
    lastError: row.lastError,
    revision: row.revision,
    createdAt: ms(row.createdAt) ?? 0,
    updatedAt: ms(row.updatedAt) ?? 0,
    startedAt: ms(row.startedAt),
    finishedAt: ms(row.finishedAt),
    lastActivityAt: ms(row.lastActivityAt),
    ...(chat ? { branch: chat.branch, worktreePath: chat.worktreePath } : {}),
  }
}

export function getProjectChat(
  chatId: string,
  db: Database = getDatabase(),
): ChatRow | null {
  const row = db.select().from(chats).where(eq(chats.id, chatId)).get()
  return row && row.kind === CHAT_KIND_PROJECT ? row : null
}

export function isProjectChat(chatId: string): boolean {
  try {
    return getProjectChat(chatId) !== null
  } catch {
    return false
  }
}

export function findActiveProjectChat(
  projectId: string,
  db: Database = getDatabase(),
): ChatRow | null {
  return (
    db
      .select()
      .from(chats)
      .where(
        and(
          eq(chats.projectId, projectId),
          eq(chats.kind, CHAT_KIND_PROJECT),
          isNull(chats.archivedAt),
        ),
      )
      .get() ?? null
  )
}

/** A main chat's sub-chat without its transcript (tens of megabytes, read by none of the callers). */
export type OrchestratorSubChat = Omit<SubChatRow, "messages">

export function getOrchestratorSubChat(
  projectChatId: string,
  db: Database = getDatabase(),
): OrchestratorSubChat | null {
  const row = db
    .select(subChatColumns.withoutTranscript)
    .from(subChats)
    .where(eq(subChats.chatId, projectChatId))
    .orderBy(asc(subChats.createdAt))
    .get()
  // The engine its turns really ran on (older rows kept the creation default).
  return row ? withRunEngine(row, db) : null
}

/**
 * Return the project's single active project chat, creating it (with one
 * sub-chat) on first use. The partial unique index makes concurrent calls
 * converge on one row.
 */
export function ensureProjectChat(
  projectId: string,
  engine?: { provider?: AgentProviderId; model?: string | null },
  db: Database = getDatabase(),
): { chat: ChatRow; subChat: OrchestratorSubChat; created: boolean } {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get()
  if (!project) throw new Error("Project not found")
  if (internalServiceProjectIds(db, [project]).has(projectId)) {
    throw new Error("Internal service projects are available through the main chat or Spaces, not project orchestration")
  }

  const existing = findActiveProjectChat(projectId, db)
  if (existing) {
    let subChat = getOrchestratorSubChat(existing.id, db)
    if (!subChat) {
      subChat = transcriptsSync().create({ chatId: existing.id, mode: "agent" })
    }
    // Opening a project passes the Settings default: it only fills an empty
    // engine. A main chat keeps the one it runs on (recorded on every turn).
    if (engine?.provider && !subChat.provider) {
      subChat = db
        .update(subChats)
        .set({ provider: engine.provider, model: engine.model ?? null })
        .where(eq(subChats.id, subChat.id))
        .returning(subChatColumns.withoutTranscript)
        .get()
    }
    return { chat: existing, subChat, created: false }
  }

  try {
    let chat!: ChatRow
    let subChat!: OrchestratorSubChat
    db.transaction((tx) => {
      chat = tx
        .insert(chats)
        .values({
          name: project.name,
          projectId,
          kind: CHAT_KIND_PROJECT,
          worktreePath: project.path,
        })
        .returning()
        .get()
      subChat = transcriptsSync().create({
        chatId: chat.id,
        name: "Main chat",
        mode: "agent",
        provider: engine?.provider ?? null,
        model: engine?.model ?? null,
      }, tx)
    })
    return { chat, subChat, created: true }
  } catch (error) {
    // Lost a race against another creator: return the winner.
    const winner = findActiveProjectChat(projectId, db)
    if (!winner) throw error
    return ensureProjectChat(projectId, engine, db)
  }
}

export function setOrchestratorEngine(
  projectChatId: string,
  engine: { provider: AgentProviderId; model?: string | null },
  db: Database = getDatabase(),
): void {
  const subChat = getOrchestratorSubChat(projectChatId, db)
  if (!subChat) return
  db.update(subChats)
    .set({ provider: engine.provider, model: engine.model ?? null })
    .where(eq(subChats.id, subChat.id))
    .run()
}

/**
 * The engine the task's next turn runs on: its task sub-chat's provider/model
 * (what the runner reads), falling back to the task row.
 */
export function getSubChatEngine(
  task: Pick<ProjectTaskView, "taskSubChatId" | "provider" | "model">,
  db: Database = getDatabase(),
): { provider: ProjectTaskProvider; model: string | null } {
  const row = task.taskSubChatId
    ? db.select({ provider: subChats.provider, model: subChats.model }).from(subChats)
        .where(eq(subChats.id, task.taskSubChatId)).get()
    : undefined
  if (row && isProjectTaskProvider(row.provider)) return { provider: row.provider, model: row.model ?? task.model ?? null }
  return { provider: task.provider, model: task.model ?? null }
}

/**
 * The task's effort after an engine switch, so a level never outlives the
 * engine it was chosen for: the same engine keeps it; Codex-style ids carry it
 * as the suffix (`gpt-6-luna[low]` → low); a Claude level stays across Claude
 * models; any other switch (another provider, a model without a level) clears it.
 */
export function effortAfterEngineSwitch(
  previous: { provider: string; model: string | null; effort: string | null },
  next: { provider: string; model: string | null },
): string | null {
  // Nothing changed: a fanned-out «Ультракод» on a `[high]` id stays `ultra`, not `high`.
  if (previous.provider === next.provider && previous.model === next.model) return previous.effort
  if (next.provider === "claude-code") {
    return previous.provider === "claude-code" ? previous.effort : null
  }
  if (next.model && !next.model.includes("=")) {
    const { effort } = parseModelId(next.model)
    if (effort) return effort
  }
  return previous.provider === next.provider && previous.model === next.model ? previous.effort : null
}

/**
 * Move a task to another engine: the next turn (runner or `sendToTask`) runs
 * with this provider/model. Updates the task row and its task sub-chat, which
 * is what the runner reads, and the effort (`effortAfterEngineSwitch`).
 * `updatedAt` stays (execution-state reads it as completion evidence).
 */
export async function setTaskEngine(
  taskId: string,
  /** `effort`: a level already checked against the new engine (the main agent's retry); omitted = `effortAfterEngineSwitch`. */
  engine: { provider: ProjectTaskProvider; model?: string | null; effort?: string | null },
  db: Database = getDatabase(),
): Promise<ProjectTaskView> {
  const task = getTask(taskId, db)
  if (!task) throw new Error("Task not found")
  if (!isProjectTaskProvider(engine.provider)) throw new Error(`Unknown provider: ${engine.provider}`)
  if (!isAgentProviderId(engine.provider)) {
    const { resolveCustomAcpAgent } = await import("../custom-acp-agents")
    resolveCustomAcpAgent(engine.provider)
  }
  const model = engine.model ?? null
  const effort = engine.effort !== undefined
    ? engine.effort
    : effortAfterEngineSwitch({ ...getSubChatEngine(task, db), effort: task.effort ?? null }, { provider: engine.provider, model })
  const subChatId = task.taskSubChatId ?? db
    .select({ id: subChats.id })
    .from(subChats)
    .where(eq(subChats.chatId, task.taskChatId))
    .orderBy(asc(subChats.createdAt))
    .get()?.id ?? null
  db.transaction((tx) => {
    tx.update(projectTasks)
      .set({ provider: engine.provider, model, effort })
      .where(eq(projectTasks.id, taskId))
      .run()
    if (subChatId) {
      tx.update(subChats)
        .set({ provider: engine.provider, model })
        .where(eq(subChats.id, subChatId))
        .run()
    }
  })
  return getTask(taskId, db) ?? task
}

export function listTasks(
  orchestratorChatId: string,
  options: { statuses?: ProjectTaskStatus[]; limit?: number } = {},
  db: Database = getDatabase(),
): ProjectTaskView[] {
  const conditions = [eq(projectTasks.orchestratorChatId, orchestratorChatId)]
  if (options.statuses?.length) {
    conditions.push(inArray(projectTasks.status, options.statuses))
  }
  const rows = db
    .select({ task: projectTasks, branch: chats.branch, worktreePath: chats.worktreePath })
    .from(projectTasks)
    .leftJoin(chats, eq(chats.id, projectTasks.taskChatId))
    .where(and(...conditions))
    .orderBy(desc(projectTasks.createdAt))
    .limit(options.limit ?? 200)
    .all()
  return rows.map((row) => toTaskView(row.task, row))
}

export function listTasksByProject(
  projectId: string,
  db: Database = getDatabase(),
): ProjectTaskView[] {
  const rows = db
    .select({ task: projectTasks, branch: chats.branch, worktreePath: chats.worktreePath })
    .from(projectTasks)
    .leftJoin(chats, eq(chats.id, projectTasks.taskChatId))
    .where(eq(projectTasks.projectId, projectId))
    .orderBy(desc(projectTasks.createdAt))
    .all()
  return rows.map((row) => toTaskView(row.task, row))
}

export function listTasksWithStatus(
  statuses: ProjectTaskStatus[],
  db: Database = getDatabase(),
): ProjectTaskView[] {
  return db
    .select()
    .from(projectTasks)
    .where(inArray(projectTasks.status, statuses))
    .orderBy(asc(projectTasks.createdAt))
    .all()
    .map((row) => toTaskView(row))
}

/** The task a project chat already has under an idempotency key (what `createProjectTask` would return as existing). */
export function getTaskByIdempotencyKey(
  orchestratorChatId: string,
  idempotencyKey: string,
  db: Database = getDatabase(),
): ProjectTaskView | null {
  const row = db
    .select({ id: projectTasks.id })
    .from(projectTasks)
    .where(and(eq(projectTasks.orchestratorChatId, orchestratorChatId), eq(projectTasks.idempotencyKey, idempotencyKey)))
    .get()
  return row ? getTask(row.id, db) : null
}

export function getTask(
  taskId: string,
  db: Database = getDatabase(),
): ProjectTaskView | null {
  const row = db
    .select({ task: projectTasks, branch: chats.branch, worktreePath: chats.worktreePath })
    .from(projectTasks)
    .leftJoin(chats, eq(chats.id, projectTasks.taskChatId))
    .where(eq(projectTasks.id, taskId))
    .get()
  return row ? toTaskView(row.task, row) : null
}

export function getTaskByChat(
  taskChatId: string,
  db: Database = getDatabase(),
): ProjectTaskView | null {
  const row = db
    .select({ task: projectTasks, branch: chats.branch, worktreePath: chats.worktreePath })
    .from(projectTasks)
    .leftJoin(chats, eq(chats.id, projectTasks.taskChatId))
    .where(eq(projectTasks.taskChatId, taskChatId))
    .get()
  return row ? toTaskView(row.task, row) : null
}

export type TaskPatch = Partial<{
  status: ProjectTaskStatus
  report: TaskReport | null
  lastError: string | null
  startedAt: Date | null
  finishedAt: Date | null
  lastActivityAt: Date | null
  taskSubChatId: string | null
  /** Replaces the prerequisites (a held task re-pointed, or released from a cancelled one). */
  dependsOn: TaskDependency[]
}>

/** Revision-checked update. Omit expectedRevision for runner-owned writes. */
export function updateTask(
  taskId: string,
  patch: TaskPatch,
  expectedRevision?: number,
  db: Database = getDatabase(),
): ProjectTaskView {
  const values: Record<string, unknown> = {
    updatedAt: new Date(),
    revision: sql`${projectTasks.revision} + 1`,
  }
  if (patch.status !== undefined) values.status = patch.status
  if (patch.report !== undefined) {
    values.report = patch.report ? JSON.stringify(taskReportSchema.parse(patch.report)) : null
  }
  if (patch.lastError !== undefined) values.lastError = patch.lastError
  if (patch.startedAt !== undefined) values.startedAt = patch.startedAt
  if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt
  if (patch.lastActivityAt !== undefined) values.lastActivityAt = patch.lastActivityAt
  if (patch.taskSubChatId !== undefined) values.taskSubChatId = patch.taskSubChatId
  if (patch.dependsOn !== undefined) values.dependsOn = JSON.stringify(patch.dependsOn)
  const conditions = [eq(projectTasks.id, taskId)]
  if (expectedRevision !== undefined) {
    conditions.push(eq(projectTasks.revision, expectedRevision))
  }
  const row = db
    .update(projectTasks)
    .set(values)
    .where(and(...conditions))
    .returning()
    .get()
  if (!row) {
    throw new ProjectTaskConflictError(
      expectedRevision === undefined
        ? "Project task not found"
        : "Project task changed since it was read; reload and retry",
    )
  }
  // The design layer follows task status: a task that ended lets go of its screens, and plan_build's registry keeps the status.
  if (patch.status !== undefined) {
    designTaskStatusChanged({ projectId: row.projectId, taskId: row.id, taskChatId: row.taskChatId, idempotencyKey: row.idempotencyKey ?? "", status: row.status })
  }
  return toTaskView(row)
}

/** Why a new prerequisite list is refused (a cycle, itself, a task of another project), or null when it is fine. */
export function checkDependsOn(taskId: string, orchestratorChatId: string, ids: readonly string[], db: Database = getDatabase()): string | null {
  for (const id of ids) {
    if (id === taskId) return "A task cannot wait for itself."
    const target = getTask(id, db)
    if (!target || target.orchestratorChatId !== orchestratorChatId) return `dependsOn: task ${id} does not exist in this project.`
    if (taskAncestors([id], db).has(taskId)) return `dependsOn: "${target.title}" (${id}) already waits for this task, so that would make a cycle.`
  }
  return null
}

/** Replace a task's prerequisites (the caller validated them with `checkDependsOn`). */
export function setTaskDependsOn(taskId: string, dependsOn: readonly TaskDependency[], db: Database = getDatabase()): ProjectTaskView {
  const row = db.update(projectTasks)
    .set({ dependsOn: JSON.stringify(dependsOn), updatedAt: new Date(), revision: sql`${projectTasks.revision} + 1` })
    .where(eq(projectTasks.id, taskId)).returning().get()
  if (!row) throw new ProjectTaskConflictError("Project task not found")
  return toTaskView(row)
}

/**
 * Status a task takes when the run driving it died with its runtime
 * (server-runtime S14, plan §5.5 rule 3). `needs_input` is the repository's
 * existing needs-attention state. The runner then decides at its start
 * (`resumeTasksParkedByRestart`): a merely interrupted task is queued again,
 * one with a tool call of unknown outcome stays parked until the orchestrator
 * or the user sends a follow-up (`sendToTask`); the main chat is told either way.
 */
export const INTERRUPTED_RUN_TASK_STATUS: ProjectTaskStatus = "needs_input"

/** Tasks in these statuses may have had a turn in flight when the runtime died. */
const INTERRUPTED_RUN_TASK_SOURCE_STATUSES: readonly ProjectTaskStatus[] = [
  "running",
  "stalled",
  "needs_input",
]

/**
 * Park the active task(s) whose chat was driven by an interrupted run: status
 * `needs_input`, `lastError` = the run's reason, revision bumped (the same
 * bookkeeping as `updateTask`). Takes the raw handle so crash recovery can run
 * it inside its own transaction before the domain starts. Returns the task ids.
 */
export function markTasksBlockedByInterruptedRun(
  sqlite: BetterSqlite.Database,
  input: { taskSubChatId: string; taskChatId: string; reason: string; now: number },
): string[] {
  // project_tasks timestamps are `mode: "timestamp"` (seconds).
  const seconds = Math.floor(input.now / 1000)
  const statuses = INTERRUPTED_RUN_TASK_SOURCE_STATUSES.map((status) => `'${status}'`).join(", ")
  const rows = sqlite
    .prepare(
      `UPDATE project_tasks
          SET status = ?, last_error = ?, finished_at = NULL, updated_at = ?, last_activity_at = ?,
              revision = revision + 1
        WHERE status IN (${statuses}) AND (task_sub_chat_id = ? OR task_chat_id = ?)
        RETURNING id`,
    )
    .all(INTERRUPTED_RUN_TASK_STATUS, input.reason, seconds, seconds, input.taskSubChatId, input.taskChatId) as Array<{
    id: string
  }>
  return rows.map((row) => row.id)
}

/** Light-weight activity stamp that does not bump the revision. */
export function touchTaskActivity(
  taskId: string,
  at: Date,
  db: Database = getDatabase(),
): void {
  db.update(projectTasks)
    .set({ lastActivityAt: at })
    .where(eq(projectTasks.id, taskId))
    .run()
}

export interface CreateProjectTaskInput {
  orchestratorChatId: string
  title: string
  brief: TaskBrief
  scopePaths?: string[]
  provider: ProjectTaskProvider
  model?: string | null
  effort?: string | null
  /** The system agent the task runs as (`gora_agents.id`): its persona goes into the task chat's context. */
  agentId?: string | null
  mode?: "plan" | "agent"
  useWorktree?: boolean
  /** Local branch the task worktree starts from (default: the project's default branch). */
  baseBranch?: string
  /** The task branch's own name (validated by the caller); default: generated. */
  branchName?: string
  idempotencyKey: string
  createdBySubChatId?: string | null
  /** Ids of tasks of the same project chat this one waits for (it starts when they are done). */
  dependsOn?: string[]
  /**
   * Order this task after every earlier writing task whose scope paths overlap
   * its own and that is not already ordered before it (default true). The
   * overlap is then an implicit dependency instead of a warning only.
   */
  sequenceOnOverlap?: boolean
}

export interface ScopeOverlap {
  taskId: string
  title: string
  paths: string[]
}

export interface CreateProjectTaskResult {
  task: ProjectTaskView
  created: boolean
  scopeWarnings: ScopeOverlap[]
  /** The overlapping tasks this one was ordered after (a subset of `scopeWarnings`). */
  implicitDependsOn: ScopeOverlap[]
}

/** Every task `ids` wait for, directly or through others (the tasks of one project chat). */
export function taskAncestors(ids: readonly string[], db: Database = getDatabase()): Set<string> {
  const seen = new Set<string>()
  const stack = [...ids]
  while (stack.length) {
    const id = stack.pop()!
    const row = db.select({ dependsOn: projectTasks.dependsOn }).from(projectTasks).where(eq(projectTasks.id, id)).get()
    for (const dependency of parseDependsOn(row?.dependsOn)) {
      if (seen.has(dependency.taskId)) continue
      seen.add(dependency.taskId)
      stack.push(dependency.taskId)
    }
  }
  return seen
}

export async function createProjectTask(
  input: CreateProjectTaskInput,
  dependencies: {
    db?: Database
    createWorkspace?: typeof createWorkspaceChat
  } = {},
): Promise<CreateProjectTaskResult> {
  const db = dependencies.db ?? getDatabase()
  const createWorkspace = dependencies.createWorkspace ?? createWorkspaceChat
  const projectChat = getProjectChat(input.orchestratorChatId, db)
  if (!projectChat) throw new Error("Tasks can only be created from a project chat")

  const existing = db
    .select()
    .from(projectTasks)
    .where(
      and(
        eq(projectTasks.orchestratorChatId, input.orchestratorChatId),
        eq(projectTasks.idempotencyKey, input.idempotencyKey),
      ),
    )
    .get()
  if (existing) {
    return { task: getTask(existing.id, db)!, created: false, scopeWarnings: [], implicitDependsOn: [] }
  }

  const brief = taskBriefSchema.parse(input.brief)
  const scopePaths = [...new Set((input.scopePaths ?? []).map(normalizeScopePath).filter(Boolean))]
  const mode = input.mode ?? "agent"
  const activeTasks = listTasks(input.orchestratorChatId, { statuses: [...ACTIVE_TASK_STATUSES] }, db)
  const scopeWarnings = findScopeOverlaps(scopePaths, activeTasks)

  const explicit = [...new Set(input.dependsOn ?? [])]
  for (const id of explicit) {
    const target = getTask(id, db)
    if (!target || target.orchestratorChatId !== input.orchestratorChatId) {
      throw new Error(`dependsOn: task ${id} does not exist in this project`)
    }
  }
  // Two writing tasks on the same files must not run at once: the later one waits for the earlier
  // (unless an explicit dependency already orders them). Read-only (plan) tasks never conflict.
  const ordered = new Set([...explicit, ...taskAncestors(explicit, db)])
  let implicit: ScopeOverlap[] = []
  if (mode === "agent" && input.sequenceOnOverlap !== false) {
    // A task parked on the owner's answer (needs_input) edits nothing now and may wait for days: nothing is ordered behind it.
    const candidates = scopeWarnings.filter(overlap => {
      const other = activeTasks.find(task => task.id === overlap.taskId)
      return !ordered.has(overlap.taskId) && other?.mode === "agent" && other.status !== "needs_input"
    })
    // One chain is enough: drop an overlap another candidate already waits for.
    const covered = new Set(candidates.flatMap(candidate => [...taskAncestors([candidate.taskId], db)]))
    implicit = candidates.filter(candidate => !covered.has(candidate.taskId))
  }
  const dependsOn: TaskDependency[] = [
    ...explicit.map(taskId => ({ taskId })),
    ...implicit.map(overlap => ({ taskId: overlap.taskId, implicit: true as const })),
  ]

  const taskChatId = deterministicTaskChatId(input.orchestratorChatId, input.idempotencyKey)
  const builtInProvider = isAgentProviderId(input.provider) ? input.provider : null
  if (!builtInProvider) {
    // Custom ACP agent: fail early with a readable reason.
    const { resolveCustomAcpAgent } = await import("../custom-acp-agents")
    resolveCustomAcpAgent(input.provider)
  }
  const workspace = await createWorkspace(
    {
      projectId: projectChat.projectId,
      name: input.title.slice(0, 120),
      ...(builtInProvider ? { provider: builtInProvider } : {}),
      ...(input.model && builtInProvider ? { model: input.model } : {}),
      initialMessage: renderTaskBrief(input.title, brief, scopePaths, ensureTaskArtifactsDir(projectChat.projectId, taskChatId)),
      initialMessageOrigin: { kind: "agent", from: "main chat", status: "info" },
      useWorktree: input.useWorktree ?? true,
      liveBase: true,
      ...(input.baseBranch ? { baseBranch: input.baseBranch, branchType: "local" as const } : {}),
      ...(input.branchName ? { branchName: input.branchName } : {}),
      mode: input.mode ?? "agent",
    },
    {
      actor: "agent",
      engine: "renderer",
      sourceChatId: input.orchestratorChatId,
      workspaceId: taskChatId,
    },
    // Custom agents were checked above; skip the built-in provider gate.
    builtInProvider ? {} : { validateProvider: async () => undefined },
  )
  const taskSubChatId = workspace.subChats[0]?.id ?? null

  const now = new Date()
  const row = db.transaction((tx) => {
    tx.update(chats)
      .set({ parentChatId: input.orchestratorChatId, ...(input.agentId ? { agentId: input.agentId } : {}) })
      .where(eq(chats.id, workspace.id))
      .run()
    if (taskSubChatId) {
      tx.update(subChats)
        .set({ provider: input.provider, model: input.model ?? null, name: input.title.slice(0, 120) })
        .where(eq(subChats.id, taskSubChatId))
        .run()
    }
    return tx
      .insert(projectTasks)
      .values({
        projectId: projectChat.projectId,
        orchestratorChatId: input.orchestratorChatId,
        taskChatId: workspace.id,
        taskSubChatId,
        title: input.title.slice(0, 200),
        brief: JSON.stringify(brief),
        scopePaths: JSON.stringify(scopePaths),
        provider: input.provider,
        model: input.model ?? null,
        effort: input.effort ?? null,
        agentId: input.agentId ?? null,
        dependsOn: JSON.stringify(dependsOn),
        mode,
        status: "queued",
        createdBySubChatId: input.createdBySubChatId ?? null,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning()
      .get()
  })
  const task = row
    ? getTask(row.id, db)!
    : getTaskByChat(workspace.id, db)
  if (!task) throw new Error("Project task insert failed")

  broadcastWorkspaceChanged({
    action: "created",
    workspaceId: workspace.id,
    projectId: projectChat.projectId,
    at: Date.now(),
  })
  return { task, created: Boolean(row), scopeWarnings, implicitDependsOn: implicit }
}

/** Main chat id for a project; null for internal projects / missing project. */
export function resolveMainChatId(projectId: string, db: Database = getDatabase()): string | null {
  try {
    return ensureProjectChat(projectId, undefined, db).chat.id
  } catch {
    return null
  }
}
