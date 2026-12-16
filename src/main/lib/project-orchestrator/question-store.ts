/** Rows of `task_questions`, `orchestrator_inbox` and `task_pending_messages` (migration 0066): the broker's durable state. */
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm"
import { getDatabase, orchestratorInbox, taskPendingMessages, taskQuestions } from "../db"
import type { TaskQuestionState } from "../db/schema"
import type { AgentOrigin } from "../../../shared/agent-origin"

/** `main_ask`: the project's main agent used the engine's own question tool; it has no task and goes straight to the owner. */
export type QuestionSource = "ask_user" | "acp_permission" | "report" | "child" | "api_agent" | "main_ask"

export interface StoredQuestion {
  question: string
  header?: string
  options?: Array<{ label: string; description?: string }>
  multiSelect?: boolean
}

export interface OwnerQuestionPayload {
  question: string
  whyBlocking?: string
  options?: string[]
}

export interface TaskQuestion {
  id: string
  /** Null for a question of the main agent itself (source main_ask). */
  taskId: string | null
  projectId: string
  orchestratorChatId: string
  subChatId: string | null
  runId: string | null
  rootRunId: string | null
  toolUseId: string | null
  source: QuestionSource
  questions: StoredQuestion[]
  risk: "normal" | "high"
  riskReasons: string[]
  defaultAnswer: string | null
  state: TaskQuestionState
  routedTo: "main" | "owner"
  answer: unknown
  answeredBy: "main" | "owner" | "timeout" | "default" | null
  rationale: string | null
  ownerQuestion: OwnerQuestionPayload | null
  createdAt: number
  mainDeadlineAt: number | null
  escalatedAt: number | null
  answeredAt: number | null
}

type Row = typeof taskQuestions.$inferSelect

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback
  try { return JSON.parse(text) as T } catch { return fallback }
}

export function toQuestion(row: Row): TaskQuestion {
  return {
    id: row.id, taskId: row.taskId, projectId: row.projectId, orchestratorChatId: row.orchestratorChatId,
    subChatId: row.subChatId, runId: row.runId, rootRunId: row.rootRunId, toolUseId: row.toolUseId,
    source: row.source as QuestionSource,
    questions: parseJson<StoredQuestion[]>(row.questionsJson, []),
    risk: row.risk === "high" ? "high" : "normal",
    riskReasons: parseJson<string[]>(row.riskReasons, []),
    defaultAnswer: row.defaultAnswer,
    state: row.state as TaskQuestionState,
    routedTo: row.routedTo === "owner" ? "owner" : "main",
    answer: parseJson<unknown>(row.answerJson, null),
    answeredBy: row.answeredBy === "main" || row.answeredBy === "owner" || row.answeredBy === "timeout" || row.answeredBy === "default" ? row.answeredBy : null,
    rationale: row.rationale,
    ownerQuestion: parseJson<OwnerQuestionPayload | null>(row.ownerQuestionJson, null),
    createdAt: row.createdAt, mainDeadlineAt: row.mainDeadlineAt, escalatedAt: row.escalatedAt, answeredAt: row.answeredAt,
  }
}

/** States a question can still be answered in. */
export const UNANSWERED_STATES: readonly TaskQuestionState[] = ["open", "escalated", "orphaned"]

export interface NewQuestion {
  taskId: string | null
  projectId: string
  orchestratorChatId: string
  subChatId?: string | null
  runId?: string | null
  rootRunId?: string | null
  toolUseId?: string | null
  source: QuestionSource
  questions: StoredQuestion[]
  risk: "normal" | "high"
  riskReasons: string[]
  defaultAnswer?: string | null
  routedTo: "main" | "owner"
  mainDeadlineAt: number | null
  now: number
}

