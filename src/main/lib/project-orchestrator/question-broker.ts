/**
 * The QuestionBroker: every question a task agent asks (AskUserQuestion, an ACP agent's choice, a child's, a blocked
 * report) is stored first and goes to the project's main agent: task agents never ask the owner. The main agent answers
 * what it can; what really needs the owner (money, deleting, credentials, a product decision) it puts to them itself
 * (ask_owner), which shows as a card in the main chat and on the task board. A question the main agent leaves alone
 * wakes it again at the deadline; it never falls through to the owner. The first answer wins. A question whose run is gone is orphaned: an answer to it is sent to
 * the task as a message. The decision log (answered questions with the rationale) is searchable.
 */
import type { AgentOrigin } from "../../../shared/agent-origin"
import { respondToolApproval, setQuestionHooks } from "../engines/claude/approvals"
import { tm } from "../i18n"
import { getDatabase, projectTasks, subChats } from "../db"
import { eq } from "drizzle-orm"
import { findTaskForRun } from "./execution-view"
import { formatTaskUpdate } from "./brief"
import { queuedDownstream } from "./chain-blockers"
import { getOrchestratorSubChat, getProjectChat, getTask, listTasks } from "./repository"
import { TERMINAL_TASK_STATUSES } from "./types"
import { kv } from "../db/kv"
import { assessQuestionRisk, canApplyDefaultUnseen, getQuestionAutoApplyDefault, isRiskyDefault, getQuestionDeadlineMinutes, getQuestionFastLane, getQuestionRouting, isPlanModeExit, questionRoutingContextLine, routeQuestion, type QuestionRouting } from "./question-risk"
import { oneShotFastResponder, type FastResponder } from "./question-fast-lane"
import {
  hasInboxForQuestion, listOwnerWaitingQuestions, cancelTaskQuestions, getQuestion, getQuestionByToolUse, insertQuestion, listDueQuestions, listPendingQuestions, markQuestionEscalated, rescheduleQuestionDeadline,
  markQuestionsOrphaned, cancelOrphanedQuestions, rerouteQuestionToMain, answerClosedQuestion, reopenClosedQuestion, orphanQuestion, reopenQuestion, settleQuestion, UNANSWERED_STATES,
  type OwnerQuestionPayload, type QuestionSource, type StoredQuestion, type TaskQuestion,
} from "./question-store"

/** How long the main agent has to act on a question before it goes to the owner. */
export const DEFAULT_MAIN_DEADLINE_MS = 10 * 60_000

export interface BrokerHost {
  /** Put a row in the main agent's inbox (a turn when `decision`, else a line told with its next turn). */
  enqueueForMain(orchestratorChatId: string, row: { kind: "question" | "supervisor"; text: string; decision: boolean; taskId: string | null; questionId?: string; dedupeKey?: string }): void
  /** A message for the task agent (delivered after its turn; starts the task when it is idle). */
  sendToTask(taskId: string, text: string, origin: AgentOrigin): Promise<unknown>
  /** The task's status line changed (questions are part of it): refresh the UI. */
  taskChanged(taskId: string): void
  /** A line in the project's main chat that the owner reads. */
  postStatus(orchestratorChatId: string, text: string): void
  /** The project's main agent has a turn running or about to start (it may not have read a question yet). */
  mainBusy?(orchestratorChatId: string): boolean
}

export interface LiveAnswer {
  approved: boolean
  message?: string
  updatedInput?: unknown
}

export interface BrokerOptions {
  now?: () => number
  mainDeadlineMs?: (orchestratorChatId?: string) => number
  routing?: (orchestratorChatId: string) => QuestionRouting
  /** Resolve the question the engine is waiting on; false when nothing waits (the turn is gone). */
  respondLive?: (toolUseId: string, answer: LiveAnswer) => boolean
  /** The fast lane's responder (null/absent: no fast lane, every technical question waits for the main agent). */
  fastResponder?: FastResponder | null
  fastLane?: (orchestratorChatId: string) => boolean
  /** Apply the agent's own safe default when the deadline passes instead of escalating (a technical question only). */
  autoApplyDefault?: (orchestratorChatId: string) => boolean
  /** How often an owner-only question that still waits is shown to the owner again. */
  ownerReminderMs?: number
  /** How long the owner may leave a question with a safe default before the default is applied (0: never). */
  ownerDefaultMs?: number
}

/** An owner-only question that nobody has answered is brought up again this often at first; each reminder doubles the gap. */
export const DEFAULT_OWNER_REMINDER_MS = 30 * 60_000
/** An owner-routed question with a safe agent default waits this long for the owner, then the default is applied (visibly, and the owner can still change it). */
export const DEFAULT_OWNER_DEFAULT_MS = 15 * 60_000
/** The reminder gap never grows past this. */
export const MAX_OWNER_REMINDER_MS = 24 * 3_600_000
/** The reminder state (when, how many times) is kept in kv so a restart does not re-fire every old question at once. */
const reminderKey = (questionId: string) => `question_owner_reminder:${questionId}`
/** A main-routed question left unanswered wakes the main agent at most this many times (the gap doubles), then only sits on the card and the board. */
export const REWAKE_MAX = 5
export const REWAKE_MAX_GAP_MS = 6 * 3_600_000
/** After the cap (or for a finished task) the sweep looks at the question this rarely. */
export const REWAKE_IDLE_MS = 24 * 3_600_000
const rewakeKey = (questionId: string) => `question_main_rewakes:${questionId}`
/** A question the main agent was not told about within this long (a fast lane that died with a restart) is told to it. */
export const FAST_LANE_RETELL_MS = 90_000
/** At most this many fast-lane calls run at once; the rest go to the main agent directly. */
export const FAST_LANE_MAX_IN_FLIGHT = 3
/** A busy main agent postpones an auto-applied default by this long, at most this many times. */
export const BUSY_MAIN_POSTPONE_MS = 2 * 60_000
export const BUSY_MAIN_MAX_POSTPONES = 5

const MAIN_ORIGIN: AgentOrigin = { kind: "agent", from: "main chat", status: "info" }
const originOf = (by: "main" | "owner" | "default"): AgentOrigin => (by === "owner" ? { kind: "agent", from: "owner", status: "info" } : MAIN_ORIGIN)

