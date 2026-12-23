/**
 * «Результаты»: small decisions of the card and the feed, kept out of the components so they can be tested.
 * Keys and numbers only; the packs (chat.preview.results.*) word them.
 */
import type { MadeUpItem } from "../../../shared/passport"
import type { ApplyErrorView, ResultCardView, ResultState } from "../../../shared/preview-results"

/** A card still waits for the owner: «Принять / Отклонить / Доработать…» are offered. */
export function isOpenResult(state: ResultState): boolean {
  return state === "waiting" || state === "rework"
}

export function stateKey(state: ResultState): string {
  switch (state) {
    case "accepted":
      return "chat.preview.results.stateAccepted"
    case "rejected":
      return "chat.preview.results.stateRejected"
    case "rework":
      return "chat.preview.results.stateRework"
    case "working":
      return "chat.preview.results.stateWorking"
    default:
      return "chat.preview.results.stateWaiting"
  }
}

/** The feed lists cards newest first, whatever their state. */
export function orderCards(cards: readonly ResultCardView[]): ResultCardView[] {
  return [...cards].sort((a, b) => b.createdAt - a.createdAt)
}

/** How many cards wait for a decision (the tab's badge). */
export function openCount(cards: readonly ResultCardView[]): number {
  return cards.filter((card) => isOpenResult(card.state)).length
}

/** A declared placeholder like «[ТЕЛЕФОН: уточнить]» is not a fact that could be true, so it cannot be confirmed. */
export function canConfirmItem(item: MadeUpItem): boolean {
  if (item.source !== "declared") return true
  return !/^\s*[[<{(]/.test(item.value)
}

/** «Принять» waits while an item of the card is undecided. */
export function acceptBlocked(card: Pick<ResultCardView, "madeUpPending">): boolean {
  return card.madeUpPending > 0
}

/** The status word of a card: «В сайте» once its work is in the main site, «Отменено» after the undo, else by state. */
export function cardStateKey(card: Pick<ResultCardView, "state" | "applied" | "undoneAt">, autoApply = false): string {
  if (card.undoneAt) return "chat.preview.results.stateUndone"
  if (card.applied) return "chat.preview.results.stateApplied"
  // Nothing waits for the owner in a project that adds by itself: the card is just not in the site (yet)
  if (autoApply && (card.state === "waiting" || card.state === "rework")) return "chat.preview.results.stateNotInSite"
  return stateKey(card.state)
}

/** The card still waits for the owner's decision (an added card does not). */
export function isOpenCard(card: Pick<ResultCardView, "state" | "applied">): boolean {
  return isOpenResult(card.state) && !card.applied
}

/** Keys and params for the one line that says why the work did not go into the site; the packs word it. */
export function applyErrorLine(error: Pick<ApplyErrorView, "code" | "conflicts" | "message" | "agentAsked" | "gaveUp">): { key: string; params?: Record<string, string>; agentAsked: boolean } {
  switch (error.code) {
    case "conflict": {
      const names = [...new Set(error.conflicts.map((file) => file.split("/").pop() || file))]
      const shown = names.slice(0, 3).join(", ")
      const files = names.length > 3 ? `${shown} …` : shown
      return files ? { key: "chat.preview.results.applyConflict", params: { files }, agentAsked: error.agentAsked } : { key: "chat.preview.results.applyConflictNoFiles", agentAsked: error.agentAsked }
    }
    case "main-dirty":
      return { key: "chat.preview.results.applyMainDirty", agentAsked: false }
    case "made-up":
      // The message is the name of the other chat of the chain whose items wait
      return error.message ? { key: "chat.preview.results.applyMadeUpIn", params: { name: error.message }, agentAsked: false } : { key: "chat.preview.results.applyMadeUp", agentAsked: false }
    case "unfinished":
      return { key: "chat.preview.results.applyUnfinished", agentAsked: false }
    default:
      return error.message ? { key: error.gaveUp ? "chat.preview.results.applyFailedGaveUp" : "chat.preview.results.applyFailed", params: { message: error.message }, agentAsked: false } : { key: "chat.preview.results.applyFailedNoMessage", agentAsked: false }
  }
}
