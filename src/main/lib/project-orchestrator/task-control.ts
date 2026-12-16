/**
 * The coordinator's side of `project_tasks`: what the main agent reads and does about its tasks' questions and
 * progress (questions, answer, ask_owner, monitor) and the structured tail of a task chat (`get`). The tool in tools.ts
 * only routes to these.
 */
import { eq } from "drizzle-orm"
import { inContext } from "../../../shared/chat-context"
import { getDatabase, subChats } from "../db"
import { getTaskExecutionViews, stepLabel, type ExecutionTaskView } from "./execution-view"
import { getTask, listTasks } from "./repository"
import { questionBroker } from "./question-broker"
import { describeChainBlock, queuedDownstream } from "./chain-blockers"
import { listQuestions, searchDecisionLog, type TaskQuestion } from "./question-store"
import { describeTaskActions, type TaskActionState } from "./task-policy"

const minutesSince = (ms: number | null | undefined, now: number) => (ms == null ? null : Math.max(0, Math.round((now - ms) / 60_000)))

/** One question as the main agent reads it. */
export function describeQuestion(question: TaskQuestion, now = Date.now()) {
  const task = question.taskId ? getTask(question.taskId) : null
  return {
    id: question.id,
    taskId: question.taskId,
    task: task?.title ?? null,
    source: question.source,
    state: question.state,
    /** main: waiting for you; owner: the owner has been asked, do not answer it. */
    routedTo: question.routedTo,
    risk: question.risk,
    ...(question.riskReasons.length ? { riskRules: question.riskReasons } : {}),
    askedMinutesAgo: minutesSince(question.createdAt, now),
    ...(question.routedTo === "main" && question.mainDeadlineAt ? { goesToOwnerInMinutes: Math.max(0, Math.round((question.mainDeadlineAt - now) / 60_000)) } : {}),
    questions: question.questions.map((item) => ({
      question: item.question,
      ...(item.header ? { header: item.header } : {}),
      ...(item.options?.length ? { options: item.options.map((option) => option.description ? `${option.label} (${option.description})` : option.label) } : {}),
    })),
    ...(question.defaultAnswer ? { agentDefault: question.defaultAnswer } : {}),
    ...(question.ownerQuestion ? { askedOwner: question.ownerQuestion } : {}),
    ...(question.state === "answered" ? { answer: question.answer, answeredBy: question.answeredBy, rationale: question.rationale } : {}),
  }
}

export interface QuestionActionInput {
  taskId?: string
  questionId?: string
  query?: string
  text?: string
  answers?: Record<string, string>
  rationale?: string
  question?: string
  whyBlocking?: string
  options?: string[]
}

function ownQuestion(questionId: string | undefined, orchestratorChatId: string): { ok: true; id: string } | { ok: false; error: string } {
  if (!questionId) return { ok: false, error: "This action needs questionId (action=questions lists them)." }
  const found = listQuestions({ orchestratorChatId, limit: 500 }).find((item) => item.id === questionId)
  return found ? { ok: true, id: found.id } : { ok: false, error: "Question not found in this project." }
}

/** `questions`: what waits for an answer, and (with `query`) the decisions already taken. */
export function runQuestionsAction(input: QuestionActionInput, orchestratorChatId: string): Record<string, unknown> {
  const now = Date.now()
  if (input.query?.trim()) {
    return {
      ok: true,
      decisions: searchDecisionLog(orchestratorChatId, input.query.trim()).map((question) => describeQuestion(question, now)),
      note: "Earlier answered questions that mention the query, with their rationale: answer a repeated question the same way.",
    }
  }
  const pending = questionBroker.pending({ orchestratorChatId, ...(input.taskId ? { taskId: input.taskId } : {}) })
  const recent = listQuestions({ orchestratorChatId, ...(input.taskId ? { taskId: input.taskId } : {}), states: ["answered"], limit: 5 })
  return {
    ok: true,
    pending: pending.map((question) => describeQuestion(question, now)),
    recentDecisions: recent.map((question) => describeQuestion(question, now)),
    note: pending.length
      ? "action=answer {questionId, text or answers, rationale} for a technical, reversible decision; action=ask_owner {questionId, question, whyBlocking} for the owner's."
      : "No question waits for an answer.",
  }
}

