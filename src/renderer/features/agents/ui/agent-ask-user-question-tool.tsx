"use client"

import { memo } from "react"
import { useT } from "../../../lib/i18n"
import { useAtomValue } from "jotai"
import { SnakeAnim } from "../../../components/ui/snake"
import { TextShimmer } from "../../../components/ui/text-shimmer"
import { QuestionIcon } from "../../../components/ui/icons"
import {
  QUESTIONS_SKIPPED_MESSAGE,
  QUESTIONS_TIMED_OUT_MESSAGE,
  askUserQuestionResultsAtom,
  pendingUserQuestionsAtom,
} from "../atoms"
import { areAskUserQuestionPropsEqual } from "./agent-tool-utils"
import { useQuestionHolder } from "../../project-orchestrator/question-holder"

interface AgentAskUserQuestionToolProps {
  input: {
    questions?: Array<{
      question: string
      header: string
      options: Array<{ label: string; description: string }>
      multiSelect: boolean
    }>
  }
  result?:
    | {
        questions?: unknown
        answers?: Record<string, string>
      }
    | string
  errorText?: string
  state: "call" | "result"
  isError?: boolean
  isStreaming?: boolean // Whether the message is currently streaming
  toolCallId?: string // Tool call ID for looking up real-time results
  /** The chat the question was asked in: a task chat shows who the question waits for. */
  chatId?: string
}

