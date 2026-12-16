/**
 * The owner's own model pick of a chat, written to the server in order (models.setChatOverride).
 *
 * A pick can fire several writes back to back (switch the provider, then pick its model; the dock and the composer both react).
 * Sent concurrently they may land in any order and the older one (`{provider, model: null}`) can win. Here every chat has one
 * queue: a write waits for the one in flight, only the newest waiting write is sent, and a write equal to the one just made is
 * skipped. A pick made in this window also marks the chat as «explicit» so the turn tells the server the provider is the owner's
 * (`providerSource: "user"`); a different choice arriving from the server (another device) clears the mark.
 */
import type { ModelChoice } from "../../../../shared/model-config"

type Send = (choice: ModelChoice | null) => Promise<unknown>
type Queue = { inFlight: Promise<void> | null; waiting: { choice: ModelChoice | null; send: Send; done: Array<() => void> } | null; latest: ModelChoice | null | undefined; picked: boolean }

const queues = new Map<string, Queue>()

function queueOf(subChatId: string): Queue {
  let queue = queues.get(subChatId)
  if (!queue) { queue = { inFlight: null, waiting: null, latest: undefined, picked: false }; queues.set(subChatId, queue) }
  return queue
}

/** Every field of a choice that changes what runs (effort included: unlike the settings screen's comparison). */
export function sameStoredChoice(a: ModelChoice | null | undefined, b: ModelChoice | null | undefined): boolean {
  if (!a || !b) return a === b
  return a.provider === b.provider && (a.model ?? null) === (b.model ?? null) && a.effort === b.effort && (a.level ?? null) === (b.level ?? null) && Boolean(a.ultra) === Boolean(b.ultra)
}

/**
 * A model picked without an explicit level keeps the chat's stored one when the provider stays the same (a pick of another model of
 * Claude must not drop the level or «Ультракод» the owner set). A pick that names a level, or another provider, stands as it is.
 */
export function keepStoredLevel(stored: ModelChoice | null | undefined, picked: ModelChoice): ModelChoice {
  if (!stored || stored.provider !== picked.provider) return picked
  if (picked.level || picked.ultra || picked.effort !== "normal") return picked
  return { ...picked, effort: stored.effort, ...(stored.level ? { level: stored.level } : {}), ...(stored.ultra ? { ultra: true } : {}) }
}

/** The newest choice written (or waiting to be written) for the chat in this window; undefined when nothing was written here. */
export function latestChatChoice(subChatId: string): ModelChoice | null | undefined {
  return queues.get(subChatId)?.latest
}

/** The owner picked in this window and the server has not shown a different choice since. */
export function hasUserPick(subChatId: string): boolean {
  return queues.get(subChatId)?.picked === true
}

/**
 * The turn may tell the server «this provider is the owner's own pick»: only when the pick made in this window names exactly the
 * provider the turn goes out with. A transport left on an older provider (a stale local pin) is not the picker's choice, so the
 * server then routes by the chat choice instead of obeying it.
 */
export function isExplicitPickFor(subChatId: string, provider: string): boolean {
  const queue = queues.get(subChatId)
  return queue?.picked === true && queue.latest?.provider === provider
}

/** The server shows a choice this window did not write (another device, Settings): the mark no longer holds. */
export function noteServerChoice(subChatId: string, choice: ModelChoice | null): void {
  const queue = queues.get(subChatId)
  if (!queue || !queue.picked) return
  if (queue.inFlight || queue.waiting) return
  if (!sameStoredChoice(choice, queue.latest ?? null)) { queue.picked = false; queue.latest = undefined }
}

/** Write the chat's own choice in order. Resolves when this write (or the newer one that replaced it) has been sent. */
export function writeChatChoice(subChatId: string, choice: ModelChoice | null, send: Send): Promise<void> {
  const queue = queueOf(subChatId)
  if (queue.latest !== undefined && sameStoredChoice(queue.latest, choice)) {
    queue.picked = choice !== null
    return queue.inFlight ?? Promise.resolve()
  }
  queue.latest = choice
  queue.picked = choice !== null
  return new Promise<void>((resolve) => {
    if (queue.waiting) { queue.waiting.choice = choice; queue.waiting.send = send; queue.waiting.done.push(resolve) } else queue.waiting = { choice, send, done: [resolve] }
    if (!queue.inFlight) drain(queue)
  })
}

function drain(queue: Queue): void {
  // `inFlight` is cleared inside the loop's own continuation, so a write arriving as it ends starts a new drain.
  queue.inFlight = (async () => {
    try {
      while (queue.waiting) {
        const job = queue.waiting
        queue.waiting = null
        try { await job.send(job.choice) } catch { if (!queue.waiting) { queue.latest = undefined; queue.picked = false } }
        for (const done of job.done) done()
      }
    } finally {
      queue.inFlight = null
    }
  })()
}

export function resetChatChoiceWritersForTests(): void {
  queues.clear()
}