/** The question-id → text form the main agent reads. */
export function describeQuestions(questions: readonly StoredQuestion[]): string {
  return questions.map((item, index) => {
    const options = (item.options ?? []).map((option) => option.description ? `${option.label} (${option.description})` : option.label)
    return `${questions.length > 1 ? `${index + 1}. ` : ""}${item.question}${options.length ? ` Options: ${options.join(" | ")}.` : ""}`
  }).join("\n")
}

/** The answers as the agent's `AskUserQuestion` result wants them: question text → answer text. */
export function answersFromText(questions: readonly StoredQuestion[], input: { answers?: Record<string, string>; text?: string }): Record<string, string> | null {
  if (input.answers && Object.keys(input.answers).length) {
    const known = new Map(questions.map((item) => [item.question, item.question]))
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(input.answers)) {
      // A key may be the question's text, its header or its number (1-based).
      const byNumber = /^\d+$/.test(key) ? questions[Number(key) - 1]?.question : undefined
      const byHeader = questions.find((item) => item.header === key)?.question
      const target = known.get(key) ?? byHeader ?? byNumber ?? key
      const owner = questions.find((item) => item.question === target)
      result[target] = owner ? matchOption(owner, String(value)) : String(value)
    }
    return result
  }
  const text = input.text?.trim()
  if (!text || !questions.length) return null
  // One free-text answer answers the first question (several questions need `answers`); an option named loosely is the option.
  return { [questions[0]!.question]: matchOption(questions[0]!, text) }
}

const APPROVAL_ONLY = /^(?:approve[ds]?|approval|yes|ok(?:ay)?|go ahead|proceed|accepted?|да|одобря\p{L}*|одобрен\p{L}*|утверд\p{L}*|согласен|согласна)[\s.!]*$/iu // i18n-ignore: pattern over agent text, not UI

/**
 * An answer that names one of the offered options (exactly, by its number, or by an unambiguous label prefix of at least
 * three letters) becomes that option's label, so the agent's permission request can select it. A bare approval word picks
 * the «Yes…» option only for a plan-mode exit. Anything else (a qualified answer such as «ok, but only on staging») stays
 * the lead's own words, untouched.
 */
export function matchOption(question: StoredQuestion, text: string): string {
  const labels = (question.options ?? []).map((option) => option.label)
  if (!labels.length) return text
  const lower = text.toLowerCase()
  const exact = labels.find((label) => label.toLowerCase() === lower)
  if (exact) return exact
  if (/^\d+$/.test(text) && labels[Number(text) - 1]) return labels[Number(text) - 1]!
  if (lower.length >= 3) {
    const starts = labels.filter((label) => label.toLowerCase().startsWith(lower))
    if (starts.length === 1) return starts[0]!
  }
  if (APPROVAL_ONLY.test(text) && isPlanModeExit([{ question: question.question, header: question.header, options: question.options }])) {
    const yes = labels.filter((label) => /^(yes|да)\b/i.test(label)) // i18n-ignore: pattern over option labels, not UI
    if (yes.length) return yes[0]!
  }
  return text
}

function answerText(answers: Record<string, string>): string {
  return Object.entries(answers).map(([question, answer]) => `${question} → ${answer}`).join("\n")
}

export interface AnswerInput {
  questionId: string
  /** `default`: the agent's own safe default applied because nobody answered (the broker only). */
  by: "main" | "owner" | "default"
  answers?: Record<string, string>
  text?: string
  rationale?: string
}

export type AnswerResult =
  | { ok: true; delivered: "live" | "message" | "message_closed"; question: TaskQuestion }
  | { ok: false; error: string; question?: TaskQuestion }

export class QuestionBroker {
  private host: BrokerHost | null = null
  private readonly options: Required<Pick<BrokerOptions, "now" | "mainDeadlineMs" | "routing" | "fastLane" | "autoApplyDefault" | "ownerReminderMs" | "ownerDefaultMs">> & Pick<BrokerOptions, "respondLive" | "fastResponder">
  private readonly applyingDefault = new Set<string>()
  private readonly fastLaneInFlight = new Set<string>()
  private readonly busyPostponed = new Map<string, number>()
  /** Questions this process already told the main agent about (the database knows the older ones). */
  private readonly toldMain = new Set<string>()

  constructor(options: BrokerOptions = {}) {
    this.options = {
      now: options.now ?? Date.now,
      mainDeadlineMs: options.mainDeadlineMs ?? ((chatId) => getQuestionDeadlineMinutes(chatId) * 60_000),
      routing: options.routing ?? ((chatId) => getQuestionRouting(chatId)),
      respondLive: options.respondLive,
      fastResponder: options.fastResponder ?? null,
      fastLane: options.fastLane ?? ((chatId) => getQuestionFastLane(chatId)),
      autoApplyDefault: options.autoApplyDefault ?? ((chatId) => getQuestionAutoApplyDefault(chatId)),
      ownerReminderMs: options.ownerReminderMs ?? DEFAULT_OWNER_REMINDER_MS,
      ownerDefaultMs: options.ownerDefaultMs ?? DEFAULT_OWNER_DEFAULT_MS,
    }
  }

  bind(host: BrokerHost): void {
    this.host = host
  }

  private readonly ownerListeners = new Set<(question: TaskQuestion) => void>()

  /** A question that is now the owner's to answer (routed to them at once, or escalated): the Telegram bot and other relays hear it here. */
  onOwnerQuestion(listener: (question: TaskQuestion) => void): () => void {
    this.ownerListeners.add(listener)
    return () => { this.ownerListeners.delete(listener) }
  }

  private notifyOwner(question: TaskQuestion | null): void {
    if (!question || question.routedTo !== "owner") return
    for (const listener of [...this.ownerListeners]) guard(() => listener(question), undefined)
  }

  /** The task a question belongs to: the task chat's sub-chat, or (a child's) the root task of its run. */
  private resolveTask(input: { subChatId?: string | null; runId?: string | null; taskId?: string | null }) {
    const db = getDatabase()
    if (input.taskId) return getTask(input.taskId)
    if (input.subChatId) {
      const row = db.select({ id: projectTasks.id }).from(projectTasks).where(eq(projectTasks.taskSubChatId, input.subChatId)).get()
      if (row) return getTask(row.id)
    }
    if (input.runId) {
      const found = findTaskForRun(input.runId)
      if (found) return getTask(found.id)
    }
    return null
  }

