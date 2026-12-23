"use client"

import { memo, useState, useEffect, useCallback, useRef, forwardRef, useImperativeHandle } from "react"
import { useT } from "../../../lib/i18n"
import { ChevronUp, ChevronDown, CornerDownLeft } from "../../../icons/gora"
import { Button } from "../../../components/ui/button"
import { cn } from "../../../lib/utils"
import type { PendingUserQuestions } from "../atoms"

interface AgentUserQuestionProps {
  pendingQuestions: PendingUserQuestions
  onAnswer: (answers: Record<string, string>) => void
  onSkip: () => void
  hasCustomText?: boolean
  /** The question timed out on the agent's side; an answer now goes as a normal message. */
  expired?: boolean
}

export interface AgentUserQuestionHandle {
  getAnswers: () => Record<string, string>
  /** The question on screen: text typed in the composer answers this one. */
  getCurrentQuestion: () => string | null
}

export const AgentUserQuestion = memo(forwardRef<AgentUserQuestionHandle, AgentUserQuestionProps>(
  function AgentUserQuestion({
    pendingQuestions,
    onAnswer,
    onSkip,
    hasCustomText = false,
    expired = false,
  }: AgentUserQuestionProps, ref) {
  const t = useT()
  const { questions, toolUseId } = pendingQuestions
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0)
  const [answers, setAnswers] = useState<Record<string, string[]>>({})
  /** «Свой вариант» per question. Single-select keeps either an option or the own text (the last touched wins), multi-select keeps both. */
  const [ownAnswers, setOwnAnswers] = useState<Record<string, string>>({})
  const ownInputRef = useRef<HTMLInputElement>(null)
  const [focusedOptionIndex, setFocusedOptionIndex] = useState(0)
  const [isVisible, setIsVisible] = useState(true)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const prevIndexRef = useRef(currentQuestionIndex)
  const prevToolUseIdRef = useRef(toolUseId)

  /** One question's answer the way the agent's tool expects it: its options, then the own text as «Other: …». */
  const answerOf = (questionText: string): string => {
    const own = ownAnswers[questionText]?.trim()
    return [...(answers[questionText] || []), ...(own ? [`Other: ${own}`] : [])].join(", ")
  }

  // Expose getAnswers method to parent via ref
  useImperativeHandle(ref, () => ({
    getAnswers: () => {
      const formattedAnswers: Record<string, string> = {}
      for (const question of questions) {
        const answer = answerOf(question.question)
        if (answer) formattedAnswers[question.question] = answer
      }
      return formattedAnswers
    },
    getCurrentQuestion: () => questions[currentQuestionIndex]?.question ?? null,
  }), [answers, ownAnswers, questions, currentQuestionIndex])

  // Reset when toolUseId changes (new question set)
  useEffect(() => {
    if (prevToolUseIdRef.current !== toolUseId) {
      setIsSubmitting(false)
      setCurrentQuestionIndex(0)
      setAnswers({})
      setOwnAnswers({})
      setFocusedOptionIndex(0)
      prevToolUseIdRef.current = toolUseId
    }
  }, [toolUseId])

  // Animate on question change
  useEffect(() => {
    if (prevIndexRef.current !== currentQuestionIndex) {
      setIsVisible(false)
      const timer = setTimeout(() => {
        setIsVisible(true)
      }, 50)
      prevIndexRef.current = currentQuestionIndex
      return () => clearTimeout(timer)
    }
  }, [currentQuestionIndex])

  if (questions.length === 0) {
    return null
  }

  const currentQuestion = questions[currentQuestionIndex]
  const currentOptions = currentQuestion?.options || []

  const isOptionSelected = (questionText: string, optionLabel: string) => {
    return answers[questionText]?.includes(optionLabel) || false
  }

  // Handle option click - auto-advance for single-select questions
  const handleOptionClick = useCallback(
    (questionText: string, optionLabel: string, questionIndex: number) => {
      const question = questions[questionIndex]
      const allowMultiple = question?.multiSelect || false
      const isLastQuestion = questionIndex === questions.length - 1

      setAnswers((prev) => {
        const currentAnswers = prev[questionText] || []

        if (allowMultiple) {
          if (currentAnswers.includes(optionLabel)) {
            return {
              ...prev,
              [questionText]: currentAnswers.filter((l) => l !== optionLabel),
            }
          } else {
            return {
              ...prev,
              [questionText]: [...currentAnswers, optionLabel],
            }
          }
        } else {
          return {
            ...prev,
            [questionText]: [optionLabel],
          }
        }
      })

      if (!allowMultiple) setOwnAnswers((prev) => ({ ...prev, [questionText]: "" }))

      // For single-select questions, auto-advance to next question
      if (!allowMultiple && !isLastQuestion) {
        setTimeout(() => {
          setCurrentQuestionIndex(questionIndex + 1)
          setFocusedOptionIndex(0)
        }, 150)
      }
    },
    [questions],
  )

  const handleOwnChange = (value: string) => {
    if (!currentQuestion) return
    setOwnAnswers((prev) => ({ ...prev, [currentQuestion.question]: value }))
    if (!currentQuestion.multiSelect && value.trim()) setAnswers((prev) => ({ ...prev, [currentQuestion.question]: [] }))
  }

  const handlePrevious = () => {
    if (currentQuestionIndex > 0) {
      setCurrentQuestionIndex(currentQuestionIndex - 1)
      setFocusedOptionIndex(0)
    }
  }

  const handleNext = () => {
    if (currentQuestionIndex < questions.length - 1) {
      setCurrentQuestionIndex(currentQuestionIndex + 1)
      setFocusedOptionIndex(0)
    }
  }

  const handleContinue = useCallback(() => {
    if (isSubmitting) return

    if (!answerOf(currentQuestion?.question)) return

    if (currentQuestionIndex < questions.length - 1) {
      setCurrentQuestionIndex(currentQuestionIndex + 1)
      setFocusedOptionIndex(0)
    } else {
      // On the last question, validate ALL questions are answered before submit
      const allAnswered = questions.every(
        (q) => !!answerOf(q.question),
      )
      if (allAnswered) {
        setIsSubmitting(true)
        // Convert answers to SDK format: { questionText: label } or { questionText: "label1, label2" } for multiSelect
        const formattedAnswers: Record<string, string> = {}
        for (const question of questions) {
          formattedAnswers[question.question] = answerOf(question.question)
        }
        onAnswer(formattedAnswers)
      }
    }
  }, [
    onAnswer,
    answers,
    ownAnswers,
    currentQuestionIndex,
    questions,
    currentQuestion?.question,
    isSubmitting,
    pendingQuestions.toolUseId,
  ])

  const handleSkipWithGuard = useCallback(() => {
    if (isSubmitting) return
    setIsSubmitting(true)
    onSkip()
  }, [isSubmitting, onSkip])

  const getOptionNumber = (index: number) => {
    return String(index + 1)
  }

  const currentQuestionHasAnswer = !!answerOf(currentQuestion?.question)
  const allQuestionsAnswered = questions.every(
    (q) => !!answerOf(q.question),
  )
  const isLastQuestion = currentQuestionIndex === questions.length - 1

  // Keyboard navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isSubmitting) return

      const activeEl = document.activeElement
      if (
        activeEl instanceof HTMLInputElement ||
        activeEl instanceof HTMLTextAreaElement ||
        activeEl?.getAttribute("contenteditable") === "true"
      ) {
        return
      }

      if (e.key === "ArrowDown") {
        e.preventDefault()
        // The row after the options is «Свой вариант».
        if (focusedOptionIndex < currentOptions.length) {
          setFocusedOptionIndex(focusedOptionIndex + 1)
        } else if (currentQuestionIndex < questions.length - 1) {
          setCurrentQuestionIndex(currentQuestionIndex + 1)
          setFocusedOptionIndex(0)
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault()
        if (focusedOptionIndex > 0) {
          setFocusedOptionIndex(focusedOptionIndex - 1)
        } else if (currentQuestionIndex > 0) {
          const prevQuestionOptions =
            questions[currentQuestionIndex - 1]?.options || []
          setCurrentQuestionIndex(currentQuestionIndex - 1)
          setFocusedOptionIndex(prevQuestionOptions.length)
        }
      } else if (e.key === "Enter") {
        e.preventDefault()
        if (currentQuestionHasAnswer) {
          handleContinue()
        } else if (currentOptions[focusedOptionIndex]) {
          handleOptionClick(
            currentQuestion.question,
            currentOptions[focusedOptionIndex].label,
            currentQuestionIndex,
          )
        } else {
          ownInputRef.current?.focus()
        }
      } else if (e.key >= "1" && e.key <= "9") {
        const numberIndex = parseInt(e.key, 10) - 1
        if (numberIndex >= 0 && numberIndex < currentOptions.length) {
          e.preventDefault()
          handleOptionClick(
            currentQuestion.question,
            currentOptions[numberIndex].label,
            currentQuestionIndex,
          )
          setFocusedOptionIndex(numberIndex)
        } else if (numberIndex === currentOptions.length) {
          e.preventDefault()
          ownInputRef.current?.focus()
        }
      }
    }

    document.addEventListener("keydown", handleKeyDown)
    return () => document.removeEventListener("keydown", handleKeyDown)
  }, [
    currentOptions,
    currentQuestion,
    currentQuestionIndex,
    focusedOptionIndex,
    handleOptionClick,
    currentQuestionHasAnswer,
    handleContinue,
    questions,
    isSubmitting,
  ])

  return (
    <div className="border rounded-t-lg border-b-0 border-hairline-strong bg-muted/30 overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-1">
        <div className="flex items-center gap-2">
          <span className="text-meta text-muted-foreground">
            {currentQuestion?.header || t("chatTools.userQuestion.question")}
          </span>
          <span className="text-muted-foreground">•</span>
          <span className="text-meta text-muted-foreground">
            {currentQuestion?.multiSelect ? t("chatTools.userQuestion.multi") : t("chatTools.userQuestion.single")}
          </span>
        </div>

        {/* Navigation */}
        {questions.length > 1 && (
          <div className="flex items-center gap-1">
            <button
              onClick={handlePrevious}
              disabled={currentQuestionIndex === 0}
              className="p-1 rounded-sm hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed outline-none"
            >
              <ChevronUp className="w-4 h-4 text-muted-foreground" />
            </button>
            <span className="text-meta text-muted-foreground px-1">
              {currentQuestionIndex + 1} / {questions.length}
            </span>
            <button
              onClick={handleNext}
              disabled={currentQuestionIndex === questions.length - 1}
              className="p-1 rounded-sm hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed outline-none"
            >
              <ChevronDown className="w-4 h-4 text-muted-foreground" />
            </button>
          </div>
        )}
      </div>

      {/* The agent stopped waiting: say so, and how an answer still reaches it */}
      {expired && (
        <div role="status" className="px-3 pb-1 text-meta text-foreground">
          {t("chatTools.userQuestion.expired")}
        </div>
      )}

      {/* Current Question */}
      <div
        className={cn(
          "px-1 pb-2 transition-opacity duration-150 ease-out",
          isVisible ? "opacity-100" : "opacity-0",
        )}
      >
        <div className="text-body font-medium text-foreground mb-3 pt-1 px-2">
          <span className="text-muted-foreground">{currentQuestionIndex + 1}.</span> {currentQuestion?.question}
        </div>

        {/* Options */}
        <div className="space-y-1">
          {currentOptions.map((option, optIndex) => {
            const isSelected = isOptionSelected(
              currentQuestion.question,
              option.label,
            )
            const isFocused = focusedOptionIndex === optIndex
            const number = getOptionNumber(optIndex)

            return (
              <button
                key={option.label}
                onClick={() => {
                  if (isSubmitting) return
                  handleOptionClick(
                    currentQuestion.question,
                    option.label,
                    currentQuestionIndex,
                  )
                  setFocusedOptionIndex(optIndex)
                }}
                disabled={isSubmitting}
                className={cn(
                  "w-full flex items-start gap-3 p-2 text-caption text-foreground rounded-md text-left transition-colors outline-none",
                  isFocused ? "bg-muted/70" : "hover:bg-muted/50",
                  isSubmitting && "opacity-50 cursor-not-allowed",
                )}
              >
                <div
                  className={cn(
                    "flex-shrink-0 w-5 h-5 rounded-sm flex items-center justify-center text-meta font-medium transition-colors",
                    isSelected
                      ? "bg-foreground text-background"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {number}
                </div>
                <div className="flex flex-col gap-1">
                  <span
                    className={cn(
                      "text-caption transition-colors font-medium",
                      isSelected ? "text-foreground" : "text-foreground",
                    )}
                  >
                    {option.label}
                  </span>
                  {option.description && (
                    <span className="text-meta text-muted-foreground">
                      {option.description}
                    </span>
                  )}
                </div>
              </button>
            )
          })}

          {/* The owner's own answer to this question */}
          <label
            className={cn(
              "w-full flex items-center gap-3 p-2 rounded-md transition-colors cursor-text",
              focusedOptionIndex === currentOptions.length ? "bg-muted/70" : "hover:bg-muted/50",
              isSubmitting && "opacity-50",
            )}
          >
            <span
              className={cn(
                "flex-shrink-0 w-5 h-5 rounded-sm flex items-center justify-center text-meta font-medium transition-colors",
                ownAnswers[currentQuestion?.question]?.trim() ? "bg-foreground text-background" : "bg-muted text-muted-foreground",
              )}
            >
              {getOptionNumber(currentOptions.length)}
            </span>
            <input
              ref={ownInputRef}
              value={ownAnswers[currentQuestion?.question] ?? ""}
              onChange={(e) => handleOwnChange(e.target.value)}
              onFocus={() => setFocusedOptionIndex(currentOptions.length)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === "Enter") {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!currentQuestionHasAnswer) return
                  if (!isLastQuestion) e.currentTarget.blur()
                  handleContinue()
                } else if (e.key === "Escape") {
                  e.stopPropagation()
                  e.currentTarget.blur()
                }
              }}
              disabled={isSubmitting}
              maxLength={4000}
              aria-label={t("chatTools.userQuestion.own")}
              placeholder={t("chatTools.userQuestion.own")}
              className="flex-1 min-w-0 bg-transparent text-caption font-medium text-foreground placeholder:text-muted-foreground outline-none"
            />
          </label>
        </div>
      </div>

      {/* Footer */}
      <div className="flex items-center justify-end gap-2 px-2 py-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={handleSkipWithGuard}
          disabled={isSubmitting}
          className="h-6 px-2 text-meta text-muted-foreground hover:text-foreground"
        >
          {t("chatTools.userQuestion.skipAll")}
        </Button>
        <Button
          size="sm"
          onClick={handleContinue}
          disabled={
            isSubmitting ||
            (hasCustomText && isLastQuestion) ||
            (isLastQuestion ? !allQuestionsAnswered : !currentQuestionHasAnswer)
          }
          className="h-6 text-meta px-3 rounded-md"
        >
          {isSubmitting ? (
            t("chatTools.userQuestion.sending")
          ) : (
            <>
              {isLastQuestion ? t("chatTools.userQuestion.answer") : t("chatTools.userQuestion.next")}
              <CornerDownLeft className="w-3 h-3 ml-1 opacity-60" />
            </>
          )}
        </Button>
      </div>
    </div>
  )
}))
