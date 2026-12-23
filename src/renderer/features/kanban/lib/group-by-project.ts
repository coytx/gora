/**
 * «По проектам»: the board's cards in swimlanes, one lane per project, the status columns aligned across lanes.
 *
 * Order: lanes with something in work or waiting for an answer first, then the other open lanes, then the lanes whose
 * cards are all done (those are folded to one line), each group by last activity; «Без проекта» is always last. A project
 * with no cards has no lane.
 */
import type { SubChatStatus } from "./derive-status"
import { sortCards } from "./sort-cards"

export const BOARD_STATUSES: readonly SubChatStatus[] = ["draft", "in-progress", "needs-input", "done"]
const WITH_UNFINISHED: readonly SubChatStatus[] = ["draft", "in-progress", "needs-input", "unfinished", "done"]

/** The columns to show: «Не завершено» only while some card is in it. */
export function boardStatuses(unfinished: number): readonly SubChatStatus[] {
  return unfinished > 0 ? WITH_UNFINISHED : BOARD_STATUSES
}

/** Key of the lane for chats that belong to no (known) project. */
export const NO_PROJECT_LANE = "__no-project__"

/** Key of the lane of the main agent's sub-agents: they are not chats of any project. */
export const SUBAGENT_LANE = "__subagents__"

export interface LaneCard {
  id: string
  /** The lane it goes to instead of its project's (a sub-agent card). */
  lane?: string
  status: SubChatStatus
  project?: { id: string } | null
  projectName: string | null
  isPinned?: boolean
  updatedAt: Date | null
  createdAt: Date
}

export interface Lane<T extends LaneCard> {
  key: string
  projectId: string | null
  project: T["project"]
  name: string | null
  cards: Record<SubChatStatus, T[]>
  counts: Record<SubChatStatus, number>
  total: number
  /** Newest activity of any card (ms). */
  lastActivity: number
  /** Something is running or waits for an answer. */
  active: boolean
  /** Every card is done: the lane shows as one line until it is opened. */
  folded: boolean
}

function emptyByStatus<V>(make: () => V): Record<SubChatStatus, V> {
  return { draft: make(), "in-progress": make(), "needs-input": make(), unfinished: make(), done: make() }
}

function activityOf(card: LaneCard): number {
  return card.updatedAt?.getTime() || card.createdAt.getTime()
}

export function buildLanes<T extends LaneCard>(cards: readonly T[]): Lane<T>[] {
  const lanes = new Map<string, Lane<T>>()
  for (const card of cards) {
    const key = card.lane ?? card.project?.id ?? NO_PROJECT_LANE
    let lane = lanes.get(key)
    if (!lane) {
      lane = {
        key,
        projectId: card.project?.id ?? null,
        project: card.project,
        name: key === NO_PROJECT_LANE ? null : card.projectName,
        cards: emptyByStatus<T[]>(() => []),
        counts: emptyByStatus(() => 0),
        total: 0,
        lastActivity: 0,
        active: false,
        folded: false,
      }
      lanes.set(key, lane)
    }
    lane.cards[card.status].push(card)
    lane.counts[card.status]++
    lane.total++
    lane.lastActivity = Math.max(lane.lastActivity, activityOf(card))
    if (!lane.name && key !== NO_PROJECT_LANE) lane.name = card.projectName
  }
  for (const lane of lanes.values()) {
    for (const status of WITH_UNFINISHED) lane.cards[status] = sortCards(lane.cards[status])
    lane.active = lane.counts["in-progress"] + lane.counts["needs-input"] > 0
    lane.folded = lane.total > 0 && lane.counts.done === lane.total
  }
  const rank = (lane: Lane<T>) => (lane.active ? 0 : lane.folded ? 2 : 1)
  return [...lanes.values()].sort((a, b) => {
    // Pinned to the end: «Без проекта», then the main agent's sub-agents
    const pin = (lane: Lane<T>) => (lane.key === SUBAGENT_LANE ? 2 : lane.key === NO_PROJECT_LANE ? 1 : 0)
    if (pin(a) !== pin(b)) return pin(a) - pin(b)
    return rank(a) - rank(b) || b.lastActivity - a.lastActivity || (a.name ?? "").localeCompare(b.name ?? "")
  })
}
