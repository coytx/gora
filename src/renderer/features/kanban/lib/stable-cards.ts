import { useRef } from "react"
import type { KanbanCardData } from "../components/kanban-card"

function sameShallow(a: object | null | undefined, b: object | null | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const ak = Object.keys(a) as Array<keyof typeof a>
  if (ak.length !== Object.keys(b).length) return false
  return ak.every((key) => (a as Record<string, unknown>)[key as string] === (b as Record<string, unknown>)[key as string])
}

function sameTime(a: Date | null, b: Date | null): boolean {
  return a === b || (a !== null && b !== null && a.getTime() === b.getTime())
}

/** True when nothing a card shows or sorts by differs (dates by time, nested objects by content). */
export function sameCard(a: KanbanCardData, b: KanbanCardData): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.chatId === b.chatId &&
    a.chatName === b.chatName &&
    a.projectName === b.projectName &&
    a.branch === b.branch &&
    a.mode === b.mode &&
    a.status === b.status &&
    a.outcome === b.outcome &&
    a.hasUnseenChanges === b.hasUnseenChanges &&
    a.hasPendingPlan === b.hasPendingPlan &&
    a.hasPendingQuestion === b.hasPendingQuestion &&
    a.isDraft === b.isDraft &&
    a.isPinned === b.isPinned &&
    a.isSelected === b.isSelected &&
    a.lane === b.lane &&
    sameShallow(a.subagent, b.subagent) &&
    sameTime(a.createdAt, b.createdAt) &&
    sameTime(a.updatedAt, b.updatedAt) &&
    sameShallow(a.stats, b.stats) &&
    sameShallow(a.project, b.project)
  )
}

/**
 * Reuses the previous card object wherever the card did not change, so `memo(KanbanCard)` hits after a refetch or an
 * unrelated atom update. Returns the previous array itself when nothing changed at all (the columns' memos then hit too).
 */
export function stabilizeCards(prev: readonly KanbanCardData[], next: KanbanCardData[]): KanbanCardData[] {
  if (prev.length === 0) return next
  const before = new Map<string, KanbanCardData>()
  for (const card of prev) before.set(card.id, card)
  let identical = prev.length === next.length
  const result = next.map((card, index) => {
    const old = before.get(card.id)
    const kept = old && sameCard(old, card) ? old : card
    if (identical && prev[index] !== kept) identical = false
    return kept
  })
  return identical ? (prev as KanbanCardData[]) : result
}

export function useStableCards(cards: KanbanCardData[]): KanbanCardData[] {
  const ref = useRef<KanbanCardData[]>([])
  const stable = stabilizeCards(ref.current, cards)
  ref.current = stable
  return stable
}
