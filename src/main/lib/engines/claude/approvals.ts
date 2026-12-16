/**
 * Claude tool permissions: plan-mode restrictions and the AskUserQuestion
 * round trip (the renderer answers through `claude.respondToolApproval`).
 */
import { devServerCapRefusal } from "../../agent-processes/tools"
import { EXIT_PLAN_MODE_DENIAL, planModeDenial } from "../../permissions/policy"
import { captureInDecision } from "../../secrets/safety-net"
import type { UIMessageChunk } from "../../claude/types"
import { describeChildMessages, takeChildMessages } from "../../subagents/child-mailbox"
import { ASK_USER_CONTINUE_MESSAGE, ASK_USER_STOP_MESSAGE, ASK_USER_ROUTED_WAIT_CAP_MS, askUserProceedMessage, getAskUserWait, type AskUserWait } from "../../runs/ask-user-wait"
import { deriveDeclaredDefault } from "../../project-orchestrator/question-default"
import { canApplyDefaultUnseen } from "../../project-orchestrator/question-risk"

export interface ToolApprovalDecision {
  approved: boolean
  message?: string
  updatedInput?: unknown
}

const pendingToolApprovals = new Map<string, { subChatId: string; resolve: (decision: ToolApprovalDecision & { expired?: boolean; forceStop?: boolean }) => void }>()

/** Where a question came from (the broker's `source`, project-orchestrator/question-store.ts). */
export type QuestionOrigin = "ask_user" | "acp_permission" | "child" | "api_agent"

/**
 * The QuestionBroker's view of a question the engine is waiting on (project-orchestrator/question-broker.ts sets it).
 * `opened` runs before the card is shown (the question is stored before anything blocks); `closed` when the engine's
 * wait ended some other way than the broker's own answer.
 */
export interface QuestionHooks {
  /** True when the broker took the question (a project task's or its child's); false: nobody routes it. */
  opened(question: { subChatId: string; toolUseId: string; questions: unknown; source: QuestionOrigin; runId?: string | null; rootRunId?: string | null; declared?: { risk?: unknown; default?: string | null } }): boolean
  /**
   * The project's main agent used its own question tool (a chat with no task): the broker stores the question as the owner's
   * (card, board, Telegram) and returns true; the tool is then answered at once with a note, never held. False: not a main chat.
   */
  mainAsk?(question: { subChatId: string; toolUseId: string; questions: unknown; source: QuestionOrigin; runId?: string | null; declared?: { default?: string | null } }): boolean
  /** May the agent's own default stand in for an answer nobody gave (the stored question's rules and the owner's policy decide); absent: the default is read against the hard rules only. */
  defaultAllowed?(question: { toolUseId: string; subChatId: string }): boolean
  closed(question: { toolUseId: string; subChatId: string; outcome: "answered" | "skipped" | "expired-stop" | "expired-continue" | "cancelled"; decision?: ToolApprovalDecision }): void
}

let questionHooks: QuestionHooks | null = null
export function setQuestionHooks(hooks: QuestionHooks | null): void {
  questionHooks = hooks
}
function notifyClosed(...args: Parameters<QuestionHooks["closed"]>): void {
  try { questionHooks?.closed(...args) } catch (error) { console.warn("[approvals] question hook failed:", error instanceof Error ? error.message : error) }
}

/** The questions as the risk rules read them (the `ask-user-question` shape; anything else reads as no text). */
function questionsForRisk(raw: unknown): Array<{ question?: string; header?: string; options?: Array<{ label?: string; description?: string }> }> {
  return Array.isArray(raw) ? raw.filter((item) => item && typeof item === "object") as never : []
}

function safeCall<T>(work: () => T, fallback: T): T {
  try { return work() } catch { return fallback }
}

/** What a subagent is told when its question reaches nobody. */
// i18n-ignore: message for the model
const CHILD_NOBODY_TO_ASK =
  "Nobody can answer questions here. Choose the safest reversible default, continue with it, and say clearly what you assumed in your final answer."

