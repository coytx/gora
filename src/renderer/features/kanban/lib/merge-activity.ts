/** The server's view of the board's activity (`kanban.activity`) merged into what this window knows by itself. */
export interface ServerActivity {
  working: readonly string[]
  needsInput: readonly string[]
  /** Task chats that did not finish (an older server sends none). */
  unfinished?: ReadonlyArray<{ chatId: string; outcome: "failed" | "cancelled" | "stalled" }>
}

/** Chats in «В работе»: loading in this window plus the server's working chats. */
export function mergeWorking(local: Iterable<string>, activity: ServerActivity | undefined): Set<string> {
  return new Set([...local, ...(activity?.working ?? [])])
}

/** Chats in «Нужен ответ»: asking in this window plus the server's chats waiting for an answer. */
export function mergeNeedsInput(local: Iterable<string>, activity: ServerActivity | undefined): Set<string> {
  return new Set([...local, ...(activity?.needsInput ?? [])])
}

/** The server's unfinished task chats: how each ended (or that it stalled). */
export function taskOutcomes(activity: ServerActivity | undefined) {
  return new Map((activity?.unfinished ?? []).map((entry) => [entry.chatId, entry.outcome]))
}