export function insertQuestion(input: NewQuestion): TaskQuestion {
  const row = getDatabase().insert(taskQuestions).values({
    taskId: input.taskId ?? null, projectId: input.projectId, orchestratorChatId: input.orchestratorChatId,
    subChatId: input.subChatId ?? null, runId: input.runId ?? null, rootRunId: input.rootRunId ?? null, toolUseId: input.toolUseId ?? null,
    source: input.source, questionsJson: JSON.stringify(input.questions), risk: input.risk,
    riskReasons: input.riskReasons.length ? JSON.stringify(input.riskReasons) : null,
    defaultAnswer: input.defaultAnswer ?? null,
    state: input.routedTo === "owner" ? "escalated" : "open", routedTo: input.routedTo,
    createdAt: input.now, mainDeadlineAt: input.routedTo === "main" ? input.mainDeadlineAt : null,
    escalatedAt: input.routedTo === "owner" ? input.now : null,
  }).returning().get()
  return toQuestion(row)
}

export function getQuestion(id: string): TaskQuestion | null {
  const row = getDatabase().select().from(taskQuestions).where(eq(taskQuestions.id, id)).get()
  return row ? toQuestion(row) : null
}

/** The newest question of a tool call (the tool use id is the agent's own id, unique per run). */
export function getQuestionByToolUse(toolUseId: string, subChatId?: string): TaskQuestion | null {
  const rows = getDatabase().select().from(taskQuestions)
    .where(subChatId ? and(eq(taskQuestions.toolUseId, toolUseId), eq(taskQuestions.subChatId, subChatId)) : eq(taskQuestions.toolUseId, toolUseId))
    .orderBy(desc(taskQuestions.createdAt)).limit(1).all()
  return rows[0] ? toQuestion(rows[0]) : null
}

export function listQuestions(filter: { orchestratorChatId?: string; taskId?: string; states?: readonly TaskQuestionState[]; limit?: number }): TaskQuestion[] {
  const conditions = [
    filter.orchestratorChatId ? eq(taskQuestions.orchestratorChatId, filter.orchestratorChatId) : undefined,
    filter.taskId ? eq(taskQuestions.taskId, filter.taskId) : undefined,
    filter.states?.length ? inArray(taskQuestions.state, [...filter.states]) : undefined,
  ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition))
  return getDatabase().select().from(taskQuestions)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(taskQuestions.createdAt)).limit(filter.limit ?? 200).all().map(toQuestion)
}

/** Open and escalated questions of a project's tasks that are still waiting (oldest first). */
export function listPendingQuestions(filter: { orchestratorChatId?: string; taskId?: string }): TaskQuestion[] {
  return listQuestions({ ...filter, states: UNANSWERED_STATES, limit: 500 }).reverse()
}

/** Answered questions whose text, answer or rationale contains `query` (the decision log). */
export function searchDecisionLog(orchestratorChatId: string, query: string, limit = 20): TaskQuestion[] {
  const needle = `%${query.replace(/[%_\\]/g, (char) => `\\${char}`)}%`
  return getDatabase().select().from(taskQuestions)
    .where(and(
      eq(taskQuestions.orchestratorChatId, orchestratorChatId),
      eq(taskQuestions.state, "answered"),
      or(
        sql`${taskQuestions.questionsJson} LIKE ${needle} ESCAPE '\\'`,
        sql`${taskQuestions.answerJson} LIKE ${needle} ESCAPE '\\'`,
        sql`${taskQuestions.rationale} LIKE ${needle} ESCAPE '\\'`,
      ),
    ))
    .orderBy(desc(taskQuestions.answeredAt)).limit(limit).all().map(toQuestion)
}

/** Questions whose wait for the main agent has run out. */
export function listDueQuestions(now: number): TaskQuestion[] {
  return getDatabase().select().from(taskQuestions)
    .where(and(inArray(taskQuestions.state, ["open", "orphaned"]), eq(taskQuestions.routedTo, "main")))
    .all().filter((row) => row.mainDeadlineAt !== null && row.mainDeadlineAt <= now).map(toQuestion)
}