/** The scope a subagent's questions are kept under (not the parent's sub-chat: a child outlives its parent's turn). */
export const childQuestionScope = (runId: string) => `child:${runId}`

/** The stored result of a question nobody answered in time (the renderer shows it as «время ответа истекло»). */
const ASK_USER_TIMED_OUT = "Timed out"

export { EXIT_PLAN_MODE_DENIAL }

/** What the main agent is told when its question went to the owner as a card instead of holding the turn. */
// i18n-ignore: message for the model
export const MAIN_ASK_NOTE =
  "Your question was sent to the owner as an answerable card (main chat, project board, Telegram); do not wait for it. " +
  "The answer will arrive as a separate message that starts a new turn. Continue with the work that does not depend on it, then end your turn."

/** The turn's own message when the owner writes instead of answering: the wait ends and the turn stops, the question stays open. */
export const OWNER_WROTE_NOTE = "The owner wrote a new message instead of answering. This turn ends here; their message comes next and the question stays open."

/** The questions a sub-chat's turn waits on, if any (an answer or a new message may settle them). */
export function hasPendingQuestion(subChatId: string): boolean {
  for (const pending of pendingToolApprovals.values()) if (pending.subChatId === subChatId) return true
  return false
}

/**
 * The owner sent a new message to a chat whose turn waits for the answer to a question: the wait ends as a stop (the question
 * stays open and answerable as a message), so the message is not stuck behind a wait that may last for hours. Returns how many waits ended.
 */
export function releasePendingQuestions(subChatId: string): number {
  let released = 0
  for (const [toolUseId, pending] of [...pendingToolApprovals]) {
    if (pending.subChatId !== subChatId) continue
    pendingToolApprovals.delete(toolUseId)
    pending.resolve({ approved: false, message: OWNER_WROTE_NOTE, expired: true, forceStop: true })
    notifyClosed({ toolUseId, subChatId, outcome: "expired-stop" })
    released += 1
  }
  return released
}

/** Resolve every pending question (of one sub-chat, or all) as denied. */
export function clearPendingApprovals(message: string, subChatId?: string): void {
  for (const [toolUseId, pending] of [...pendingToolApprovals]) {
    if (subChatId && pending.subChatId !== subChatId) continue
    pendingToolApprovals.delete(toolUseId)
    pending.resolve({ approved: false, message })
    notifyClosed({ toolUseId, subChatId: pending.subChatId, outcome: "cancelled" })
  }
}

/** The renderer's answer to an AskUserQuestion; false when the question is no longer pending. */
export function respondToolApproval(input: { toolUseId: string } & ToolApprovalDecision): boolean {
  const pending = pendingToolApprovals.get(input.toolUseId)
  if (!pending) return false
  // The owner may type a key into an answer: it goes to the vault, the model gets the {{secret:NAME}} token.
  const safe = captureInDecision(pending.subChatId, input)
  pendingToolApprovals.delete(input.toolUseId)
  const decision = { approved: safe.approved, message: safe.message, updatedInput: safe.updatedInput }
  pending.resolve(decision)
  notifyClosed({ toolUseId: input.toolUseId, subChatId: pending.subChatId, outcome: safe.approved ? "answered" : "skipped", decision })
  return true
}

/**
 * Put a question to the owner: the `ask-user-question` part opens the dialog,
 * the answer comes back through `respondToolApproval`; no answer within the
 * wait is reported as timed out. Claude's AskUserQuestion and the questions of
 * ACP agents (engines/acp/agent-client.ts) both ask through here.
 */