  /**
   * A task agent asked: store it before anything blocks, route it, and tell whoever is asked first.
   * Null when the asker is no project task (an ordinary chat): nothing is routed.
   */
  open(input: {
    subChatId?: string | null
    runId?: string | null
    rootRunId?: string | null
    taskId?: string | null
    toolUseId?: string | null
    source: QuestionSource
    questions: StoredQuestion[]
    declared?: { risk?: unknown; default?: string | null }
  }): TaskQuestion | null {
    const task = this.resolveTask(input)
    if (!task) return null
    // The same call asked again (a resent card): one row. A blocked report sent twice with the same words: one row too.
    if (input.toolUseId) {
      const existing = getQuestionByToolUse(input.toolUseId, input.subChatId ?? undefined)
      if (existing && UNANSWERED_STATES.includes(existing.state) && existing.taskId === task.id) return existing
    } else if (input.source === "report") {
      const asked = JSON.stringify(input.questions)
      const same = listPendingQuestions({ taskId: task.id }).find((item) => item.source === "report" && JSON.stringify(item.questions) === asked)
      if (same) return same
    }
    const now = this.options.now()
    const route = routeQuestion(input.questions, { routing: this.options.routing(task.orchestratorChatId), declared: input.declared })
    const question = insertQuestion({
      taskId: task.id, projectId: task.projectId, orchestratorChatId: task.orchestratorChatId,
      subChatId: input.subChatId ?? task.taskSubChatId, runId: input.runId ?? null, rootRunId: input.rootRunId ?? input.runId ?? null,
      toolUseId: input.toolUseId ?? null, source: input.source, questions: input.questions,
      risk: route.risk, riskReasons: route.reasons, defaultAnswer: input.declared?.default ?? null,
      routedTo: route.to, mainDeadlineAt: now + this.options.mainDeadlineMs(task.orchestratorChatId), now,
    })
    // Fast lane: a technical question is tried on the light responder first; only when it declines (or fails) does it wake the main agent.
    if (question.routedTo === "main" && question.risk === "normal" && this.options.fastResponder && this.options.fastLane(task.orchestratorChatId) && this.fastLaneInFlight.size < FAST_LANE_MAX_IN_FLIGHT) {
      this.fastLaneInFlight.add(question.id)
      void this.fastLane(task.id, question.id).finally(() => this.fastLaneInFlight.delete(question.id))
    } else {
      this.tellMain(task.id, question)
    }
    this.host?.taskChanged(task.id)
    this.notifyOwner(question)
    return question
  }

  /**
   * The project's main agent used the engine's own question tool. It has no task, so the question is the owner's at once: stored
   * (routed to them, source main_ask) and announced to Telegram, the board and the main chat's card like an ask_owner question.
   * The tool is not held: the engine answers it with a note, and the owner's answer starts a new turn of the main chat (see `answer`).
   * Null when the sub-chat is no project main chat (an ordinary chat keeps the engine's own card and wait).
   */
  openMain(input: { subChatId: string; runId?: string | null; toolUseId?: string | null; questions: StoredQuestion[]; defaultAnswer?: string | null }): TaskQuestion | null {
    const main = this.mainChatOf(input.subChatId)
    if (!main || !input.questions.length) return null
    if (input.toolUseId) {
      const existing = getQuestionByToolUse(input.toolUseId, input.subChatId)
      if (existing && UNANSWERED_STATES.includes(existing.state) && existing.source === "main_ask") return existing
    }
    const risk = assessQuestionRisk(input.questions)
    const question = insertQuestion({
      taskId: null, projectId: main.projectId, orchestratorChatId: main.chatId, subChatId: input.subChatId, runId: input.runId ?? null, rootRunId: input.runId ?? null,
      toolUseId: input.toolUseId ?? null, source: "main_ask", questions: input.questions, risk: risk.risk, riskReasons: risk.reasons,
      defaultAnswer: input.defaultAnswer ?? null, routedTo: "owner", mainDeadlineAt: null, now: this.options.now(),
    })
    this.notifyOwner(question)
    return question
  }

  private changed(question: TaskQuestion): void {
    if (question.taskId) this.host?.taskChanged(question.taskId)
  }

  /** The project and main chat a sub-chat is the main agent of; null for any other chat. */
  private mainChatOf(subChatId: string): { chatId: string; projectId: string } | null {
    const row = getDatabase().select({ chatId: subChats.chatId }).from(subChats).where(eq(subChats.id, subChatId)).get()
    const chat = row ? getProjectChat(row.chatId) : null
    if (!chat?.projectId) return null
    return getOrchestratorSubChat(chat.id)?.id === subChatId ? { chatId: chat.id, projectId: chat.projectId } : null
  }

  /** Answer a technical question with the light responder; hand it to the main agent when it declines, fails or the question changed meanwhile. */
  private async fastLane(taskId: string, questionId: string): Promise<void> {
    const handOver = () => {
      const fresh = getQuestion(questionId)
      if (fresh && UNANSWERED_STATES.includes(fresh.state)) this.tellMain(taskId, fresh)
    }
    const question = getQuestion(questionId)
    const task = getTask(taskId)
    if (!question || !task || !this.options.fastResponder) return handOver()
    let decision: Awaited<ReturnType<FastResponder>> = null
    try {
      decision = await this.options.fastResponder({ taskTitle: task.title, objective: task.brief?.objective, questions: question.questions, defaultAnswer: question.defaultAnswer })
    } catch (error) {
      console.warn("[question-broker] fast lane:", error instanceof Error ? error.message : error)
    }
    if (!decision) return handOver()
    const fresh = getQuestion(questionId)
    if (!fresh || !UNANSWERED_STATES.includes(fresh.state)) return
    const result = await this.answer({ questionId, by: "main", text: decision.answer, rationale: `[fast lane] ${decision.rationale}` })
    if (!result.ok) return handOver()
    // The main agent is told with its next turn (no turn of its own): the decision is in the log either way.
    // i18n-ignore: text for the main agent
    this.host?.enqueueForMain(question.orchestratorChatId, {
      kind: "question", decision: false, taskId, questionId,
      text: formatTaskUpdate({ ...task, status: "running", report: null, lastError: null, note: `Question ${questionId} was settled by the fast lane (no turn of yours needed):\n${describeQuestions(question.questions)}\nAnswer: ${decision.answer}\nWhy: ${decision.rationale}\nOverride it only if it is wrong: send the task a correction.` }),
    })
  }

