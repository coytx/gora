import { memo, useMemo, type ReactNode } from "react"
import { KanbanColumn, type KanbanCardHandlers } from "./kanban-column"
import { KanbanLanes } from "./kanban-lanes"
import type { KanbanCardData } from "./kanban-card"
import type { SubChatStatus } from "../lib/derive-status"
import { boardStatuses } from "../lib/group-by-project"
import type { BoardGrouping } from "../lib/view-prefs"

interface KanbanBoardProps extends KanbanCardHandlers {
  cards: KanbanCardData[]
  grouping: BoardGrouping
  /** The auto-archive line, shown on top of «Готово». */
  doneNote?: ReactNode
}

export const KanbanBoard = memo(function KanbanBoard({ cards, grouping, doneNote, ...handlers }: KanbanBoardProps) {
  // Group cards by status
  const cardsByStatus = useMemo(() => {
    const grouped: Record<SubChatStatus, KanbanCardData[]> = { draft: [], "in-progress": [], "needs-input": [], unfinished: [], done: [] }
    for (const card of cards) grouped[card.status].push(card)
    return grouped
  }, [cards])

  if (grouping === "project") return <KanbanLanes cards={cards} doneNote={doneNote} {...handlers} />

  return (
    <div className="h-full overflow-x-auto">
      {/* Centered container with max-width */}
      <div className="flex gap-3 h-full px-4 py-2 mx-auto max-w-5xl min-w-min">
        {boardStatuses(cardsByStatus.unfinished.length).map((status) => (
          <KanbanColumn key={status} status={status} cards={cardsByStatus[status]} note={status === "done" ? doneNote : undefined} {...handlers} />
        ))}
      </div>
    </div>
  )
})