export function askOwnerQuestion(context: {
  subChatId: string
  toolUseId: string
  questions: unknown
  emit: (chunk: UIMessageChunk) => unknown
  /** The wait for the answer; the stored setting (Settings, runs/ask-user-wait.ts) when omitted. */
  wait?: () => AskUserWait
  /** Where the question came from (the broker keeps it); Claude's AskUserQuestion when omitted. */
  source?: QuestionOrigin
  /** The run that asks (a child's own run id, for the broker to find its root task). */
  runId?: string | null
  /** The turn's abort signal: when it fires the question is dropped at once, not when the turn finishes tearing down. */
  signal?: AbortSignal
  /** The default the agent named for this question (an explicit `default` field); else it is read from the question's own text. */
  default?: unknown
  /** False: no default is ever applied on timeout (the engine cannot carry a default text, e.g. an ACP option list). */
  applyDefault?: boolean
}): Promise<ToolApprovalDecision & { expired?: boolean; proceedDefault?: string; forceStop?: boolean; detached?: boolean }> {
  const { toolUseId } = context
  // The project's main agent never holds its turn on a question: it goes to the owner as a card (broker, Telegram, board) and the tool answers at once.
  if ((context.source ?? "ask_user") === "ask_user" || context.source === "acp_permission") {
    const detached = safeCall(() => questionHooks?.mainAsk?.({ subChatId: context.subChatId, toolUseId, questions: context.questions, source: context.source ?? "ask_user", runId: context.runId ?? null, declared: { default: deriveDeclaredDefault(context.questions, context.default) } }) === true, false)
    if (detached) {
      // `routed`: no native dialog; the owner-question card of the main chat is the one place that asks.
      context.emit({ type: "ask-user-question", toolUseId, questions: context.questions, routed: true } as UIMessageChunk)
      return Promise.resolve({ approved: false, message: MAIN_ASK_NOTE, detached: true })
    }
  }
  let wait = (context.wait ?? getAskUserWait)()
  const declaredDefault = context.applyDefault === false ? null : deriveDeclaredDefault(context.questions, context.default)
  // The broker stores (and routes) the question before the card exists and before anything blocks.
  let routed = false
  try {
    routed = questionHooks?.opened({ subChatId: context.subChatId, toolUseId, questions: context.questions, source: context.source ?? "ask_user", runId: context.runId ?? null, declared: { default: declaredDefault } }) === true
  } catch (error) {
    console.warn("[approvals] question hook failed:", error instanceof Error ? error.message : error)
  }
  // A subagent outside a project task has nobody to ask: it is told so at once, with no card nobody would see.
  if ((context.source === "child" || context.source === "api_agent") && !routed) return Promise.resolve({ approved: false, message: CHILD_NOBODY_TO_ASK })
  // A task's question is stored and routed by the broker, so it survives the turn: the tool does not hold the run for hours
  // (a 6 h park of a task that asked at night), it ends after a short wait and the question stays open as a message.
  if (routed && wait.timeoutMs !== null && wait.timeoutMs > ASK_USER_ROUTED_WAIT_CAP_MS) wait = { ...wait, timeoutMs: ASK_USER_ROUTED_WAIT_CAP_MS }
  // `routed`: the broker holds the question for the main agent; the task chat shows no card for it (only the main chat does, if the main agent puts it to the owner).
  context.emit({ type: "ask-user-question", toolUseId, questions: context.questions, ...(routed ? { routed: true } : {}) } as UIMessageChunk)
  return new Promise<ToolApprovalDecision & { expired?: boolean; proceedDefault?: string; forceStop?: boolean }>((resolve) => {
    let timeoutId: NodeJS.Timeout | null = null
    const onAbort = () => {
      // A cancelled or redirected turn: an answer arriving now must not report itself delivered.
      if (!pendingToolApprovals.has(toolUseId)) return
      pendingToolApprovals.delete(toolUseId)
      finish({ approved: false, message: "Turn cancelled" })
      notifyClosed({ toolUseId, subChatId: context.subChatId, outcome: "cancelled" })
    }
    const finish = (decision: ToolApprovalDecision & { expired?: boolean; proceedDefault?: string; forceStop?: boolean }) => {
      if (timeoutId) clearTimeout(timeoutId)
      context.signal?.removeEventListener("abort", onAbort)
      resolve(decision)
    }
    if (wait.timeoutMs !== null) {
      timeoutId = setTimeout(() => {
        pendingToolApprovals.delete(toolUseId)
        // The UI keeps the question on screen as expired: answering it now sends an ordinary message.
        // The agent named a default that is safe to apply unseen: it goes on with it instead of stopping (and says so in its report).
        const allowed = declaredDefault
          ? (routed && questionHooks?.defaultAllowed ? safeCall(() => questionHooks!.defaultAllowed!({ toolUseId, subChatId: context.subChatId }), false) : canApplyDefaultUnseen(questionsForRisk(context.questions), declaredDefault))
          : false
        const proceed = allowed ? declaredDefault : null
        if (proceed) {
          finish({ approved: false, message: askUserProceedMessage(proceed), expired: true, proceedDefault: proceed })
          notifyClosed({ toolUseId, subChatId: context.subChatId, outcome: "expired-continue" })
          return
        }
        context.emit({ type: "ask-user-question-timeout", toolUseId } as UIMessageChunk)
        // A routed question with no default to apply is the owner's (or the main agent's) to answer: the turn ends with it open
        // whatever «continue» the owner chose for plain questions, never goes on past it by its own guess.
        const forceStop = routed
        finish({ approved: false, message: ASK_USER_TIMED_OUT, expired: true, ...(forceStop ? { forceStop: true } : {}) })
        notifyClosed({ toolUseId, subChatId: context.subChatId, outcome: wait.onTimeout === "stop" || forceStop ? "expired-stop" : "expired-continue" })
      }, wait.timeoutMs)
      timeoutId.unref?.()
    }
    pendingToolApprovals.set(toolUseId, { subChatId: context.subChatId, resolve: finish })
    if (context.signal?.aborted) onAbort()
    else context.signal?.addEventListener("abort", onAbort, { once: true })
  })
}

