/**
 * Which queued tasks wait, directly or through other queued tasks, behind one task. A task parked on an unanswered question
 * holds its whole subtree (three tasks once queued 9 h behind one question), and nothing said so. Pure over a task list.
 */
export interface ChainTask {
  id: string
  status: string
  dependsOn?: ReadonlyArray<{ taskId: string }> | null
}

/** The queued tasks that depend on `rootId`, transitively (each once), in the order found. */
export function queuedDownstream<T extends ChainTask>(rootId: string, tasks: readonly T[]): T[] {
  const found = new Map<string, T>()
  const frontier = [rootId]
  while (frontier.length) {
    const current = frontier.pop()!
    for (const task of tasks) {
      if (task.status !== "queued" || found.has(task.id) || task.id === rootId) continue
      if (!(task.dependsOn ?? []).some((dependency) => dependency.taskId === current)) continue
      found.set(task.id, task)
      frontier.push(task.id)
    }
  }
  return [...found.values()]
}

/** «blocked N tasks, 9 h; one answer releases them», or null when nothing waits behind it. */
export function describeChainBlock(count: number, waitedMinutes: number): string | null {
  if (count <= 0) return null
  const waited = waitedMinutes <= 0 ? "" : waitedMinutes >= 120 ? ` for ${Math.round(waitedMinutes / 60)} h` : ` for ${Math.max(1, Math.round(waitedMinutes))} min`
  // i18n-ignore: text for the main agent
  return `blocks ${count} queued task${count === 1 ? "" : "s"}${waited}; one answer releases ${count === 1 ? "it" : "them"}`
}
