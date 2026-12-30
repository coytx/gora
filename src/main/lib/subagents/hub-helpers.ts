/**
 * The helpers of the main chat (the Hub) outlive its turns. The owner's next message does not stop them; the owner's
 * Stop (the button, /stop in Telegram) stops all of them, those an earlier turn started and those still waiting for a
 * free place too.
 */
import { isChildRun } from "../project-orchestrator/drain"
import { hubChatOfSubChat } from "../project-orchestrator/hub-link"
import { getRunRegistry } from "../runs/registry"

/**
 * A message that follows a Stop this fast makes it «прервать и отправить»: the desktop sends that as a Stop and then the
 * message (its own queue waits a second after a plain Stop, so that one is not taken back).
 */
export const HUB_STOP_GRACE_MS = 750

/** The cancel reason of a turn that a newer message of the owner takes the place of (runs/registry.ts). */
export const SUPERSEDED_REASON = "Superseded by a newer message"

/** A turn of the main chat, not a helper's own run. */
export function isHubTurnRun(runId: string): boolean {
  const run = getRunRegistry().get(runId)
  return Boolean(run && !isChildRun(run) && hubChatOfSubChat(run.subChatId))
}

const pending = new Map<string, ReturnType<typeof setTimeout>>()
const stops = new Map<string, AbortController>()

const ownerWaiting = new Map<string, AbortController>()

function waitingOf(runId: string): AbortController {
  let waiting = ownerWaiting.get(runId)
  if (!waiting) {
    ownerWaiting.set(runId, waiting = new AbortController())
    const forget = () => { ownerWaiting.delete(runId) }
    void getRunRegistry().whenFinished(runId).then(forget, forget)
  }
  return waiting
}

/** Aborted once a message of the owner waits behind this turn of the main chat: nothing in the turn may keep it waiting. */
export function hubOwnerWaitingSignal(runId: string): AbortSignal {
  return waitingOf(runId).signal
}

/** A message of the owner waits for the sub-chat's turn (only the main chat's turns listen). */
export function ownerWaitsForHub(subChatId: string): void {
  if (!hubChatOfSubChat(subChatId)) return
  const run = getRunRegistry().activeForSubChat(subChatId)
  if (run) waitingOf(run.id).abort()
}

/** Aborted when the helpers of the sub-chat that are not running yet must not start any more. */
export function hubStopSignal(subChatId: string): AbortSignal {
  let stop = stops.get(subChatId)
  if (!stop) stops.set(subChatId, stop = new AbortController())
  return stop.signal
}

export function dropQueuedHubHelpers(subChatId: string): void {
  stops.get(subChatId)?.abort()
  stops.delete(subChatId)
}

/** A Stop was pressed and may still turn out to be «прервать и отправить»: the helpers are left alone meanwhile. */
export function isHubStopPending(subChatId: string): boolean {
  return pending.has(subChatId)
}

function disarm(subChatId: string): void {
  clearTimeout(pending.get(subChatId))
  pending.delete(subChatId)
}

/** Stop every helper of the main chat's sub-chat, whichever turn started it. Returns how many were running. */
export function stopHubHelpers(subChatId: string): number {
  disarm(subChatId)
  dropQueuedHubHelpers(subChatId)
  const registry = getRunRegistry()
  return registry.listActive({ subChatId })
    .filter((run) => run.parentRunId && !(registry.getInput(run.id) as { serviceJob?: unknown } | null)?.serviceJob)
    .filter((run) => registry.cancel(run.id, "Cancelled by user"))
    .length
}

/**
 * The owner stops a run (`cancel` does it). For a turn of the main chat its helpers stop with it, after `graceMs`
 * (0: at once). A helper's own run and every other chat: only the run.
 */
export function ownerStopsRun(runId: string, cancel: () => boolean, graceMs = HUB_STOP_GRACE_MS): boolean {
  if (!isHubTurnRun(runId)) return cancel()
  const { subChatId } = getRunRegistry().get(runId)!
  disarm(subChatId)
  if (graceMs <= 0) {
    const cancelled = cancel()
    if (cancelled) stopHubHelpers(subChatId)
    return cancelled
  }
  // Marked before the run is aborted: its abort listeners look (subagent-bridge.ts detachesFromParent).
  const timer = setTimeout(() => stopHubHelpers(subChatId), graceMs)
  timer.unref?.()
  pending.set(subChatId, timer)
  const cancelled = cancel()
  if (!cancelled) disarm(subChatId)
  return cancelled
}

/** The owner's message arrived: a Stop just before it was «прервать и отправить», the helpers go on. */
export function ownerWroteToHub(subChatId: string): void {
  if (pending.has(subChatId)) disarm(subChatId)
}