  private tellMain(taskId: string, question: TaskQuestion, reminder = false): void {
    const task = getTask(taskId)
    if (!task || !this.host) return
    this.toldMain.add(question.id)
    const legacyOwner = question.routedTo === "owner" && !question.ownerQuestion
    const routing = this.options.routing(question.orchestratorChatId)
    const autonomous = routing === "autonomous" && !legacyOwner
    const minutes = Math.round(this.options.mainDeadlineMs(question.orchestratorChatId) / 60_000)
    const ownerMust = question.riskReasons.length > 0 && !autonomous
    // i18n-ignore: text for the main agent
    const lines = [
      `Question ${question.id} from this task's ${question.source === "child" ? "subagent" : "agent"}${question.source === "report" ? " (in its report)" : ""}:`,
      describeQuestions(question.questions),
      autonomous
        ? `${reminder ? "REMINDER, still unanswered: " : ""}${questionRoutingContextLine(routing)} Answer this one now with project_tasks action=answer {questionId: "${question.id}", text or answers, rationale} (action=questions with query searches earlier decisions)` +
          `${question.riskReasons.length ? `; the rules flagged it (${question.riskReasons.join(", ")}), so weigh the cost and reversibility and say why in the rationale` : ""}. ` +
          `Only if it needs something you physically cannot supply (a password, credential, 2FA code, access the owner must enter) call action=ask_owner. ` +
          `If you do nothing you are reminded again in ${minutes} minutes; it never goes to the owner by itself.`
        : legacyOwner
        ? `${reminder ? "REMINDER, still unanswered: " : ""}This question was routed straight to the owner under the old rules (${question.riskReasons.join(", ") || "owner policy"}); the owner has not answered. Do not leave it: if it really needs the owner (money, deleting, credentials, a product decision) call project_tasks action=ask_owner {questionId: "${question.id}", question, whyBlocking, options?} with ONE concrete question (it becomes an answerable card in this chat and on the task board); otherwise settle it with action=answer.`
        : ownerMust
        ? `${reminder ? "REMINDER, still unanswered: " : ""}The rules flagged it (${question.riskReasons.join(", ")}), so you may not decide it yourself: put it to the owner with project_tasks action=ask_owner {questionId: "${question.id}", question, whyBlocking, options?} with ONE concrete question and your recommendation. ` +
          `It becomes an answerable card in this chat and on the task board; do not repeat the question in text. The owner's answer reaches the task by itself. ` +
          `If you do nothing you are woken again in ${minutes} minutes; the task agent never asks the owner.`
        : `${reminder ? "REMINDER, still unanswered: " : ""}Answer it yourself with project_tasks action=answer {questionId: "${question.id}", text or answers, rationale} (action=questions with query searches earlier decisions): you have the brief and the owner's standing rules, so do not push it to the owner. ` +
          `Only if it really needs the owner (a real money move, deleting data, a product decision not yet made) call action=ask_owner {questionId, question, whyBlocking, options?} with ONE concrete question: it becomes an answerable card in this chat. ` +
          `If you do nothing you are woken again in ${minutes} minutes.`,
    ]
    if (!autonomous && !legacyOwner) lines.splice(1, 0, questionRoutingContextLine(routing))
    if (question.defaultAnswer) lines.push(`The agent's safe default: ${question.defaultAnswer}`)
    if (question.source !== "ask_user" && question.source !== "acp_permission") lines.push("The agent keeps working on the parts that do not depend on this answer.")
    this.host.enqueueForMain(question.orchestratorChatId, {
      kind: "question",
      text: formatTaskUpdate({ ...task, status: "needs_input", report: null, lastError: null, note: lines.join("\n") }),
      decision: true, taskId, questionId: question.id,
      ...(reminder ? { dedupeKey: `question-reminder:${question.id}` } : {}),
    })
  }

  /** Resolve a question. The first answer wins; an answer to a question nothing waits on goes to the task as a message. */
  async answer(input: AnswerInput): Promise<AnswerResult> {
    const question = getQuestion(input.questionId)
    if (!question) return { ok: false, error: "Question not found." }
    if (question.taskId === null) return this.answerMain(question, input)
    if (question.state === "cancelled") {
      // Closed meanwhile (the turn moved on, the task finished, a restart): the decision is not lost, it goes to the task as a plain message.
      const answers = answersFromText(question.questions, input)
      if (!answers) return { ok: false, error: "answer needs text (one question) or answers {question: answer}.", question }
      // i18n-ignore: message for the task agent
      const text = `Answer to a question that was already closed${input.by === "owner" ? " (from the owner)" : " (from the project's main chat)"}:\n${describeQuestions(question.questions)}\nAnswer: ${answerText(answers)}${input.rationale?.trim() ? `\nWhy: ${input.rationale.trim()}` : ""}`
      if (!this.host) return { ok: false, error: "The question was closed and no task host is available to deliver the answer.", question }
      if (!answerClosedQuestion(question.id, { answer: { answers }, answeredBy: input.by, rationale: input.rationale ?? null, now: this.options.now() })) {
        return { ok: false, error: "Someone answered this question a moment ago.", question: getQuestion(question.id) ?? question }
      }
      try {
        await this.host.sendToTask(question.taskId, text, originOf(input.by))
      } catch (error) {
        reopenClosedQuestion(question.id)
        return { ok: false, error: `The question was closed and the answer could not be sent as a message: ${error instanceof Error ? error.message : String(error)}`, question }
      }
      if (input.by === "owner") this.tellMainOwnerAnswered(question, answers)
      this.changed(question)
      return { ok: true, delivered: "message_closed", question: getQuestion(question.id) ?? question }
    }
    if (!UNANSWERED_STATES.includes(question.state)) {
      return { ok: false, error: `The question is already ${question.state}${question.answeredBy ? ` (by ${question.answeredBy})` : ""}.`, question }
    }
    // The hard rules and the owner's policy are code, not advice: the main agent does not answer what they gave to the owner
    // until it has put the question to them (ask_owner) and relays their words.
    // A blocked report that only matched a keyword is the main agent's to settle: only a question the rules or the policy flagged is held back.
    const flagged = question.riskReasons.length > 0 && (question.source !== "report" || question.riskReasons.some((reason) => reason === "owner_policy" || reason === "declared"))
    const ownerHeld = question.routedTo === "owner" || this.options.routing(question.orchestratorChatId) !== "autonomous"
    if (input.by === "main" && flagged && ownerHeld && !question.ownerQuestion) {
      return {
        ok: false, question,
        // i18n-ignore: text for the main agent
        error: `This question is the owner's (${question.riskReasons.join(", ")}). Put it to them with action=ask_owner {questionId, question, whyBlocking}: it becomes an answerable card in the main chat and their answer reaches the task by itself. Do not decide it yourself.`,
      }
    }
    // In «decides everything itself» every decision is logged with its why (the owner reads the log afterwards).
    if (input.by === "main" && !input.rationale?.trim() && this.options.routing(question.orchestratorChatId) === "autonomous") {
      return { ok: false, question, error: "In autonomous mode every answer needs a one-line rationale: call action=answer again with rationale (it goes to the decision log)." }
    }
    const answers = answersFromText(question.questions, input)
    if (!answers) return { ok: false, error: "answer needs text (one question) or answers {question: answer}.", question }
    const now = this.options.now()
    if (!settleQuestion(question.id, { state: "answered", answer: { answers }, answeredBy: input.by, rationale: input.rationale ?? null, now })) {
      return { ok: false, error: "Someone answered this question a moment ago.", question: getQuestion(question.id) ?? question }
    }
    const settled = getQuestion(question.id) ?? question
    if (input.by === "owner") this.tellMainOwnerAnswered(settled, answers)
    const live = question.toolUseId && this.options.respondLive
      ? this.options.respondLive(question.toolUseId, { approved: true, updatedInput: { questions: question.questions, answers } })
      : false
    if (live) {
      this.changed(question)
      return { ok: true, delivered: "live", question: settled }
    }
    // Nothing waits on it any more: the answer reaches the task as its next message.
    // i18n-ignore: message for the task agent
    const text = `Answer to your earlier question${input.by === "owner" ? " from the owner" : " from the project's main chat"} (your turn had ended, so it comes as a message):\n${describeQuestions(question.questions)}\nAnswer: ${answerText(answers)}${input.rationale ? `\nWhy: ${input.rationale}` : ""}\nContinue the task with this answer.`
    try {
      await this.host?.sendToTask(question.taskId, text, originOf(input.by))
    } catch (error) {
      reopenQuestion(question.id)
      return { ok: false, error: `The answer could not be delivered: ${error instanceof Error ? error.message : String(error)}`, question: getQuestion(question.id) ?? question }
    }
    this.changed(question)
    return { ok: true, delivered: "message", question: settled }
  }