/** Questions that are the owner's (routed to them or escalated) and still unanswered: the supervisor keeps them visible. */
export function listOwnerWaitingQuestions(): TaskQuestion[] {
  return getDatabase().select().from(taskQuestions)
    .where(and(inArray(taskQuestions.state, [...UNANSWERED_STATES]), eq(taskQuestions.routedTo, "owner")))
    .all().map(toQuestion)
}

/**
 * Close a question for good, once: only one caller moves it out of an unanswered state (first answer wins).
 * True when this call did it.
 */
export function settleQuestion(
  id: string,
  patch: { state: "answered" | "cancelled"; answer?: unknown; answeredBy?: "main" | "owner" | "timeout" | "default"; rationale?: string | null; now: number },
): boolean {
  const result = getDatabase().update(taskQuestions).set({
    state: patch.state,
    answerJson: patch.answer === undefined ? null : JSON.stringify(patch.answer),
    answeredBy: patch.answeredBy ?? null,
    rationale: patch.rationale ?? null,
    answeredAt: patch.now,
  }).where(and(eq(taskQuestions.id, id), inArray(taskQuestions.state, [...UNANSWERED_STATES]))).run()
  return result.changes === 1
}

/** A closed (cancelled) question answered late: the row becomes answered once, so a retry cannot send the answer twice. */
export function answerClosedQuestion(id: string, patch: { answer: unknown; answeredBy: "main" | "owner" | "default"; rationale?: string | null; now: number }): boolean {
  return getDatabase().update(taskQuestions).set({
    state: "answered", answerJson: JSON.stringify(patch.answer), answeredBy: patch.answeredBy, rationale: patch.rationale ?? null, answeredAt: patch.now,
  }).where(and(eq(taskQuestions.id, id), eq(taskQuestions.state, "cancelled"))).run().changes === 1
}

/** Undo answerClosedQuestion when the message could not be sent. */
export function reopenClosedQuestion(id: string): boolean {
  return getDatabase().update(taskQuestions).set({ state: "cancelled", answerJson: null, rationale: null })
    .where(and(eq(taskQuestions.id, id), eq(taskQuestions.state, "answered"))).run().changes === 1
}

export function markQuestionEscalated(id: string, owner: OwnerQuestionPayload | null, now: number): boolean {
  const result = getDatabase().update(taskQuestions).set({
    state: "escalated", routedTo: "owner", escalatedAt: now, mainDeadlineAt: null,
    ownerQuestionJson: owner ? JSON.stringify(owner) : null,
  }).where(and(eq(taskQuestions.id, id), inArray(taskQuestions.state, [...UNANSWERED_STATES]))).run()
  return result.changes === 1
}

/** The main agent was woken again about a question it left open: it gets a new deadline (autonomous mode, where the owner is never the fallback). */
export function rescheduleQuestionDeadline(id: string, deadlineAt: number): boolean {
  return getDatabase().update(taskQuestions).set({ mainDeadlineAt: deadlineAt })
    .where(and(eq(taskQuestions.id, id), inArray(taskQuestions.state, ["open", "orphaned"]), eq(taskQuestions.routedTo, "main"))).run().changes === 1
}

/**
 * A question the rules gave to the owner now reads as a normal one (the rules changed after it was stored): it goes back to
 * the main agent with a fresh deadline. Only an unanswered question that the main agent did not itself hand to the owner.
 */
export function rerouteQuestionToMain(id: string, deadlineAt: number): boolean {
  return getDatabase().update(taskQuestions).set({
    routedTo: "main", risk: "normal", riskReasons: null, state: "open", escalatedAt: null, mainDeadlineAt: deadlineAt,
  }).where(and(eq(taskQuestions.id, id), inArray(taskQuestions.state, ["open", "escalated", "orphaned"]), eq(taskQuestions.routedTo, "owner"), isNull(taskQuestions.ownerQuestionJson))).run().changes === 1
}