type PermissionResult =
  | { behavior: "allow"; updatedInput: unknown }
  /** `interrupt` ends the turn instead of letting the model go on after the refusal. */
  | { behavior: "deny"; message: string; interrupt?: boolean }

/**
 * The SDK's `canUseTool`: plan mode only edits .md files and never leaves the
 * plan; AskUserQuestion waits for the renderer's answer as long as the owner
 * chose in Settings (runs/ask-user-wait.ts) and mirrors the result into the
 * accumulated tool part and the stream. Out of time, the turn either ends with
 * the question still answerable (the answer then starts a new turn) or the
 * model is told to go on with the safest reversible default.
 */
export function createCanUseTool(context: {
  mode: "plan" | "agent"
  subChatId: string
  emit: (chunk: UIMessageChunk) => unknown
  /** The turn's accumulated parts (the AskUserQuestion part is updated in place). */
  parts: any[]
  /** The wait for an answer; the stored setting when omitted. */
  askUserWait?: () => AskUserWait
  /** The wait ran out in "stop" mode: the engine must end this turn. */
  stopTurn?: () => void
  /** The run's own abort signal: cancelling or replacing the run ends a question wait too (the SDK's per-call signal does not always fire). */
  signal?: AbortSignal
}) {
  return async (toolName: string, toolInput: Record<string, unknown>, options: { toolUseID: string; signal?: AbortSignal }): Promise<PermissionResult> => {
    if (context.mode === "plan") {
      // The rules are shared with the API agent (permissions/policy.ts).
      const denial = planModeDenial(toolName, toolInput)
      if (denial) return { behavior: "deny", message: denial }
    }
    if (toolName === "Bash") {
      // A project at its dev-server limit gets the reason instead of one more server (agent-processes/tools.ts).
      const refusal = devServerCapRefusal(context.subChatId, toolInput.command)
      if (refusal) return { behavior: "deny", message: refusal }
    }
    if (toolName !== "AskUserQuestion") return { behavior: "allow", updatedInput: toolInput }

    const { toolUseID } = options
    const wait = (context.askUserWait ?? getAskUserWait)()
    const response = await askOwnerQuestion({
      subChatId: context.subChatId, toolUseId: toolUseID, questions: (toolInput as any).questions, emit: context.emit, wait: () => wait,
      signal: context.signal && options.signal ? AbortSignal.any([context.signal, options.signal]) : context.signal ?? options.signal,
      default: (toolInput as any).default,
    })
    const askToolPart = context.parts.find((part) => part.toolCallId === toolUseID && part.type === "tool-AskUserQuestion")
    if (!response.approved) {
      const errorMessage = response.message || "Skipped"
      if (askToolPart) {
        askToolPart.result = errorMessage
        askToolPart.state = "result"
      }
      context.emit({ type: "ask-user-question-result", toolUseId: toolUseID, result: errorMessage } as unknown as UIMessageChunk)
      // The question went to the owner as a card: the turn goes on (it must not stop on it).
      if (response.detached) return { behavior: "deny", message: errorMessage }
      if (!response.expired) return { behavior: "deny", message: errorMessage }
      if (response.proceedDefault) return { behavior: "deny", message: errorMessage }
      if (wait.onTimeout === "continue" && !response.forceStop) return { behavior: "deny", message: ASK_USER_CONTINUE_MESSAGE }
      context.stopTurn?.()
      return { behavior: "deny", message: ASK_USER_STOP_MESSAGE, interrupt: true }
    }
    const answerResult = { answers: (response.updatedInput as any)?.answers }
    if (askToolPart) {
      askToolPart.result = answerResult
      askToolPart.state = "result"
    }
    context.emit({ type: "ask-user-question-result", toolUseId: toolUseID, result: answerResult } as unknown as UIMessageChunk)
    return { behavior: "allow", updatedInput: response.updatedInput }
  }
}