  /**
   * The owner answered a question the main agent itself asked: the answer is a new turn of the main chat (the tool was answered
   * with a note long ago, nothing waits live). The main agent's own answer is refused: the question is the owner's.
   */
  private answerMain(question: TaskQuestion, input: AnswerInput): AnswerResult {
    if (!UNANSWERED_STATES.includes(question.state)) {
      return { ok: false, error: `The question is already ${question.state}${question.answeredBy ? ` (by ${question.answeredBy})` : ""}.`, question }
    }
    // i18n-ignore: error for the main agent
    if (input.by === "main") return { ok: false, question, error: "This is the question you put to the owner; only they answer it. Their answer arrives as a message." }
    const answers = answersFromText(question.questions, input)
    if (!answers) return { ok: false, error: "answer needs text (one question) or answers {question: answer}.", question }
    if (!this.host) return { ok: false, error: "No host is available to deliver the answer to the main chat.", question }
    if (!settleQuestion(question.id, { state: "answered", answer: { answers }, answeredBy: input.by === "default" ? "default" : "owner", rationale: input.rationale ?? null, now: this.options.now() })) {
      return { ok: false, error: "Someone answered this question a moment ago.", question: getQuestion(question.id) ?? question }
    }
    // i18n-ignore: text for the main agent
    const text = `The owner answered the question you asked with your question tool:\n${describeQuestions(question.questions)}\nAnswer: ${answerText(answers)}\nContinue with this answer.`
    try {
      this.host.enqueueForMain(question.orchestratorChatId, { kind: "question", decision: true, taskId: null, questionId: question.id, text })
    } catch (error) {
      reopenQuestion(question.id)
      return { ok: false, error: `The answer could not be delivered: ${error instanceof Error ? error.message : String(error)}`, question: getQuestion(question.id) ?? question }
    }
    return { ok: true, delivered: "message", question: getQuestion(question.id) ?? question }
  }

  /** The owner answered from a card: the main agent hears it with its next turn (no turn of its own; the task already has the answer). */
  private tellMainOwnerAnswered(question: TaskQuestion, answers: Record<string, string>): void {
    const task = question.taskId ? taskOf(question) : null
    if (!task || !this.host) return
    // i18n-ignore: text for the main agent
    this.host.enqueueForMain(question.orchestratorChatId, {
      kind: "question", decision: false, taskId: task.id, questionId: question.id,
      text: formatTaskUpdate({ ...task, status: "running", report: null, lastError: null, note: `The owner answered question ${question.id} from the card; the task already has the answer (no action needed):\n${describeQuestions(question.questions)}\nAnswer: ${answerText(answers)}` }),
    })
  }

  /** The main agent hands a question to the owner: one concrete question and why it blocks. */
  escalate(input: { questionId: string; question: string; whyBlocking?: string; options?: string[] }): { ok: true; question: TaskQuestion } | { ok: false; error: string } {
    const question = getQuestion(input.questionId)
    if (!question) return { ok: false, error: "Question not found." }
    if (!UNANSWERED_STATES.includes(question.state)) return { ok: false, error: `The question is already ${question.state}.` }
    // i18n-ignore: error for the main agent
    if (question.taskId === null) return { ok: false, error: "This is your own question and it is already with the owner." }
    const payload: OwnerQuestionPayload = { question: input.question.trim(), ...(input.whyBlocking ? { whyBlocking: input.whyBlocking.trim() } : {}), ...(input.options?.length ? { options: input.options } : {}) }
    if (!payload.question) return { ok: false, error: "ask_owner needs the one question to put to the owner." }
    markQuestionEscalated(question.id, payload, this.options.now())
    const task = taskOf(question)
    // A short pointer in the main chat: the answerable card sits right under it (and on the task board).
    if (task) this.host?.postStatus(task.orchestratorChatId, tm("srvMisc.orchestrator.questionEscalated", { title: task.title, question: oneLine(payload.question, 240) }))
    this.changed(question)
    this.notifyOwner(getQuestion(question.id))
    return { ok: true, question: getQuestion(question.id)! }
  }