/** The run that held the question is gone: it can still be answered, but only as a message to the task. */
export function markQuestionsOrphaned(filter: { subChatId?: string; runId?: string; taskId?: string }): number {
  const conditions = [
    inArray(taskQuestions.state, ["open", "escalated"]),
    filter.subChatId ? eq(taskQuestions.subChatId, filter.subChatId) : undefined,
    filter.runId ? or(eq(taskQuestions.runId, filter.runId), eq(taskQuestions.rootRunId, filter.runId)) : undefined,
    filter.taskId ? eq(taskQuestions.taskId, filter.taskId) : undefined,
  ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition))
  return getDatabase().update(taskQuestions).set({ state: "orphaned" }).where(and(...conditions)).run().changes
}

/** One question whose run is gone (see markQuestionsOrphaned). */
export function orphanQuestion(id: string): boolean {
  return getDatabase().update(taskQuestions).set({ state: "orphaned" })
    .where(and(eq(taskQuestions.id, id), inArray(taskQuestions.state, ["open", "escalated"]))).run().changes === 1
}

/** An answer that could not be delivered: the question is unanswered again (orphaned: nothing waits on it live). */
export function reopenQuestion(id: string): boolean {
  return getDatabase().update(taskQuestions).set({ state: "orphaned", answerJson: null, answeredBy: null, rationale: null, answeredAt: null })
    .where(and(eq(taskQuestions.id, id), eq(taskQuestions.state, "answered"))).run().changes === 1
}

/** Questions a dead run left (state orphaned): a new turn of the task makes them moot. */
export function cancelOrphanedQuestions(taskId: string, now: number): number {
  return getDatabase().update(taskQuestions).set({ state: "cancelled", answeredAt: now })
    .where(and(eq(taskQuestions.taskId, taskId), eq(taskQuestions.state, "orphaned"))).run().changes
}

/** Every unanswered question of a task is moot (it finished, was cancelled): close them. */
export function cancelTaskQuestions(taskId: string, now: number): number {
  return getDatabase().update(taskQuestions).set({ state: "cancelled", answeredAt: now })
    .where(and(eq(taskQuestions.taskId, taskId), inArray(taskQuestions.state, [...UNANSWERED_STATES]))).run().changes
}

// ── orchestrator inbox ──────────────────────────────────────────────────────

export type InboxKind = "task_update" | "question" | "supervisor" | "stalled"

export interface InboxRow {
  id: string
  orchestratorChatId: string
  kind: InboxKind
  taskId: string | null
  questionId: string | null
  text: string
  decision: boolean
  dedupeKey: string | null
  createdAt: number
  deliveredAt: number | null
}

const toInbox = (row: typeof orchestratorInbox.$inferSelect): InboxRow => ({
  id: row.id, orchestratorChatId: row.orchestratorChatId, kind: row.kind as InboxKind, taskId: row.taskId, questionId: row.questionId,
  text: row.text, decision: row.decision === 1, dedupeKey: row.dedupeKey, createdAt: row.createdAt, deliveredAt: row.deliveredAt,
})

/**
 * Write what the main agent must be told. A row with a `dedupeKey` replaces the undelivered one with the same key,
 * so a note about the same thing coalesces instead of piling up.
 */
export function enqueueInbox(input: {
  orchestratorChatId: string
  kind: InboxKind
  text: string
  decision: boolean
  taskId?: string | null
  questionId?: string | null
  dedupeKey?: string | null
  now?: number
}): InboxRow {
  const db = getDatabase()
  const now = input.now ?? Date.now()
  if (input.dedupeKey) {
    const existing = db.select().from(orchestratorInbox).where(and(
      eq(orchestratorInbox.orchestratorChatId, input.orchestratorChatId),
      eq(orchestratorInbox.dedupeKey, input.dedupeKey),
      isNull(orchestratorInbox.deliveredAt),
    )).get()
    if (existing) {
      const updated = db.update(orchestratorInbox).set({ text: input.text, decision: input.decision ? 1 : 0 })
        .where(eq(orchestratorInbox.id, existing.id)).returning().get()
      return toInbox(updated)
    }
  }
  return toInbox(db.insert(orchestratorInbox).values({
    orchestratorChatId: input.orchestratorChatId, kind: input.kind, taskId: input.taskId ?? null, questionId: input.questionId ?? null,
    text: input.text, decision: input.decision ? 1 : 0, dedupeKey: input.dedupeKey ?? null, createdAt: now,
  }).returning().get())
}

