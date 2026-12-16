import { memo } from "react"
import { useT } from "../../../lib/i18n"
import { OwnerQuestionCard, useOwnerQuestions } from "../../project-orchestrator/owner-question-card"

/** «Вопросы к вам»: every open owner question of every project, answerable right on the board. Nothing when none waits. */
export const KanbanQuestions = memo(function KanbanQuestions({ onOpenChat }: { onOpenChat: (chatId: string) => void }) {
  const t = useT()
  const questions = useOwnerQuestions()
  const rows = questions.data ?? []
  if (!rows.length) return null
  return (
    <div className="flex-shrink-0 px-3 pb-2" data-board-questions>
      <div className="mb-1 text-meta text-muted-foreground">{t("shell.board.questions.title")} · {rows.length}</div>
      <div className="grid max-h-64 gap-1.5 overflow-y-auto md:grid-cols-2">
        {rows.map((row) => <OwnerQuestionCard key={row.id} row={row} showProject onOpenMain={() => onOpenChat(row.orchestratorChatId)} />)}
      </div>
    </div>
  )
})
