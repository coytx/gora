import { activeServiceJobSubChats } from "../../service-jobs"
import { activeStudioAgentSubChats } from "../../studio/agent-live"
import { observable } from "@trpc/server/observable"
import { and, eq, isNull } from "drizzle-orm"
import { z } from "zod"
import { chats, getDatabase, projects, projectTasks } from "../../db"
import { AGENT_PROVIDER_IDS } from "../../../../shared/provider-policy"
import {
  CHAT_KIND_PROJECT,
  ensureProjectChat,
  getProjectToolRole,
  getTaskByChat,
  listTasks,
  projectOrchestratorEvents,
  projectTaskRunner,
  setOrchestratorEngine,
  type ProjectOrchestratorEvent,
} from "../../project-orchestrator"
import { defaultSteerDelivery } from "../../project-orchestrator/steering"
import { publicProcedure, router } from "../index"
import { assertChatVisible, canSeeChat, canSeeProject, filterByProject, internalServiceProjectIds, projectIdOfChat, viewerOf } from "../../project-visibility"
import { getRuntime } from "../../../runtime"
import { RUN_STATUS_CHANGED_CHANNEL, type RunStatusChangedPayload } from "../../../../shared/run-status-events"
import { getOrchestratorSubChat, getTask, toTaskView } from "../../project-orchestrator/repository"
import { isProjectTaskProvider } from "../../project-orchestrator/types"
import { ownerEngineWarnings } from "../../project-orchestrator/engine-gate"
import { findTaskForRun, getTaskExecutionView, getTaskExecutionViews } from "../../project-orchestrator/execution-view"
import { resolveChatAttention } from "../../project-orchestrator/chat-attention"
import { defaultCatalogLoader, checkModelAgainstCatalog } from "../../project-orchestrator/model-catalog"
import { getSubChatEngine } from "../../project-orchestrator/repository"
import {
  getProjectTaskLimit,
  getProviderTaskCaps,
  setProviderTaskCap,
  PROJECT_TASK_LIMIT_DEFAULT,
  PROJECT_TASK_LIMIT_MAX,
  PROJECT_TASK_LIMIT_MIN,
  setProjectTaskLimit,
} from "../../project-orchestrator/concurrency"
import { selectTaskSummaries, toMobileTask, toOverviewTask, toSlimOverviewTask } from "../../project-orchestrator/task-summary"
import { questionBroker } from "../../project-orchestrator/question-broker"
import { buildOwnerQuestionBrief } from "../../../../shared/owner-question"
import { getQuestion, listOwnerWaitingQuestions, listQuestions, UNANSWERED_STATES, type TaskQuestion } from "../../project-orchestrator/question-store"
import {
  clearQuestionRouting, getOwnQuestionPolicy, type QuestionRouting, getQuestionDeadlineMinutes, getQuestionRouting, isQuestionRouting,
  MAX_QUESTION_DEADLINE_MINUTES, MIN_QUESTION_DEADLINE_MINUTES, setQuestionDeadlineMinutes, setQuestionRouting,
} from "../../project-orchestrator/question-risk"
import { loadTaskLiveSteps } from "../../project-orchestrator/live-steps"
import { TRPCError } from "@trpc/server"

const providerSchema = z.enum(AGENT_PROVIDER_IDS)
/** Built-in providers plus custom ACP agents (`acp:<id>`). */
const taskProviderSchema = z.string().refine(isProjectTaskProvider, "Unknown provider")

