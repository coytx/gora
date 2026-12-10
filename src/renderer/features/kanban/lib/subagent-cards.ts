/**
 * The main agent's sub-agents as cards of the task board (not chats: no pin, rename or archive). Running ones are
 * «В работе», the ones that finished in the last day «Готово». Pure.
 */
import { engineLabel, isRunningStatus, type BackgroundItem } from "../../background-tasks/model"
import type { SubagentList } from "../../background-tasks/subagent-list"
import type { KanbanCardData } from "../components/kanban-card"
import { SUBAGENT_LANE } from "./group-by-project"
import type { SubChatStatus } from "./derive-status"

/** `subagent.itemId` of a by-status summary card (it opens the list, not one helper). */
export const SUBAGENT_SUMMARY = "*"
/** Finished sub-agents stay on the board this long. */
export const SUBAGENT_CARD_KEEP_MS = 24 * 60 * 60 * 1000
/** Finished sub-agent cards on the board at most (running ones are never cut). */
export const SUBAGENT_FINISHED_CARDS = 12

function columnOf(item: BackgroundItem): SubChatStatus {
  if (item.status === "needs_input") return "needs-input"
  return isRunningStatus(item.status) ? "in-progress" : "done"
}

type Input = { hubChatId: string; laneName: string; now: number; grouping?: "project" | "status"; summaryName?: (count: number) => string }

function cardOf(item: BackgroundItem, input: Input): KanbanCardData {
  const started = item.startedAt ?? item.createdAt
  return {
    id: `subagent:${item.id}`,
    name: item.title,
    chatId: input.hubChatId,
    chatName: null,
    projectName: input.laneName,
    project: null,
    branch: null,
    mode: "agent",
    status: columnOf(item),
    hasUnseenChanges: false,
    hasPendingPlan: false,
    hasPendingQuestion: item.status === "needs_input",
    createdAt: new Date(started || input.now),
    updatedAt: new Date(item.finishedAt ?? started ?? input.now),
    isDraft: false,
    isPinned: false,
    isSelected: false,
    lane: SUBAGENT_LANE,
    subagent: { itemId: item.id, status: item.status, engine: engineLabel({ provider: item.provider, model: item.model, effort: item.effort }), title: item.title },
  }
}

/**
 * In the swimlane view every sub-agent is a card in its own lane. In the by-status view they would flood the columns,
 * so each column gets ONE summary card («Суб-агенты · 13») that opens the Hub's sub-agent list; it sinks below the chats.
 */
export function subagentBoardCards(list: SubagentList, input: Input): KanbanCardData[] {
  const recent = list.finished
    .filter((item) => input.now - (item.finishedAt ?? item.startedAt ?? 0) < SUBAGENT_CARD_KEEP_MS)
    .slice(0, SUBAGENT_FINISHED_CARDS)
  const cards = [...list.running, ...recent].map((item) => cardOf(item, input))
  if (input.grouping !== "status") return cards
  const byColumn = new Map<SubChatStatus, KanbanCardData[]>()
  for (const card of cards) byColumn.set(card.status, [...(byColumn.get(card.status) ?? []), card])
  return [...byColumn.entries()].map(([status, group]): KanbanCardData => ({
    ...group[0]!,
    id: `subagent:summary:${status}`,
    name: input.summaryName?.(group.length) ?? String(group.length),
    // Oldest activity: below every chat card of the column
    updatedAt: new Date(0),
    createdAt: new Date(0),
    subagent: { itemId: SUBAGENT_SUMMARY, status: group.some((card) => card.subagent!.status === "failed") ? "failed" : group[0]!.subagent!.status, engine: "", title: input.summaryName?.(group.length) ?? "", count: group.length },
  }))
}