/**
 * A subagent child's `canUseTool`: every tool is allowed, except that its AskUserQuestion goes to the project's main
 * agent through the broker (by the child's root task), not auto-allowed with no answers and not to the parent that
 * waits for it. A question nobody can answer, or that timed out, tells the child to continue with a safe default.
 */
export function createChildCanUseTool(context: {
  runId: string
  emit: (chunk: UIMessageChunk) => unknown
  signal?: AbortSignal
  askUserWait?: () => AskUserWait
}) {
  return async (toolName: string, toolInput: Record<string, unknown>, options?: { toolUseID?: string; signal?: AbortSignal }): Promise<PermissionResult> => {
    // The main agent wrote to this child (subagent_send): it reads it now, and repeats the call if it is still needed.
    const mail = takeChildMessages(context.runId)
    if (mail.length) return { behavior: "deny", message: `${describeChildMessages(mail)}\nThis tool call was held back so you read the message first; repeat it if it is still needed.` }
    if (toolName !== "AskUserQuestion") return { behavior: "allow", updatedInput: toolInput }
    const toolUseId = options?.toolUseID ?? crypto.randomUUID()
    const response = await askOwnerQuestion({
      subChatId: childQuestionScope(context.runId), toolUseId, questions: (toolInput as any).questions, emit: context.emit,
      wait: context.askUserWait, source: "child", runId: context.runId, signal: options?.signal ?? context.signal, default: (toolInput as any).default,
    })
    const report = (result: unknown) => context.emit({ type: "ask-user-question-result", toolUseId, result } as unknown as UIMessageChunk)
    if (!response.approved) {
      const message = response.proceedDefault ? response.message! : response.expired ? ASK_USER_CONTINUE_MESSAGE : response.message || "Skipped"
      if (response.message !== CHILD_NOBODY_TO_ASK) report(response.message || "Skipped")
      return { behavior: "deny", message }
    }
    report({ answers: (response.updatedInput as any)?.answers })
    return { behavior: "allow", updatedInput: response.updatedInput }
  }
}
