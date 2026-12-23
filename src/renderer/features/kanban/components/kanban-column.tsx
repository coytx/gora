import { memo, useMemo, type ReactNode } from "react"
import { useT } from "../../../lib/i18n"
import { cn } from "../../../lib/utils"
import { KanbanCard, type KanbanCardData } from "./kanban-card"
import type { SubChatStatus } from "../lib/derive-status"
import { sortCards } from "../lib/sort-cards"
import { useIncrementalList } from "../lib/use-incremental"

export interface KanbanCardHandlers {
  isMultiSelectMode: boolean
  onCardClick: (card: KanbanCardData, e: React.MouseEvent) => void
  onCheckboxClick: (e: React.MouseEvent, chatId: string) => void
  onTogglePin: (chatId: string) => void
  onRename: (chat: { id: string; name: string | null }) => void
  onArchive: (chatId: string) => void
  onCopyBranch: (branch: string) => void
  onExportChat: (params: { chatId: string; format: "markdown" | "json" | "text" }) => void
  onCopyChat: (params: { chatId: string; format: "markdown" | "json" | "text" }) => void
}

interface KanbanColumnProps extends KanbanCardHandlers {
  status: SubChatStatus
  cards: KanbanCardData[]
  /** A quiet line under the header (the auto-archive note on «Готово»). */
  note?: ReactNode
}

/** The status dot: orange only where somebody waits for the owner, green for done. */
export const STATUS_DOT: Record<SubChatStatus, string> = {
  draft: "bg-fill-3",
  "in-progress": "bg-blue-500",
  "needs-input": "bg-wait",
  unfinished: "bg-red-500",
  done: "bg-emerald-500",
}

export const STATUS_TITLE_KEY: Record<SubChatStatus, string> = {
  draft: "shell.board.column.draft",
  "in-progress": "shell.board.column.inProgress",
  "needs-input": "shell.board.column.needsInput",
  unfinished: "shell.board.column.unfinished",
  done: "shell.board.column.done",
}

export function renderCard(card: KanbanCardData, handlers: KanbanCardHandlers) {
  return (
    <KanbanCard
      key={card.id}
      card={card}
      isMultiSelectMode={handlers.isMultiSelectMode}
      onCardClick={handlers.onCardClick}
      onCheckboxClick={handlers.onCheckboxClick}
      onTogglePin={handlers.onTogglePin}
      onRename={handlers.onRename}
      onArchive={handlers.onArchive}
      onCopyBranch={handlers.onCopyBranch}
      onExportChat={handlers.onExportChat}
      onCopyChat={handlers.onCopyChat}
    />
  )
}

export const KanbanColumn = memo(function KanbanColumn({ status, cards, note, ...handlers }: KanbanColumnProps) {
  const t = useT()
  const sortedCards = useMemo(() => sortCards(cards), [cards])
  const { shown, hasMore, sentinelRef } = useIncrementalList(sortedCards.length)

  return (
    <div className="flex flex-col min-w-[140px] max-w-[240px] flex-1 h-full">
      {/* Column header */}
      <div className="flex items-center gap-2 px-2 py-2 mb-1">
        <span className={cn("w-2 h-2 rounded-full flex-shrink-0", STATUS_DOT[status])} />
        <h3 className="text-[13px] font-medium text-foreground">{t(STATUS_TITLE_KEY[status])}</h3>
        <span className="text-[12px] tabular-nums text-muted-foreground">{cards.length}</span>
      </div>
      {note && <div className="px-2 pb-2 text-[12px] text-muted-foreground">{note}</div>}

      {/* Cards container with scroll */}
      <div className="flex-1 overflow-y-auto px-1 pb-4 space-y-2">
        {sortedCards.length === 0 ? (
          <div className="px-3 py-8 text-center text-[13px] text-muted-foreground/60">{t("shell.board.emptyColumn")}</div>
        ) : (
          <>
            {sortedCards.slice(0, shown).map((card) => renderCard(card, handlers))}
            {hasMore && <div key={shown} ref={sentinelRef} aria-hidden="true" className="h-px" />}
          </>
        )}
      </div>
    </div>
  )
})