export const projectOrchestratorRouter = router({
  /** Projects with their project chat id and task counts (sidebar). */
  overview: publicProcedure
    // `slim: true` (Gora Mobile): lighter task rows, same projects and fields (see toSlimOverviewTask). The default shape is unchanged.
    .input(z.object({ slim: z.boolean().optional() }).optional())
    .query(({ ctx, input }) => {
    const db = getDatabase()
    const viewer = viewerOf(ctx)
    const rows = filterByProject(viewer, db.select().from(projects).all(), project => project.id, db)
    const internal = internalServiceProjectIds(db, rows)
    const allProjects = rows.filter(project => !internal.has(project.id))
    const projectChats = db
      .select({ id: chats.id, projectId: chats.projectId, updatedAt: chats.updatedAt })
      .from(chats)
      .where(and(eq(chats.kind, CHAT_KIND_PROJECT), isNull(chats.archivedAt)))
      .all()
    // Views cost a lineage query: only the tasks of the projects listed below get one.
    const listed = new Set(allProjects.map(project => project.id))
    const tasks = getTaskExecutionViews(db.select().from(projectTasks).all().filter(row => listed.has(row.projectId)).map(row => toTaskView(row)))
      .map((task) => (input?.slim ? toSlimOverviewTask(task) : toOverviewTask(task)))
    return allProjects.map((project) => ({
      id: project.id,
      name: project.name,
      path: project.path,
      // Owner-only data: a non-owner never receives a private project, so every row it sees is normal.
      visibility: viewer.owner ? project.visibility : "normal",
      iconAssetId: project.iconAssetId ?? null,
      iconPath: project.iconPath ?? null,
      updatedAt: project.updatedAt ?? null,
      projectChatId: projectChats.find((c) => c.projectId === project.id)?.id ?? null,
      tasks: tasks.filter((t) => t.projectId === project.id),
    }))
  }),

  /** Open (or create) the project chat; remembers the orchestrator's engine. */
  ensure: publicProcedure
    .input(
      z.object({
        projectId: z.string(),
        provider: providerSchema.optional(),
        model: z.string().optional().nullable(),
      }),
    )
    .mutation(({ input }) => {
      const { chat, subChat, created } = ensureProjectChat(
        input.projectId,
        input.provider ? { provider: input.provider, model: input.model ?? null } : undefined,
      )
      return { chatId: chat.id, subChatId: subChat.id, created }
    }),

  setEngine: publicProcedure
    .input(z.object({ chatId: z.string(), provider: providerSchema, model: z.string().optional().nullable() }))
    .mutation(({ input }) => {
      setOrchestratorEngine(input.chatId, { provider: input.provider, model: input.model ?? null })
      return { ok: true }
    }),

  tasks: publicProcedure
    // `slim: true` (Gora Mobile): every task, but as the light row (see toMobileTask); the full row is `taskDetail`.
    .input(z.object({ chatId: z.string(), slim: z.boolean().optional() }))
    .query(({ input }) => {
      const views = getTaskExecutionViews(listTasks(input.chatId, { limit: -1 }))
      return input.slim ? views.map(toMobileTask) : views
    }),

  /**
   * The light list of the «Фоновые задачи» panel: every unfinished task of the chat plus the newest
   * finished ones, report bodies cut to their summary. `tasks` (all rows, full) stays for old clients.
   */
  tasksSummary: publicProcedure
    .input(z.object({ chatId: z.string(), finishedLimit: z.number().int().min(0).max(100).default(20) }))
    .query(({ input }) =>
      selectTaskSummaries(getTaskExecutionViews(listTasks(input.chatId, { limit: -1 })), input.finishedLimit)),

  /** One task in full (brief, report, previous report): fetched only for the task a view has open. */
  taskDetail: publicProcedure
    .input(z.object({ taskId: z.string() }))
    .query(({ input }) => {
      const task = getTask(input.taskId)
      return task ? getTaskExecutionView(task) : null
    }),

  /**
   * The questions task agents ask, for the task chat's card and the project view: what waits (`open`/`escalated`/`orphaned`,
   * `routedTo` says whether the main agent or the owner is asked) and, with `history`, the last decisions.
   * Give a project chat or one task.
   */
  questions: publicProcedure
    .input(z.object({ chatId: z.string().optional(), taskId: z.string().optional(), history: z.boolean().optional() }))
    .query(({ input, ctx }) => {
      const task = input.taskId ? getTask(input.taskId) : null
      const chatId = input.chatId ?? task?.orchestratorChatId
      if (!chatId) return []
      assertChatVisible(viewerOf(ctx), chatId)
      const rows = listQuestions({
        orchestratorChatId: chatId, ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.history ? {} : { states: UNANSWERED_STATES }), limit: input.history ? 50 : 200,
      })
      return rows.map((question: TaskQuestion) => ({ ...question, taskTitle: question.taskId ? getTask(question.taskId)?.title ?? null : null }))
    }),

  /**
   * The questions that wait for the owner, answerable from a card: in a project's main chat (give `chatId`) and on the task
   * board (no `chatId`: every project the viewer can see). Task agents never appear here by themselves: only the main agent's
   * ask_owner (and a question stored under the old rules) puts a question to the owner.
   */
  ownerQuestions: publicProcedure
    .input(z.object({ chatId: z.string().optional() }).optional())
    .query(({ input, ctx }) => {
      const viewer = viewerOf(ctx)
      if (input?.chatId) assertChatVisible(viewer, input.chatId)
      const db = getDatabase()
      const names = new Map(db.select({ id: projects.id, name: projects.name }).from(projects).all().map((project) => [project.id, project.name]))
      return listOwnerWaitingQuestions()
        .filter((question) => (input?.chatId ? question.orchestratorChatId === input.chatId : canSeeChat(viewer, question.orchestratorChatId, db)))
        .sort((a, b) => a.createdAt - b.createdAt)
        .flatMap((question) => {
          // A question of the main agent itself has no task: it shows under the project's main chat and engine.
          const task = question.taskId ? getTask(question.taskId) : null
          const main = question.taskId === null ? getOrchestratorSubChat(question.orchestratorChatId) : null
          const brief = buildOwnerQuestionBrief({
            id: question.id, questionsJson: JSON.stringify(question.questions), ownerQuestionJson: question.ownerQuestion ? JSON.stringify(question.ownerQuestion) : null,
            source: question.source, createdAt: question.createdAt, defaultAnswer: question.defaultAnswer,
          })
          if ((!task && !main) || !brief) return []
          return [{
            ...brief,
            taskId: task?.id ?? "", taskTitle: task?.title ?? "", provider: task?.provider ?? main?.provider ?? "claude-code", model: task?.model ?? main?.model ?? null,
            projectId: question.projectId, projectName: names.get(question.projectId) ?? null,
            orchestratorChatId: question.orchestratorChatId, taskChatId: task?.taskChatId ?? question.orchestratorChatId,
            askedAt: question.escalatedAt ?? question.createdAt,
          }]
        })
    }),

  /**
   * The owner answers a question from its card, the project view or the phone. The first answer wins (the main agent's
   * `answer` and the engine's own card are the other ways in). An agent cannot answer for the owner.
   */
  answerQuestion: publicProcedure
    .input(z.object({
      questionId: z.string(),
      text: z.string().max(8_000).optional(),
      answers: z.record(z.string(), z.string()).optional(),
      rationale: z.string().max(2_000).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.identity.kind === "internal" || ctx.identity.kind === "agent") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner answers the owner's questions; agents use project_tasks action=answer." })
      }
      const question = getQuestion(input.questionId)
      if (!question) throw new TRPCError({ code: "NOT_FOUND", message: "Question not found" })
      assertChatVisible(viewerOf(ctx), question.orchestratorChatId)
      return questionBroker.answer({ questionId: input.questionId, by: "owner", text: input.text, answers: input.answers, rationale: input.rationale ?? "answered by the owner" })
    }),

  /** Who is asked first when a task agent has a question: the main agent (default) or always the owner. */
  questionRouting: publicProcedure
    .input(z.object({ chatId: z.string().optional() }).optional())
    .query(({ input }) => ({
      routing: getQuestionRouting(input?.chatId),
      global: getQuestionRouting(),
      deadlineMinutes: getQuestionDeadlineMinutes(input?.chatId),
      globalDeadlineMinutes: getQuestionDeadlineMinutes(),
      // What the project set itself; null means it follows the global setting.
      own: input?.chatId ? getOwnQuestionPolicy(input.chatId) : null,
      limits: { min: MIN_QUESTION_DEADLINE_MINUTES, max: MAX_QUESTION_DEADLINE_MINUTES },
    })),

  /** The owner's choice; for one project (`chatId` of its project chat) or for all projects. */
  setQuestionRouting: publicProcedure
    .input(z.object({
      // "inherit" (a project only) drops the project's own choice.
      routing: z.string().refine((value) => isQuestionRouting(value) || value === "inherit", "Unknown routing").optional(),
      // Minutes the main agent has before a question goes to the owner; null (a project only) follows the global value.
      deadlineMinutes: z.number().int().min(MIN_QUESTION_DEADLINE_MINUTES).max(MAX_QUESTION_DEADLINE_MINUTES).nullable().optional(),
      chatId: z.string().optional(),
    }).refine((value) => value.routing !== undefined || value.deadlineMinutes !== undefined, "Nothing to change"))
    .mutation(({ input, ctx }) => {
      if (ctx.identity.kind === "internal" || ctx.identity.kind === "agent") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner's Settings action may change who is asked first." })
      }
      if (input.routing === "inherit") {
        if (!input.chatId) throw new TRPCError({ code: "BAD_REQUEST", message: "Only a project can follow the global setting" })
        clearQuestionRouting(input.chatId)
      } else if (input.routing !== undefined) setQuestionRouting(input.routing as QuestionRouting, input.chatId)
      if (input.deadlineMinutes === null && !input.chatId) throw new TRPCError({ code: "BAD_REQUEST", message: "Only a project can follow the global setting" })
      if (input.deadlineMinutes !== undefined) setQuestionDeadlineMinutes(input.deadlineMinutes, input.chatId)
      return { routing: getQuestionRouting(input.chatId), deadlineMinutes: getQuestionDeadlineMinutes(input.chatId) }
    }),

  /** «Параллельных задач в проекте» (Settings → AI → Behavior): how many tasks of a project run at once. */
  concurrency: publicProcedure.query(() => ({
    limit: getProjectTaskLimit(),
    default: PROJECT_TASK_LIMIT_DEFAULT,
    min: PROJECT_TASK_LIMIT_MIN,
    max: PROJECT_TASK_LIMIT_MAX,
  })),

  /** The owner's choice of that limit; it applies to the next scheduling pass of every project. */
  setConcurrency: publicProcedure
    .input(z.object({ limit: z.number().int().min(PROJECT_TASK_LIMIT_MIN).max(PROJECT_TASK_LIMIT_MAX) }))
    .mutation(async ({ input, ctx }) => {
      // An agent must not widen (or narrow) its own parallelism: only the owner's Settings action may.
      if (ctx.identity.kind === "internal" || ctx.identity.kind === "agent") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner's Settings action may change how many tasks run at once." })
      }
      const limit = setProjectTaskLimit(input.limit)
      // Tasks queued for a slot start now if the new limit has room.
      projectTaskRunner.enqueueQueued()
      return { limit }
    }),

  /** «Задач на провайдера»: the owner's per-provider caps (absent provider = the built-in rule). */
  providerCaps: publicProcedure.query(() => ({ caps: getProviderTaskCaps(), min: PROJECT_TASK_LIMIT_MIN, max: PROJECT_TASK_LIMIT_MAX })),

  /** Set (a number) or clear (null) how many tasks of one provider run at once. Owner only. */
  setProviderCap: publicProcedure
    .input(z.object({ provider: z.string().min(1).max(200), cap: z.number().int().min(PROJECT_TASK_LIMIT_MIN).max(PROJECT_TASK_LIMIT_MAX).nullable() }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.identity.kind === "internal" || ctx.identity.kind === "agent") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner's Settings action may change how many tasks run on a provider." })
      }
      const caps = setProviderTaskCap(input.provider, input.cap)
      projectTaskRunner.enqueueQueued()
      return { caps }
    }),

  /**
   * What a task is doing right now, from the events of its current run: the tool calls (with short targets), the one
   * in flight, when anything last happened. The «Фоновые задачи» panel reads it while the run is live, because the
   * saved messages only hold finished turns.
   */
  taskLiveSteps: publicProcedure
    .input(z.object({ taskId: z.string() }))
    .query(({ input }) => loadTaskLiveSteps(input.taskId)),

  /** Why a queued task has not started and its place in line (the task strip). */
  queueInfo: publicProcedure
    .input(z.object({ taskId: z.string() }))
    .query(({ input }) => projectTaskRunner.queueInfo(input.taskId)),

  /** "orchestrator" for project chats, "task" for task chats, else null. */
  chatRole: publicProcedure
    .input(z.object({ chatId: z.string() }))
    .query(({ input }) => getProjectToolRole(input.chatId)),

  taskForChat: publicProcedure
    // `slim: true` (Gora Mobile): the light row (see toMobileTask), the full one is `taskDetail`.
    .input(z.object({ chatId: z.string(), slim: z.boolean().optional() }))
    .query(({ input }) => {
      const task = getTaskByChat(input.chatId)
      if (!task) return null
      const view = getTaskExecutionView(task)
      return input.slim ? toMobileTask(view) : view
    }),

  /** `taskForChat` for many chats in one call (every mounted composer asks): chat id -> task or null. */
  taskForChats: publicProcedure
    .input(z.object({ chatIds: z.array(z.string()).max(200), slim: z.boolean().optional() }))
    .query(({ input }) => {
      const out: Record<string, ReturnType<typeof getTaskExecutionView> | ReturnType<typeof toMobileTask> | null> = {}
      const tasks = [...new Set(input.chatIds)].flatMap((chatId) => {
        const task = getTaskByChat(chatId)
        if (!task) out[chatId] = null
        return task ? [{ chatId, task }] : []
      })
      const views = getTaskExecutionViews(tasks.map((entry) => entry.task))
      tasks.forEach((entry, index) => { const view = views[index]; out[entry.chatId] = view ? (input.slim ? toMobileTask(view) : view) : null })
      return out
    }),

  /**
   * Move a task chat to another engine; its next turn uses it. The model is
   * checked against the provider's catalog: a dead one is replaced by the
   * closest available model and `modelSubstitution` says so.
   */
  setTaskEngine: publicProcedure
    .input(z.object({ taskId: z.string(), provider: taskProviderSchema, model: z.string().optional().nullable() }))
    .mutation(async ({ input }) => {
      // The owner named this engine: a model the catalog lacks is refused with the valid ones, never swapped for a similar one.
      const modelSubstitution = await projectTaskRunner.ensureTaskModel(input.taskId, { provider: input.provider, model: input.model ?? null }, { strict: true })
      const task = getTask(input.taskId)
      if (!task) throw new Error("Task not found")
      // The owner's own choice is never refused by the routing policy; what it would have said is returned.
      const warnings = await ownerEngineWarnings(task.projectId ?? null, { provider: input.provider, model: input.model ?? null })
      return { ...task, ...(modelSubstitution ? { modelSubstitution } : {}), ...(warnings.length ? { warnings } : {}) }
    }),

  /**
   * Models a task can run on (the «Повторить» picker): the provider's current
   * catalog, whether the task's model is still in it, and the suggested model
   * (the task's own, or the closest available one when it is gone).
   */
  taskModels: publicProcedure
    .input(z.object({ taskId: z.string(), provider: taskProviderSchema.optional() }))
    .query(async ({ input }) => {
      const task = getTask(input.taskId)
      if (!task) throw new Error("Task not found")
      const engine = getSubChatEngine(task)
      const provider = input.provider ?? engine.provider
      const model = input.provider && input.provider !== engine.provider ? null : engine.model
      let entry
      try {
        entry = (await defaultCatalogLoader({ provider })).providers.find(item => item.id === provider)
      } catch {
        entry = undefined
      }
      const check = checkModelAgainstCatalog(model, entry)
      return {
        provider,
        model,
        /** true/false when the catalog answered; null when it could not be read. */
        modelAvailable: check.status === "ok" ? (model ? true : null) : check.status === "unchecked" ? null : false,
        suggestedModel: check.status === "substituted" ? check.model : check.model ?? entry?.defaultModelId ?? null,
        defaultModel: entry?.defaultModelId ?? null,
        models: entry?.models.map(item => item.id) ?? [],
        catalogAvailable: Boolean(entry && entry.available && entry.modelSource !== "unavailable"),
      }
    }),

  /** «Повторить»: re-run a failed or parked task, optionally on another engine/model. */
  retryTask: publicProcedure
    .input(z.object({ taskId: z.string(), provider: taskProviderSchema.optional(), model: z.string().optional().nullable() }))
    .mutation(({ input }) => {
      const task = getTask(input.taskId)
      if (!task) throw new Error("Task not found")
      const engine = input.provider || input.model !== undefined
        ? { provider: input.provider ?? getSubChatEngine(task).provider, model: input.model ?? null }
        : undefined
      return projectTaskRunner.retryTask(input.taskId, engine)
    }),

  /** «Скрыть»: dismiss a task (stored final; hidden from active lists and counters). */
  dismissTask: publicProcedure
    .input(z.object({ taskId: z.string() }))
    .mutation(({ input }) => projectTaskRunner.dismissTask(input.taskId)),

  /** «Отметить решённым» on a task that needs input: it becomes done. */
  resolveTask: publicProcedure
    .input(z.object({ taskId: z.string() }))
    .mutation(({ input }) => projectTaskRunner.resolveTask(input.taskId)),

  /**
   * «Отметить решённым» on a chat's needs-input state: plan approvals of the
   * chat are cleared (until a newer assistant turn), and its parked task, if
   * any, is resolved. For a project's Main chat the same applies to its child
   * chats and to every task waiting for input.
   */
  resolveChatAttention: publicProcedure
    .input(z.object({ chatId: z.string() }))
    .mutation(async ({ input }) => {
      const role = getProjectToolRole(input.chatId)
      const subChatIds = resolveChatAttention(input.chatId, { includeChildren: role === "orchestrator" })
      const candidates = role === "orchestrator"
        ? getTaskExecutionViews(listTasks(input.chatId, { limit: -1 }))
        : (() => { const task = getTaskByChat(input.chatId); return task ? [getTaskExecutionView(task)] : [] })()
      const taskIds: string[] = []
      for (const task of candidates) {
        if (task.attention?.kind !== "needs_input") continue
        await projectTaskRunner.resolveTask(task.id)
        taskIds.push(task.id)
      }
      return { subChatIds, taskIds }
    }),

  /** Follow-up into a task chat; `provider` (+ `model`) switches its engine first. */
  sendToTask: publicProcedure
    .input(z.object({
      taskId: z.string(),
      message: z.string().min(1).max(20_000),
      provider: taskProviderSchema.optional(),
      model: z.string().optional().nullable(),
      delivery: z.enum(["interrupt", "after_turn"]).optional(),
    }))
    .mutation(async ({ input }) => {
      const task = getTask(input.taskId)
      const busy = Boolean(task && getTaskExecutionView(task).execution.activeRunIds.length > 0)
      let modelSubstitution = null
      let warnings: string[] = []
      if (input.provider) {
        // Refuse before switching: a busy task keeps its engine.
        if (busy) {
          throw new Error("The task is still running; wait for its update or cancel it first")
        }
        modelSubstitution = await projectTaskRunner.ensureTaskModel(input.taskId, { provider: input.provider, model: input.model ?? null }, { strict: true })
        warnings = await ownerEngineWarnings(task?.projectId ?? null, { provider: input.provider, model: input.model ?? null })
      } else if (task && !busy && task.status !== "cancelled") {
        // The next turn would start on this model: swap a dead one now so the response can say so.
        modelSubstitution = await projectTaskRunner.ensureTaskModel(input.taskId)
      }
      const sent = await projectTaskRunner.sendToTask(input.taskId, input.message, input.delivery ?? defaultSteerDelivery(input.taskId))
      return { ...sent, ...(modelSubstitution ? { modelSubstitution } : {}), ...(warnings.length ? { warnings } : {}) }
    }),

  cancelTask: publicProcedure
    .input(z.object({ taskId: z.string() }))
    .mutation(({ input }) => projectTaskRunner.cancelTask(input.taskId, "owner")),

  /** Stop-all for a project chat: cancels every active task and auto-react. */
  cancelAll: publicProcedure
    .input(z.object({ chatId: z.string() }))
    .mutation(async ({ input }) => ({ cancelled: await projectTaskRunner.cancelProject(input.chatId, "owner") })),

  /**
   * Deploy drain (project-orchestrator/drain.ts): running tasks save their work and stop, new turns and auto-starts are
   * held, questions stay open. Poll `drainStatus` until `idle`, then recreate the server; `drainEnd` abandons it.
   */
  drainStatus: publicProcedure
    .input(z.object({ ignoreRuns: z.array(z.string()).max(50).optional() }).optional())
    .query(({ input }) => projectTaskRunner.drainStatus({ ignoreRuns: input?.ignoreRuns })),

  drainStart: publicProcedure
    .input(z.object({ reason: z.string().max(200).optional(), ttlSeconds: z.number().int().min(30).max(7200).optional() }).optional())
    .mutation(({ input }) => {
      projectTaskRunner.startDrain({ reason: input?.reason ?? null, ttlMs: input?.ttlSeconds ? input.ttlSeconds * 1000 : undefined })
      return projectTaskRunner.drainStatus()
    }),

  drainEnd: publicProcedure.mutation(() => {
    const result = projectTaskRunner.endDrain()
    return { ...result, status: projectTaskRunner.drainStatus() }
  }),

  headlessRuns: publicProcedure.query(({ ctx }) => {
    const viewer = viewerOf(ctx)
    // Service jobs and agents' Студия jobs write their note into the chat: open clients mirror that transcript like a headless turn's
    return [...projectTaskRunner.activeHeadlessSubChats(), ...activeServiceJobSubChats(), ...activeStudioAgentSubChats()].filter((run) => canSeeChat(viewer, run.chatId))
  }),

  onEvent: publicProcedure.subscription(({ ctx }) =>
    observable<ProjectOrchestratorEvent>((emit) => {
      // Read per event: an owner device that unlocks (or locks) the private projects changes what it may see mid-stream
      // Events of a private project are for the owner only: the project id (or its chat) decides.
      const visible = (event: ProjectOrchestratorEvent): boolean => {
        const viewer = viewerOf(ctx)
        if (viewer.owner) return true
        try {
          const e = event as { projectId?: string; chatId?: string; orchestratorChatId?: string }
          if (e.projectId && !canSeeProject(viewer, e.projectId)) return false
          const chatId = e.chatId ?? e.orchestratorChatId
          if (chatId && !canSeeChat(viewer, chatId)) return false
          return true
        } catch {
          return false
        }
      }
      const listener = (event: ProjectOrchestratorEvent) => { if (visible(event)) emit.next(event) }
      projectOrchestratorEvents.on("event", listener)
      const unsubscribeRuns = getRuntime().events.subscribe(event => {
        if (event.channel !== RUN_STATUS_CHANGED_CHANNEL) return
        const payload = event.payload as RunStatusChangedPayload
        if (!payload || typeof payload.runId !== "string") return
        // Any run (a subagent, a chat turn) moves the «Фоновые» lists of its chat.
        if (typeof payload.chatId === "string" && canSeeChat(viewerOf(ctx), payload.chatId)) emit.next({ type: "runs-changed", chatId: payload.chatId })
        const task = findTaskForRun(payload.runId)
        if (task && canSeeProject(viewerOf(ctx), task.projectId)) emit.next({ type: "tasks-changed", taskId: task.id,
          projectId: task.projectId, orchestratorChatId: task.orchestratorChatId })
      })
      return () => {
        unsubscribeRuns()
        projectOrchestratorEvents.off("event", listener)
      }
    }),
  ),
})