export async function runAnswerAction(input: QuestionActionInput, orchestratorChatId: string): Promise<Record<string, unknown>> {
  const own = ownQuestion(input.questionId, orchestratorChatId)
  if (!own.ok) return own
  const result = await questionBroker.answer({ questionId: own.id, by: "main", answers: input.answers, text: input.text, rationale: input.rationale })
  if (!result.ok) return { ok: false, error: result.error }
  return {
    ok: true,
    delivered: result.delivered,
    note: result.delivered === "live"
      ? "The agent received the answer in the turn that was waiting and continues."
      : "The agent's turn had ended, so the answer was sent to it as a message; it continues from it.",
  }
}

export function runAskOwnerAction(input: QuestionActionInput, orchestratorChatId: string): Record<string, unknown> {
  const own = ownQuestion(input.questionId, orchestratorChatId)
  if (!own.ok) return own
  if (!input.question?.trim()) return { ok: false, error: "ask_owner needs question: the ONE concrete question for the owner." }
  const result = questionBroker.escalate({ questionId: own.id, question: input.question, whyBlocking: input.whyBlocking, options: input.options })
  if (!result.ok) return result
  return {
    ok: true,
    escalated: true,
    // i18n-ignore: text for the model
    note: "The question is now an answerable card for the owner in this chat and on the task board; do not repeat it in text. The owner's answer is delivered to the task by itself (you hear about it with your next turn). " +
      "If they instead tell you the answer in a message, call action=answer with their words (rationale: that the owner decided).",
  }
}

const ACTIVE = new Set(["queued", "running", "stalled", "needs_input"])

/** The state retry, reassign and send are judged on (task-policy.ts): the derived status and whether a turn is in flight. */
export function taskActionState(task: Pick<ExecutionTaskView, "status" | "execution">): TaskActionState {
  const live = task.execution.activeRunIds.length > 0
  return { status: live ? "running" : task.status, live }
}

/** `monitor`: one line of facts per open task: age, last step, silence, question, blockers, why it is queued. */
/** A queued task whose predecessor is parked on an unanswered question: the row says so, with the wait. */
function blockedByQuestion(blockedBy: ReadonlyArray<{ taskId: string; title: string; status: string }>, pending: ReadonlyArray<{ id: string; taskId: string | null; routedTo: string; createdAt: number }>, now: number): Record<string, unknown> {
  for (const blocker of blockedBy) {
    const question = pending.find((item) => item.taskId === blocker.taskId)
    if (question) return { blockedByQuestion: { taskId: blocker.taskId, title: blocker.title, questionId: question.id, routedTo: question.routedTo, waitingMinutes: minutesSince(question.createdAt, now) } }
  }
  return {}
}

