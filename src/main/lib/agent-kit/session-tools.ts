/**
 * The tools an API agent has for talking to the owner, shaped like Claude Code's: AskUserQuestion (the card with
 * options, answered through the QuestionBroker like every engine's questions) and ExitPlanMode (the plan card of
 * plan mode: the call is answered calmly and the turn ends, the owner approves the plan from the card).
 */
import { tool } from "ai"
import { z } from "zod"
import { askOwnerQuestion } from "../engines/claude/approvals"
import { EXIT_PLAN_MODE_DENIAL } from "../permissions/policy"
import { ASK_USER_CONTINUE_MESSAGE, ASK_USER_STOP_MESSAGE, getAskUserWait } from "../runs/ask-user-wait"
import type { UIMessageChunk } from "../claude/types"

export interface AskUserContext {
  /** The sub-chat the question belongs to (the broker routes by it). */
  subChatId: string
  runId: string
  emit: (chunk: UIMessageChunk) => unknown
  signal: AbortSignal
  /** The wait ran out in «stop» mode: the turn must end after this step. */
  stopTurn: () => void
}

const questionSchema = z.object({
  question: z.string().min(1).describe("The complete question, ending with a question mark."),
  header: z.string().max(40).optional().describe("A very short label (a few words)."),
  options: z.array(z.object({ label: z.string().min(1), description: z.string().optional() })).max(8).optional().describe("The answers you can act on; the owner can also type their own."),
  multiSelect: z.boolean().optional(),
})

/** Call ids of the questions that are open now (all chats). */
const OPEN_QUESTION_IDS = new Map<string, Promise<void>>()

/** AskUserQuestion: ask the owner a question and wait for the answer inside the turn. */
export function createAskUserQuestionTool(context: AskUserContext) {
  return tool({
    description: "Ask the owner a question when a wrong guess would be costly and the answer decides what you do. Ask ONE question per call (only the first reaches the owner), give the options you can act on, and wait: the answer comes back as this tool's result. Do not ask what you can find out by reading the project.",
    inputSchema: z.object({ questions: z.array(questionSchema).min(1).max(4) }),
    execute: async ({ questions }, callOptions) => {
      const toolUseId = (callOptions as { toolCallId?: string } | undefined)?.toolCallId ?? crypto.randomUUID()
      // The broker keys a pending question by the call id, and a local model often numbers its calls `call_0`, `call_1`
      // in every chat: a second question with an id that is still open waits for the first instead of replacing it.
      while (OPEN_QUESTION_IDS.has(toolUseId)) {
        if (context.signal.aborted) return "Turn cancelled"
        await Promise.race([OPEN_QUESTION_IDS.get(toolUseId)!, new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }))])
      }
      let release!: () => void
      OPEN_QUESTION_IDS.set(toolUseId, new Promise<void>((resolve) => { release = resolve }))
      try { return await ask(toolUseId, questions) } finally { OPEN_QUESTION_IDS.delete(toolUseId); release() }
    },
  })

  async function ask(toolUseId: string, questions: Array<z.infer<typeof questionSchema>>) {
    {
      const normalised = questions.map((q) => ({
        question: q.question,
        header: q.header ?? "Question",
        options: (q.options ?? []).map((option) => ({ label: option.label, description: option.description ?? "" })),
        multiSelect: q.multiSelect ?? false,
      }))
      const response = await askOwnerQuestion({
        subChatId: context.subChatId, toolUseId, questions: normalised, emit: context.emit, source: "ask_user", runId: context.runId, signal: context.signal,
      })
      const report = (result: unknown) => context.emit({ type: "ask-user-question-result", toolUseId, result } as unknown as UIMessageChunk)
      if (!response.approved) {
        const message = response.message || "Skipped"
        report(message)
        if (!response.expired) return message
        // The owner's default was applied: the agent goes on with it, the turn is not stopped.
        if (response.proceedDefault) return message
        // Out of time: «continue» lets the agent go on with a safe default, «stop» ends the turn with the question open.
        if (getAskUserWait().onTimeout === "stop" || (response as { forceStop?: boolean }).forceStop) { context.stopTurn(); return ASK_USER_STOP_MESSAGE }
        return ASK_USER_CONTINUE_MESSAGE
      }
      const answers = (response.updatedInput as { answers?: unknown } | undefined)?.answers
      report({ answers })
      return { answers }
    }
  }
}

/** ExitPlanMode: the plan is ready. The owner approves it from the plan card; the model ends its turn. */
export function createExitPlanModeTool() {
  return tool({
    description: "Call this when the plan is written (to the Markdown plan file) and ready for the owner to approve. Pass the plan text. Then end your turn: the owner approves it in the plan card.",
    inputSchema: z.object({ plan: z.string().optional().describe("The plan, in Markdown.") }),
    execute: async () => EXIT_PLAN_MODE_DENIAL,
  })
}