export const AgentAskUserQuestionTool = memo(function AgentAskUserQuestionTool({
  input,
  result,
  errorText,
  state,
  isError,
  isStreaming,
  toolCallId,
  chatId,
}: AgentAskUserQuestionToolProps) {
  const t = useT()
  const holder = useQuestionHolder(chatId, toolCallId, state === "call" || Boolean(isError))
  const holderText = holder ? t(holder === "main" ? "chatTools.askTool.withMain" : "chatTools.askTool.withOwner") : null
  const questions = input?.questions ?? []
  const questionCount = questions.length

  // Get real-time results from atom (for immediate updates before DB sync)
  const resultsMap = useAtomValue(askUserQuestionResultsAtom)
  const realtimeResult = toolCallId ? resultsMap.get(toolCallId) : undefined

  // Check if the question dialog is currently shown for this tool
  const pendingQuestionsMap = useAtomValue(pendingUserQuestionsAtom)
  const isDialogShown = toolCallId
    ? Array.from(pendingQuestionsMap.values()).some(q => q.toolUseId === toolCallId)
    : false

  // Use realtime result if available, otherwise fall back to prop
  const effectiveResult = realtimeResult ?? result

  // For errors, SDK stores errorText separately - use it to detect skip/timeout
  const effectiveErrorText =
    errorText || (typeof effectiveResult === "string" ? effectiveResult : undefined)

  // Extract answers for display
  const answers =
    effectiveResult && typeof effectiveResult === "object" && "answers" in effectiveResult
      ? (effectiveResult as { answers?: Record<string, string> }).answers
      : null

  // Determine status
  const isSkipped = effectiveErrorText === QUESTIONS_SKIPPED_MESSAGE
  const isTimedOut = effectiveErrorText === QUESTIONS_TIMED_OUT_MESSAGE
  const isCompleted =
    state === "result" && answers && !isSkipped && !isTimedOut && !isError

  // Show loading state if:
  // 1. No questions yet (still streaming input)
  // 2. Streaming but dialog not yet shown (waiting for ask-user-question chunk)
  if (state === "call" && (questionCount === 0 || (isStreaming && !isDialogShown))) {
    return (
      <div className="flex items-center gap-2 py-1 px-2 text-meta text-muted-foreground">
        <SnakeAnim kind="question" size={16} />
        <TextShimmer className="text-meta" duration={1.5}>
          {t("chatTools.askTool.asking")}
        </TextShimmer>
      </div>
    )
  }

  // Show skipped/timed out state
  if (state === "result" && (isSkipped || isTimedOut)) {
    const firstQuestion = questions[0]?.header || questions[0]?.question
    return (
      <div className="flex items-center gap-2 py-1 px-2 text-meta text-muted-foreground">
        <span>{firstQuestion || t("chatTools.askTool.question")}</span>
        <span className="text-muted-foreground">•</span>
        <span>{isTimedOut ? t("chatTools.askTool.timedOut") : t("chatTools.askTool.skipped")}</span>
      </div>
    )
  }

  // A task agent's question was taken over by the broker: the engine's rejected-tool boilerplate is not the question, the main chat holds it.
  if (state === "result" && isError && holder) {
    return (
      <div className="flex items-center gap-2 py-1 px-2 text-meta text-muted-foreground">
        <QuestionIcon className="h-3.5 w-3.5 shrink-0" />
        <span>{t("chatTools.askTool.passedToMain")}</span>
      </div>
    )
  }

  // Show error state
  if (state === "result" && isError) {
    return (
      <div className="flex items-center gap-2 py-1 px-2 text-meta text-muted-foreground">
        <span>{t("chatTools.askTool.question")}</span>
        <span className="text-muted-foreground">•</span>
        <span className="text-negative">{effectiveErrorText || t("chatTools.askTool.error")}</span>
      </div>
    )
  }

  // Show completed state with card layout
  if (isCompleted && answers) {
    const entries = Object.entries(answers)
    if (entries.length === 0) {
      return (
        <div className="flex items-center gap-2 py-1 px-2 text-meta text-muted-foreground">
          <span>{t("chatTools.askTool.answerReceived")}</span>
        </div>
      )
    }

    return (
      <div className="rounded-lg border border-hairline bg-muted/30 overflow-hidden mx-2">
        {/* Header */}
        <div className="flex items-center gap-2 pl-2 pr-2 h-7 border-b border-hairline">
          <QuestionIcon className="w-4 h-4 text-muted-foreground" />
          <span className="text-meta text-muted-foreground">
            {entries.length === 1 ? t("chatTools.askTool.answer") : t("chatTools.askTool.answers")}
          </span>
        </div>
        {/* Content */}
        <div className="flex flex-col gap-2 p-2 text-meta">
          {entries.map(([question, answer], idx) => (
            <div key={idx} className="flex flex-col gap-1">
              <span className="font-medium text-foreground">{question}</span>
              <span className="text-muted-foreground">{answer}</span>
            </div>
          ))}
        </div>
      </div>
    )
  }

  // Show pending state
  const firstQuestion = questions[0]?.header || questions[0]?.question

  // If streaming THIS message, show "Waiting for response..."
  // isStreaming is true only when global streaming is active AND this is the last message
  if (isStreaming) {
    return (
      <div className="flex items-center gap-2 py-1 px-2 text-meta text-muted-foreground">
        <span>{firstQuestion || t("chatTools.askTool.question")}</span>
        <span className="text-muted-foreground">•</span>
        <span>{t("chatTools.askTool.waiting")}</span>
        {holderText && <><span className="text-muted-foreground">•</span><span>{holderText}</span></>}
      </div>
    )
  }

  // If we have a realtime result but it hasn't synced to the message yet,
  // show "Submitting..." (user just answered, waiting for sync)
  // Note: realtimeResult is set immediately when user answers via ask-user-question-result chunk
  // If there's no realtimeResult and no answers, the stream was interrupted without an answer
  if (state === "result" && realtimeResult && !answers && !isError && !isSkipped && !isTimedOut) {
    return (
      <div className="flex items-center gap-2 py-1 px-2 text-meta text-muted-foreground">
        <span>{firstQuestion || t("chatTools.askTool.question")}</span>
        <span className="text-muted-foreground">•</span>
        <span>{t("chatTools.askTool.sending")}</span>
      </div>
    )
  }

  // Not streaming and state is "call" - it was truly interrupted
  return (
    <div className="flex items-center gap-2 py-1 px-2 text-meta text-muted-foreground">
      <span>{firstQuestion || t("chatTools.askTool.question")}</span>
      <span className="text-muted-foreground">•</span>
      <span>{t("chatTools.askTool.interrupted")}</span>
      {holderText && <><span className="text-muted-foreground">•</span><span>{holderText}</span></>}
    </div>
  )
}, areAskUserQuestionPropsEqual)