  /**
   * The engine's side of a question ended without the broker: the owner answered from the card, skipped it, it timed
   * out or the turn was cancelled. Whatever already settled the row wins.
   */
  closed(input: { toolUseId: string; subChatId?: string; outcome: "answered" | "skipped" | "expired-stop" | "expired-continue" | "cancelled"; decision?: LiveAnswer }): void {
    const question = getQuestionByToolUse(input.toolUseId, input.subChatId)
    if (!question || !UNANSWERED_STATES.includes(question.state)) return
    const now = this.options.now()
    if (input.outcome === "answered") {
      const answers = (input.decision?.updatedInput as { answers?: unknown } | undefined)?.answers
      settleQuestion(question.id, { state: "answered", answer: { answers: answers ?? null }, answeredBy: "owner", now })
    } else if (input.outcome === "skipped") {
      settleQuestion(question.id, { state: "cancelled", answeredBy: "owner", rationale: input.decision?.message ?? null, now })
    } else if (input.outcome === "expired-continue") {
      if (this.defaultStands(question)) {
        // The tool went on with the agent's own default: the log says so, and the owner is told what was assumed.
        const text = question.defaultAnswer!.trim()
        const answers = { [question.questions[0]!.question]: matchOption(question.questions[0]!, text) }
        // i18n-ignore: rationale in the decision log
        settleQuestion(question.id, { state: "answered", answer: { answers }, answeredBy: "default", rationale: "[auto-default] no answer in time; the agent went on with its own safe default", now })
        this.announceDefault(question, text, Math.round((now - Math.max(question.escalatedAt ?? 0, question.createdAt)) / 60_000))
      } else {
        settleQuestion(question.id, { state: "cancelled", answeredBy: "timeout", now })
      }
    } else {
      // The turn ended with the question open (or was cancelled): it can still be answered, as a message.
      orphanQuestion(question.id)
    }
    this.changed(question)
  }

  /** A task's run ended or was replaced: the questions it held cannot be answered live any more. */
  orphanRun(filter: { subChatId?: string; runId?: string; taskId?: string }): number {
    return guard(() => {
      const count = markQuestionsOrphaned(filter)
      if (count && filter.taskId) this.host?.taskChanged(filter.taskId)
      return count
    }, 0)
  }

  /** A new turn of the task began: questions its earlier turn left hanging are moot. */
  supersedeOrphans(taskId: string): void {
    guard(() => { if (cancelOrphanedQuestions(taskId, this.options.now()) > 0) this.host?.taskChanged(taskId) }, undefined)
  }

  /** The task is over (finished, cancelled): its open questions are moot. */
  closeTask(taskId: string): void {
    guard(() => { if (cancelTaskQuestions(taskId, this.options.now()) > 0) this.host?.taskChanged(taskId) }, undefined)
  }

  /** Questions routed to the main agent whose deadline passed wake it again. Returns what was moved to the owner (nothing now: kept for the supervisor's signature). */
  expireDue(): TaskQuestion[] {
    return guard(() => this.escalateDue(), [])
  }

  private escalateDue(): TaskQuestion[] {
    const escalated: TaskQuestion[] = []
    const now = this.options.now()
    this.retellUntold(now)
    this.reassessOwnerQuestions(now)
    this.applyOwnerWaitDefaults(now)
    this.tellLegacyOwnerQuestions()
    for (const question of listDueQuestions(now)) {
      // The owner is never the fallback: a main-routed question the main agent left alone wakes it again with a fresh deadline.
      if (this.options.routing(question.orchestratorChatId) === "autonomous") {
        this.rewakeMain(question, now)
        continue
      }
      // A technical question with the agent's own safe default is not worth the owner's time: the default is applied, with a notice.
      // The default is the agent's own text: it is read against the hard rules too («overwrite the existing data» is not a safe default).
      if (question.risk === "normal" && question.defaultAnswer?.trim() && this.options.autoApplyDefault(question.orchestratorChatId) && !isRiskyDefault(question.defaultAnswer)) {
        // The main agent is in a long turn: it may not have read the question yet, so its silence is not an answer. Wait a little, a few times.
        const postponed = this.busyPostponed.get(question.id) ?? 0
        if (postponed < BUSY_MAIN_MAX_POSTPONES && this.host?.mainBusy?.(question.orchestratorChatId)) {
          this.busyPostponed.set(question.id, postponed + 1)
          rescheduleQuestionDeadline(question.id, now + BUSY_MAIN_POSTPONE_MS)
          continue
        }
        this.busyPostponed.delete(question.id)
        if (!this.applyingDefault.has(question.id)) {
          this.applyingDefault.add(question.id)
          void this.applyDefault(question).finally(() => this.applyingDefault.delete(question.id))
        }
        continue
      }
      this.rewakeMain(question, now)
    }
    this.remindOwner(now)
    return escalated
  }

  /**
   * A technical question the main agent has no inbox row for (the fast lane was cut off by a restart, or its responder hung)
   * is told to it now, instead of waiting for the deadline to hand it to the owner.
   */
  private retellUntold(now: number): void {
    for (const question of listPendingQuestions({})) {
      if (question.routedTo !== "main" || question.risk !== "normal" || question.taskId === null) continue
      if (this.fastLaneInFlight.has(question.id) || now - question.createdAt < FAST_LANE_RETELL_MS) continue
      if (this.toldMain.has(question.id) || hasInboxForQuestion(question.id)) continue
      this.tellMain(question.taskId, question)
    }
  }

  /**
   * The main agent has not answered by the deadline: it is woken again (a new, growing deadline, a reminder row), the owner is not asked.
   * The gap doubles each time and the wakes stop after REWAKE_MAX: a question of a finished task, or one the main agent chose to
   * leave (a flagged one), is not worth a turn every deadline. It stays open and visible on the card and the board.
   */
  private rewakeMain(question: TaskQuestion, now: number): void {
    const base = this.options.mainDeadlineMs(question.orchestratorChatId)
    const task = taskOf(question)
    if (question.taskId === null) return
    const count = readRewakes(question.id)
    if (!task || TERMINAL_TASK_STATUSES.includes(task.status) || count >= REWAKE_MAX) {
      rescheduleQuestionDeadline(question.id, now + REWAKE_IDLE_MS)
      return
    }
    writeRewakes(question.id, count + 1)
    if (rescheduleQuestionDeadline(question.id, now + Math.min(base * 2 ** count, Math.max(REWAKE_MAX_GAP_MS, base)))) this.tellMain(question.taskId, getQuestion(question.id) ?? question, true)
  }

