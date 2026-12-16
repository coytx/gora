import { memo, useState } from "react"
import { CornerDownLeft } from "../../icons/gora"
import { cn } from "../../lib/utils"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { formatAgo } from "../work-projects/work-projects-model"
import type { OwnerQuestionBrief } from "../../../shared/owner-question"
import { taskEngineLabel } from "./task-status"
import { MainChatButton } from "./main-chat-button"

/** One row of `projectOrchestrator.ownerQuestions`: the brief plus where the question comes from. */
export interface OwnerQuestionRow extends OwnerQuestionBrief {
  taskId: string
  taskTitle: string
  provider: string
  model: string | null
  projectId: string
  projectName: string | null
  orchestratorChatId: string
  taskChatId: string
  askedAt: number
}

/** What a card sends: one free text (the main agent's own question), or an answer per question text. */
export function buildOwnerAnswer(row: Pick<OwnerQuestionBrief, "mode" | "items">, picked: Record<string, string>): { text: string } | { answers: Record<string, string> } | null {
  const filled = row.items.map((item) => ({ key: item.question, value: (picked[item.question] ?? "").trim() }))
  if (filled.some((entry) => !entry.value)) return null
  if (row.mode === "text") return { text: filled[0]!.value }
  return { answers: Object.fromEntries(filled.map((entry) => [entry.key, entry.value])) }
}

/** The open owner questions, for one project's main chat (`chatId`) or every project (the task board). */
export function useOwnerQuestions(chatId?: string, enabled = true) {
  return trpc.projectOrchestrator.ownerQuestions.useQuery(chatId ? { chatId } : undefined, {
    enabled,
    staleTime: 5_000,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
    placeholderData: (previous) => previous,
  })
}

/**
 * A question that waits for the owner, answerable right here: the options as buttons (a single question answers on a click),
 * a free-text field, and a small link to the main chat. It answers through the same path as every other card
 * (`projectOrchestrator.answerQuestion`), and the answer reaches the task by itself.
 */
export const OwnerQuestionCard = memo(function OwnerQuestionCard({ row, showProject = false, onOpenMain, className }: {
  row: OwnerQuestionRow
  showProject?: boolean
  onOpenMain?: () => void
  className?: string
}) {
  const t = useT()
  const utils = trpc.useUtils()
  const [picked, setPicked] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const answer = trpc.projectOrchestrator.answerQuestion.useMutation({
    onSuccess: (result) => {
      if (result && "ok" in result && result.ok === false) setError(result.error)
      else setError(null)
      void utils.projectOrchestrator.ownerQuestions.invalidate()
      void utils.kanban.activity.invalidate()
      void utils.projectOrchestrator.overview.invalidate()
      void utils.projectOrchestrator.questions.invalidate()
    },
    onError: (failure) => setError(failure.message),
  })
  const single = row.items.length === 1
  const send = (next: Record<string, string>) => {
    const body = buildOwnerAnswer(row, next)
    if (body) answer.mutate({ questionId: row.id, ...body })
  }
  const pick = (question: string, value: string, submitNow: boolean) => {
    const next = { ...picked, [question]: value }
    setPicked(next)
    if (submitNow) send(next)
  }
  const ready = buildOwnerAnswer(row, picked) !== null
  const where = [showProject ? row.projectName : null, row.taskTitle, taskEngineLabel({ provider: row.provider, model: row.model })].filter(Boolean).join(" · ")

  return (
    <div className={cn("rounded-lg border border-hairline-strong bg-muted/30 px-3 py-2", className)} data-owner-question={row.id}>
      <div className="flex items-center gap-2 text-meta text-muted-foreground">
        <span className="min-w-0 truncate" title={where}>{where}</span>
        <span className="shrink-0">· {formatAgo(new Date(row.askedAt), t)}</span>
        <span className="flex-1" />
        {onOpenMain && (
          <MainChatButton onClick={onOpenMain} />
        )}
      </div>
      {row.items.map((item) => (
        <div key={item.question} className="mt-1.5">
          <div className="whitespace-pre-wrap break-words text-body text-foreground">{item.question}</div>
          {item === row.items[0] && row.whyBlocking && <div className="mt-0.5 text-meta text-muted-foreground">{row.whyBlocking}</div>}
          {item.options.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {item.options.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  disabled={answer.isPending}
                  title={option.description}
                  onClick={() => pick(item.question, option.label, single)}
                  className={cn(
                    "max-w-full truncate rounded-md border px-2 py-0.5 text-meta hover:bg-muted disabled:opacity-50",
                    picked[item.question] === option.label ? "border-primary text-foreground" : "border-hairline-strong text-muted-foreground",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          )}
          {!single && (
            <input
              value={picked[item.question] ?? ""}
              onChange={(event) => setPicked({ ...picked, [item.question]: event.target.value })}
              placeholder={t("macDock.ownerQuestion.placeholder")}
              className="mt-1.5 h-7 w-full rounded-md border border-hairline-strong bg-background px-2 text-meta outline-none focus:border-primary"
            />
          )}
        </div>
      ))}
      <div className="mt-1.5 flex items-center gap-1">
        {single && (
          <input
            value={picked[row.items[0]!.question] ?? ""}
            onChange={(event) => setPicked({ [row.items[0]!.question]: event.target.value })}
            onKeyDown={(event) => { if (event.key === "Enter" && ready && !answer.isPending) { event.preventDefault(); send(picked) } }}
            placeholder={t("macDock.ownerQuestion.placeholder")}
            className="h-7 min-w-0 flex-1 rounded-md border border-hairline-strong bg-background px-2 text-meta outline-none focus:border-primary"
          />
        )}
        <button
          type="button"
          disabled={!ready || answer.isPending}
          onClick={() => send(picked)}
          title={t("macDock.ownerQuestion.send")}
          aria-label={t("macDock.ownerQuestion.send")}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
        >
          <CornerDownLeft className="h-4 w-4" />
        </button>
      </div>
      {error && <div role="alert" className="mt-1 text-meta text-negative">{error}</div>}
    </div>
  )
})

/** The owner's open questions of a project, above the composer of its main chat. Nothing for any other chat. */
export const OwnerQuestionsDock = memo(function OwnerQuestionsDock({ chatId }: { chatId: string }) {
  const role = trpc.projectOrchestrator.chatRole.useQuery({ chatId }, { staleTime: 60_000 })
  const questions = useOwnerQuestions(chatId, role.data === "orchestrator")
  if (role.data !== "orchestrator" || !questions.data?.length) return null
  return (
    <div className="relative z-20 px-4">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-1.5 px-2 pb-1">
        {questions.data.map((row) => <OwnerQuestionCard key={row.id} row={row} />)}
      </div>
    </div>
  )
})
