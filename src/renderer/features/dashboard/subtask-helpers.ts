export type SubtaskItem = { id: string; taskId: string; title: string; done: number; position: number }

/** "2/5" for a card's checklist; null when it has no items. */
export function subtaskProgress(items: readonly Pick<SubtaskItem, "done">[] | undefined): { done: number; total: number } | null {
  if (!items || items.length === 0) return null
  return { done: items.filter((item) => item.done).length, total: items.length }
}

/** Swap `id` with its neighbour; null when it is already at the edge. */
export function moveSubtask(ids: string[], id: string, direction: -1 | 1): string[] | null {
  const index = ids.indexOf(id)
  const target = index + direction
  if (index < 0 || target < 0 || target >= ids.length) return null
  const next = [...ids]
  next[index] = ids[target]!
  next[target] = id
  return next
}