  /** The deadline passed with the main agent silent: the agent's own default becomes the answer; if it cannot be delivered the owner is asked as before. */
  private async applyDefault(question: TaskQuestion, minutesOverride?: number): Promise<void> {
    const ownerWait = question.routedTo === "owner"
    const minutes = minutesOverride ?? Math.round(this.options.mainDeadlineMs(question.orchestratorChatId) / 60_000)
    const text = question.defaultAnswer!.trim()
    // i18n-ignore: rationale in the decision log
    const rationale = ownerWait
      ? `[auto-default] the owner did not answer for ${minutes} min; the agent's own safe default was applied (the owner can still change it)`
      : `[auto-default] no answer for ${minutes} min; the agent's own safe default was applied`
    const result = await this.answer({ questionId: question.id, by: ownerWait ? "default" : "main", text, rationale })
    if (!result.ok) {
      const fresh = getQuestion(question.id)
      if (fresh && UNANSWERED_STATES.includes(fresh.state) && !ownerWait) this.rewakeMain(fresh, this.options.now())
      return
    }
    this.announceDefault(question, text, minutes)
  }

  /** The visible note for an applied default: a line in the main chat (the owner reads it) and a row for the main agent. */
  private announceDefault(question: TaskQuestion, text: string, minutes: number): void {
    const task = taskOf(question)
    if (!task) return
    const line = tm("srvMisc.orchestrator.questionAutoApplied", { title: task.title, minutes: String(Math.max(1, minutes)), answer: oneLine(text, 200), question: oneLine(describeQuestions(question.questions), 240) })
    this.host?.postStatus(task.orchestratorChatId, line)
    this.host?.enqueueForMain(question.orchestratorChatId, {
      kind: "question", decision: false, taskId: task.id, questionId: question.id,
      text: formatTaskUpdate({ ...task, status: "running", report: null, lastError: null, note: line }),
    })
  }

  /** The agent's own default may stand in for an answer nobody gave: it is safe to apply unseen and the owner's policy is not «always ask me». */
  private defaultStands(question: TaskQuestion): boolean {
    if (!question.defaultAnswer?.trim() || question.questions.length !== 1) return false
    // A question the main agent put to the owner (ask_owner) is the owner's preference: no default path settles it.
    if (question.ownerQuestion) return false
    // A question still inside the main agent's deadline is the main agent's to answer, not the agent's own default's.
    if (question.routedTo === "main" && question.mainDeadlineAt !== null && this.options.now() < question.mainDeadlineAt) return false
    if (this.options.routing(question.orchestratorChatId) === "always-owner" || !this.options.autoApplyDefault(question.orchestratorChatId)) return false
    return canApplyDefaultUnseen(question.questions, question.defaultAnswer, question.riskReasons)
  }

  /** Engine hook: may the tool go on with the agent's default when its wait ran out (see engines/claude/approvals.ts). */
  defaultAllowed(input: { toolUseId: string; subChatId?: string }): boolean {
    return guard(() => {
      const question = getQuestionByToolUse(input.toolUseId, input.subChatId)
      return Boolean(question && UNANSWERED_STATES.includes(question.state) && this.defaultStands(question))
    }, false)
  }

  /**
   * A question that sat with the owner longer than ownerDefaultMs and has a safe default of the agent's own is settled with
   * it, so a task does not park for hours behind a sleeping owner. Real money or deleting, credentials, publishing and a
   * question the main agent itself put to the owner (ask_owner) are never settled this way.
   */
  private applyOwnerWaitDefaults(now: number): void {
    const wait = this.options.ownerDefaultMs
    if (!(wait > 0)) return
    for (const question of listOwnerWaitingQuestions()) {
      if (question.ownerQuestion || !this.defaultStands(question)) continue
      const since = Math.max(question.escalatedAt ?? 0, question.createdAt)
      if (now - since < wait || this.applyingDefault.has(question.id)) continue
      this.applyingDefault.add(question.id)
      void this.applyDefault(question, Math.round((now - since) / 60_000)).finally(() => this.applyingDefault.delete(question.id))
    }
  }

  /**
   * A question routed straight to the owner under the old rules (no ask_owner payload) stays visible to the owner as a card,
   * and the main agent is told once, with a turn of its own, to answer it or put one concrete question to the owner.
   */
  private tellLegacyOwnerQuestions(): void {
    for (const question of listOwnerWaitingQuestions()) {
      if (question.taskId === null || question.ownerQuestion || this.toldMain.has(question.id) || legacyTold(question.id)) continue
      this.toldMain.add(question.id)
      writeLegacyTold(question.id)
      this.tellMain(question.taskId, question)
    }
  }

  /**
   * An owner question stored under older rules (or by a looser reading) is read again with today's rules: one that is now
   * an ordinary technical question goes back to the main agent. A question the main agent put to the owner stays theirs.
   */
  private reassessOwnerQuestions(now: number): void {
    for (const question of listOwnerWaitingQuestions()) {
      if (question.taskId === null || question.risk !== "high" || question.ownerQuestion) continue
      if (question.riskReasons.some((reason) => reason === "owner_policy" || reason === "declared")) continue
      if (this.options.routing(question.orchestratorChatId) === "always-owner") continue
      if (assessQuestionRisk(question.questions).risk !== "normal") continue
      if (!rerouteQuestionToMain(question.id, now + this.options.mainDeadlineMs(question.orchestratorChatId))) continue
      const fresh = getQuestion(question.id)
      const task = taskOf(question)
      if (!fresh || !task) continue
      // i18n-ignore: note for the main agent
      this.host?.enqueueForMain(question.orchestratorChatId, {
        kind: "question", decision: false, taskId: task.id, questionId: question.id,
        text: formatTaskUpdate({ ...task, status: "needs_input", report: null, lastError: null, note: `Question ${question.id} was waiting for the owner under old rules; it reads as an ordinary technical question now, so it is yours again.` }),
      })
      this.tellMain(task.id, fresh)
      this.host?.taskChanged(task.id)
    }
  }