/** Whether the main agent was ever given a row about this question (delivered or not). */
export function hasInboxForQuestion(questionId: string): boolean {
  return Boolean(getDatabase().select({ id: orchestratorInbox.id }).from(orchestratorInbox).where(eq(orchestratorInbox.questionId, questionId)).limit(1).get())
}

export function listUndeliveredInbox(orchestratorChatId?: string): InboxRow[] {
  return getDatabase().select().from(orchestratorInbox)
    .where(orchestratorChatId ? and(eq(orchestratorInbox.orchestratorChatId, orchestratorChatId), isNull(orchestratorInbox.deliveredAt)) : isNull(orchestratorInbox.deliveredAt))
    .orderBy(asc(orchestratorInbox.createdAt)).all().map(toInbox)
}

export function markInboxDelivered(ids: readonly string[], now = Date.now()): void {
  if (!ids.length) return
  getDatabase().update(orchestratorInbox).set({ deliveredAt: now }).where(inArray(orchestratorInbox.id, [...ids])).run()
}

/** Drop every undelivered row of a chat (the project was stopped). */
export function discardUndeliveredInbox(orchestratorChatId: string, now = Date.now()): void {
  getDatabase().update(orchestratorInbox).set({ deliveredAt: now })
    .where(and(eq(orchestratorInbox.orchestratorChatId, orchestratorChatId), isNull(orchestratorInbox.deliveredAt))).run()
}

/** Chats with something undelivered (replayed when the runner starts). */
export function chatsWithUndeliveredInbox(): string[] {
  const rows = getDatabase().selectDistinct({ chatId: orchestratorInbox.orchestratorChatId }).from(orchestratorInbox)
    .where(and(isNull(orchestratorInbox.deliveredAt), eq(orchestratorInbox.decision, 1))).all()
  return rows.map((row) => row.chatId)
}

// ── messages queued for a running task ──────────────────────────────────────

export interface PendingTaskMessage {
  id: string
  taskId: string
  delivery: "interrupt" | "after_turn"
  text: string
  origin: AgentOrigin | null
  createdAt: number
}

export function addPendingMessage(input: { taskId: string; delivery: "interrupt" | "after_turn"; text: string; origin?: AgentOrigin | null; now?: number }): string {
  return getDatabase().insert(taskPendingMessages).values({
    taskId: input.taskId, delivery: input.delivery, text: input.text,
    originJson: input.origin ? JSON.stringify(input.origin) : null, createdAt: input.now ?? Date.now(),
  }).returning({ id: taskPendingMessages.id }).get().id
}

export function listPendingMessages(taskId: string): PendingTaskMessage[] {
  return getDatabase().select().from(taskPendingMessages).where(eq(taskPendingMessages.taskId, taskId))
    .orderBy(asc(taskPendingMessages.createdAt)).all().map((row) => ({
      id: row.id, taskId: row.taskId, delivery: row.delivery === "interrupt" ? "interrupt" : "after_turn", text: row.text,
      origin: parseJson<AgentOrigin | null>(row.originJson, null), createdAt: row.createdAt,
    }))
}

export function removePendingMessages(ids: readonly string[]): void {
  if (!ids.length) return
  getDatabase().delete(taskPendingMessages).where(inArray(taskPendingMessages.id, [...ids])).run()
}

export function taskIdsWithPendingMessages(): string[] {
  return getDatabase().selectDistinct({ taskId: taskPendingMessages.taskId }).from(taskPendingMessages).all().map((row) => row.taskId)
}
