/**
 * A message for a task whose chat is already running a turn that Gora did not start (the owner typed in the task
 * chat, a run started outside the runner) is queued behind that turn, never refused: a refusal became a false
 * «failed» task update and cost the main agent a turn (11 times in 2 days).
 */

/** How often the running turn is looked at while a message waits for it. */
export const TURN_WAIT_POLL_MS = 2_000
/** A turn that does not end in this long is no longer waited for (the task is parked and the main agent told). */
export const TURN_WAIT_MAX_MS = 30 * 60_000

export type TurnWaitResult = "free" | "cancelled" | "timeout"

export async function waitForTurnEnd(options: {
  isStreaming: () => Promise<boolean>
  cancelled: () => boolean
  /** Called on every look: the waiting task is alive, not silent. */
  tick?: () => void
  pollMs?: number
  maxMs?: number
}): Promise<TurnWaitResult> {
  const pollMs = options.pollMs ?? TURN_WAIT_POLL_MS
  const deadline = Date.now() + (options.maxMs ?? TURN_WAIT_MAX_MS)
  for (;;) {
    if (options.cancelled()) return "cancelled"
    if (!(await options.isStreaming())) return "free"
    if (Date.now() >= deadline) return "timeout"
    options.tick?.()
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}
