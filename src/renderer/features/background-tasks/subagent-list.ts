/**
 * The sub-agents of the main agent as one engine-neutral list, taken from the «Фоновые задачи» model: managed
 * Task runs of any engine (Claude, Codex, Kimi, ACP, API agents) and the inner agents of a Claude Workflow.
 * Project tasks and background shells are other things («Gora project tasks» keep their own rows) and are left out.
 * Pure: used by the Hub header's sub-agents button and by the task board.
 */
import { isRunningStatus, type BackgroundItem, type BackgroundTasks } from "./model"

export interface SubagentList {
  /** Running (or queued, stalled), newest start first, nested ones included. */
  running: BackgroundItem[]
  /** Finished, most recently finished first, nested ones included. */
  finished: BackgroundItem[]
}

/** A sub-agent row: a run (its own or nested under another) or a Workflow agent; never a project task or a shell. */
export const isSubagentItem = (item: Pick<BackgroundItem, "kind">): boolean => item.kind === "run"

function flatten(items: readonly BackgroundItem[], into: BackgroundItem[]): void {
  for (const item of items) {
    if (isSubagentItem(item)) into.push(item)
    // A task's own sub-agents sit in its children: they are the project task's, not the main agent's.
    if (item.kind === "run") flatten(item.children, into)
  }
}

export function subagentList(tasks: BackgroundTasks): SubagentList {
  const all: BackgroundItem[] = []
  flatten(tasks.running, all)
  flatten(tasks.finished, all)
  const seen = new Set<string>()
  const unique = all.filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
  return {
    running: unique.filter((item) => isRunningStatus(item.status)).sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt)),
    finished: unique.filter((item) => !isRunningStatus(item.status)).sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0)),
  }
}

/** The number the header badge shows: exactly the rows of the «Работают» section (running, queued, waiting, stalled). */
export function activeSubagentCount(list: SubagentList): number {
  return list.running.length
}

/** «1:10», «15:00», «1:04:10»: a compact duration for a narrow list. */
export function formatShortElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const two = (n: number) => String(n).padStart(2, "0")
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}
