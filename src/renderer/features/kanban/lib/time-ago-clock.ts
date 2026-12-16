import { useSyncExternalStore } from "react"
import { useT } from "../../../lib/i18n"
import { formatAgo } from "../../work-projects/work-projects-model"

/**
 * One shared clock for every relative time on the board: a single 30 s timer (only while a card is mounted and the
 * window is visible), and a tick when the window becomes visible again. A card re-renders only when its label changes.
 */
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | null = null

function tick() {
  for (const listener of listeners) listener()
}

function onVisibility() {
  if (typeof document !== "undefined" && document.visibilityState === "visible") tick()
}

function start() {
  if (timer !== null) return
  timer = setInterval(() => {
    if (typeof document === "undefined" || document.visibilityState === "visible") tick()
  }, 30_000)
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility)
}

function stop() {
  if (timer !== null) clearInterval(timer)
  timer = null
  if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  start()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) stop()
  }
}

export function useTimeAgo(timestamp: Date | undefined): string {
  const t = useT()
  const label = () => (timestamp ? formatAgo(timestamp, t) : t("shell.sidebar.ago.now"))
  return useSyncExternalStore(subscribe, label, label)
}

/** Test hook: how many components wait on the clock. */
export function clockListenerCount(): number {
  return listeners.size
}