  /**
   * An owner-only question nobody has answered is shown again, with a growing gap (30 min, 1 h, 2 h ... at most a day), so a
   * question that waits for days is not posted 48 times a day. The state is in kv: a restart does not fire every old question at once.
   */
  private remindOwner(now: number): void {
    const every = this.options.ownerReminderMs
    if (!(every > 0)) return
    const waiting = listOwnerWaitingQuestions()
    for (const question of waiting) {
      const since = Math.max(question.escalatedAt ?? 0, question.createdAt)
      let state = readReminder(question.id)
      if (!state) {
        // First sight: a young question is reminded one gap after it began; one older than a gap (it predates this state) starts counting now.
        state = { at: now - since < every ? since : now, count: 0 }
        writeReminder(question.id, state)
      }
      const gap = Math.min(every * 2 ** state.count, Math.max(MAX_OWNER_REMINDER_MS, every))
      if (now - state.at < gap) continue
      writeReminder(question.id, { at: now, count: state.count + 1 })
      const task = taskOf(question)
      if (!task && question.taskId !== null) continue
      const text = oneLine(question.ownerQuestion?.question ?? describeQuestions(question.questions), 160)
      if (!task) {
        // The main agent's own question: a line in its chat, no task chain behind it.
        this.host?.postStatus(question.orchestratorChatId, tm("srvMisc.orchestrator.questionMainOwnerWaiting", { minutes: String(Math.round((now - since) / 60_000)), question: text }))
        this.notifyOwner(question)
        continue
      }
      const behind = guard(() => queuedDownstream(task.id, listTasks(task.orchestratorChatId, { limit: -1 })).length, 0)
      const minutesWaited = String(Math.round((now - since) / 60_000))
      // A question that holds other tasks says so once, with an answer the owner can give in a word.
      if (behind > 0) {
        // i18n-ignore: the suggested default is the agent's own text
        const suggest = question.defaultAnswer?.trim() ? ` Suggested: ${oneLine(question.defaultAnswer, 160)}` : ""
        this.host?.postStatus(task.orchestratorChatId, tm("srvMisc.orchestrator.questionOwnerWaitingChain", { title: task.title, minutes: minutesWaited, count: String(behind), question: text, suggest }))
      } else {
        this.host?.postStatus(task.orchestratorChatId, tm("srvMisc.orchestrator.questionOwnerWaiting", { title: task.title, minutes: minutesWaited, question: text }))
      }
      this.notifyOwner(question)
    }
  }

  pending(filter: { orchestratorChatId?: string; taskId?: string }): TaskQuestion[] {
    return guard(() => listPendingQuestions(filter), [])
  }

  /** The question a task's tool call asked, for the chunk the runner sees. */
  byToolUse(toolUseId: string, subChatId?: string): TaskQuestion | null {
    return guard(() => getQuestionByToolUse(toolUseId, subChatId), null)
  }

}

const legacyKey = (questionId: string) => `question_legacy_told:${questionId}`
function legacyTold(questionId: string): boolean {
  try { return Boolean(kv.get(legacyKey(questionId))) } catch { return false }
}
function writeLegacyTold(questionId: string): void {
  try { kv.set(legacyKey(questionId), "1") } catch { /* best effort */ }
}

function readRewakes(questionId: string): number {
  try { return Number(kv.get(rewakeKey(questionId))) || 0 } catch { return 0 }
}
function writeRewakes(questionId: string, count: number): void {
  try { kv.set(rewakeKey(questionId), String(count)) } catch { /* best effort */ }
}

function readReminder(questionId: string): { at: number; count: number } | null {
  try {
    const stored = kv.getJson<{ at?: number; count?: number }>(reminderKey(questionId))
    return stored && Number.isFinite(stored.at) ? { at: Number(stored.at), count: Number(stored.count) || 0 } : null
  } catch { return null }
}

function writeReminder(questionId: string, state: { at: number; count: number }): void {
  try { kv.setJson(reminderKey(questionId), state) } catch { /* best effort: the next sweep tries again */ }
}

/** The lifecycle calls the runner makes never break a task: a question store that fails is logged and skipped. */
function guard<T>(work: () => T, fallback: T): T {
  try {
    return work()
  } catch (error) {
    console.warn("[question-broker]", error instanceof Error ? error.message : error)
    return fallback
  }
}

/** The task a question belongs to; null for the main agent's own question (no task) or a task that is gone. */
function taskOf(question: Pick<TaskQuestion, "taskId">) {
  return question.taskId ? getTask(question.taskId) : null
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

/** The shape the engines pass (`ask-user-question` questions) read as stored questions; anything else is dropped. */
export function normalizeQuestions(raw: unknown): StoredQuestion[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((item): StoredQuestion[] => {
    const entry = item as { question?: unknown; header?: unknown; options?: unknown; multiSelect?: unknown } | null
    if (!entry || typeof entry.question !== "string" || !entry.question.trim()) return []
    const options = Array.isArray(entry.options)
      ? entry.options.flatMap((option): Array<{ label: string; description?: string }> => {
          const o = option as { label?: unknown; description?: unknown } | null
          return o && typeof o.label === "string" ? [{ label: o.label, ...(typeof o.description === "string" && o.description ? { description: o.description } : {}) }] : []
        })
      : []
    return [{ question: entry.question, ...(typeof entry.header === "string" ? { header: entry.header } : {}), ...(options.length ? { options } : {}), ...(entry.multiSelect === true ? { multiSelect: true } : {}) }]
  })
}

export const questionBroker = new QuestionBroker({
  fastResponder: oneShotFastResponder,
  respondLive: (toolUseId, answer) => respondToolApproval({ toolUseId, ...answer }),
})

/** Connect the engines' question round trip (engines/claude/approvals.ts) to a broker. */
export function installQuestionHooks(broker: QuestionBroker): void {
  setQuestionHooks({
    opened: (question) => {
      const questions = normalizeQuestions(question.questions)
      if (!questions.length) return false
      return broker.open({
        subChatId: question.subChatId, runId: question.runId, rootRunId: question.rootRunId, toolUseId: question.toolUseId,
        source: question.source, questions, declared: question.declared,
      }) !== null
    },
    mainAsk: (question) => {
      const questions = normalizeQuestions(question.questions)
      if (!questions.length) return false
      return guard(() => broker.openMain({ subChatId: question.subChatId, runId: question.runId, toolUseId: question.toolUseId, questions, defaultAnswer: question.declared?.default ?? null }) !== null, false)
    },
    defaultAllowed: (question) => broker.defaultAllowed(question),
    closed: (question) => broker.closed(question),
  })
}

installQuestionHooks(questionBroker)