export async function runMonitorAction(
  input: { taskId?: string },
  orchestratorChatId: string,
  queueOf: (taskId: string) => Promise<{ reason: string; blockedBy: Array<{ taskId: string; title: string; status: string }> } | null>,
): Promise<Record<string, unknown>> {
  const now = Date.now()
  const all: ExecutionTaskView[] = getTaskExecutionViews(listTasks(orchestratorChatId, { limit: -1 }))
  const open = all.filter((task) => (input.taskId ? task.id === input.taskId : ACTIVE.has(task.status)))
  const pending = questionBroker.pending({ orchestratorChatId })
  const rows = await Promise.all(open.map(async (task) => {
    const downstream = pending.some((question) => question.taskId === task.id) ? queuedDownstream(task.id, all) : []
    const queue = task.status === "queued" ? await queueOf(task.id) : null
    const questions = pending.filter((question) => question.taskId === task.id)
    const silent = task.status === "running" || task.status === "stalled" ? minutesSince(task.lastActivityAt ?? task.startedAt, now) : null
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      ...(task.waiting?.durable ? { waiting: { reason: task.waiting.reason, wakesAtLatest: new Date(task.waiting.until).toISOString(), wakeOn: task.waiting.wake ?? null }, note: "Parked on purpose: Gora wakes it when the wait is over. Nothing to do." } : {}),
      actions: describeTaskActions(taskActionState(task)),
      provider: task.provider,
      model: task.model,
      ageMinutes: minutesSince(task.startedAt ?? task.createdAt, now),
      ...(silent !== null ? { silentMinutes: silent } : {}),
      lastStep: task.lastStep ? { tool: task.lastStep.tool, target: task.lastStep.label, secondsAgo: Math.max(0, Math.round((now - task.lastStep.at) / 1000)) } : null,
      pendingQuestions: questions.map((question) => ({ id: question.id, routedTo: question.routedTo, askedMinutesAgo: minutesSince(question.createdAt, now), text: question.questions.map((item) => item.question).join(" / ").slice(0, 300) })),
      ...(questions.some((question) => question.routedTo === "owner") ? { displayStatus: "waiting for owner" } : questions.length ? { displayStatus: "waiting for the main agent's answer" } : {}),
      ...(downstream.length ? { blocksQueued: { count: downstream.length, titles: downstream.slice(0, 5).map((item) => item.title), note: describeChainBlock(downstream.length, questions.length ? Math.max(...questions.map((question) => minutesSince(question.createdAt, now) ?? 0)) : 0) } } : {}),
      ...(queue ? blockedByQuestion(queue.blockedBy, pending, now) : {}),
      blockers: queue?.blockedBy.map((blocker) => ({ taskId: blocker.taskId, title: blocker.title, status: blocker.status })) ?? [],
      ...(queue ? { queueReason: queue.reason } : {}),
      ...(task.lastError && task.status !== "done" ? { lastError: task.lastError.slice(0, 300) } : {}),
    }
  }))
  return {
    ok: true,
    tasks: rows,
    summary: {
      running: rows.filter((row) => row.status === "running").length,
      queued: rows.filter((row) => row.status === "queued").length,
      waitingToWake: rows.filter((row) => "waiting" in row).length,
      waitingForYou: rows.filter((row) => row.pendingQuestions.some((question) => question.routedTo === "main")).length,
      waitingForOwner: rows.filter((row) => row.pendingQuestions.some((question) => question.routedTo === "owner")).length,
      queuedBehindAQuestion: rows.reduce((total, row) => total + (("blocksQueued" in row && row.blocksQueued) ? (row.blocksQueued as { count: number }).count : 0), 0),
      silentOver10Minutes: rows.filter((row) => (row.silentMinutes ?? 0) >= 10).length,
    },
  }
}

type Part = { type?: string; text?: string; toolCallId?: string; toolName?: string; state?: string; input?: Record<string, unknown>; output?: unknown; errorText?: string; result?: unknown }

const isToolPart = (part: Part): boolean => typeof part?.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool")

/** The tail of a task chat: its last messages (text) and the last tool calls with their key inputs, the question included. */
export function readTaskTail(subChatId: string | null, messageCount = 4, toolCount = 12): { recentMessages: unknown[]; lastToolCalls: unknown[] } {
  if (!subChatId) return { recentMessages: [], lastToolCalls: [] }
  const row = getDatabase().select({ messages: subChats.messages }).from(subChats).where(eq(subChats.id, subChatId)).get()
  try {
    // What the owner took out of the chat context (chat-history) is not shown to the orchestrator either
    const all = inContext(JSON.parse(row?.messages ?? "[]") as Array<{ role?: string; parts?: Part[] }>)
    const recentMessages = all.slice(-messageCount).map((message) => ({
      role: message.role,
      text: Array.isArray(message.parts) ? message.parts.filter((part) => part?.type === "text").map((part) => part.text).join("\n").slice(0, 4_000) : "",
    }))
    const calls: unknown[] = []
    for (const message of all.slice(-messageCount * 2).reverse()) {
      for (const part of [...(message.parts ?? [])].reverse()) {
        if (!isToolPart(part) || calls.length >= toolCount) continue
        const name = part.type === "dynamic-tool" ? part.toolName ?? "tool" : String(part.type).replace(/^tool-/, "")
        const input = part.input ?? {}
        const questions = name === "AskUserQuestion" && Array.isArray((input as { questions?: unknown }).questions)
          ? ((input as { questions: Array<{ question?: string }> }).questions).map((item) => item.question).filter(Boolean)
          : undefined
        const failed = typeof part.errorText === "string" ? part.errorText.slice(0, 300) : undefined
        calls.push({ tool: name, ...(questions ? { questions } : { target: stepLabel(input) }), state: part.state ?? null, ...(failed ? { error: failed } : {}) })
      }
    }
    return { recentMessages, lastToolCalls: calls.reverse() }
  } catch {
    return { recentMessages: [], lastToolCalls: [] }
  }
}
