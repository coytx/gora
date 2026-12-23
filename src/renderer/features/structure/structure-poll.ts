import { createContext, useContext, useEffect, useRef, useState } from "react"

/**
 * How often the Structure tab asks the server. Every one of these queries merges the whole project on a cache miss, so they
 * are slow, they stop while the window is hidden (React Query pauses them) and they refetch when the window gets focus again.
 */
export const STRUCTURE_POLL = {
  get: 15_000,
  processes: 20_000,
  map: 30_000,
  flow: 30_000,
  gaps: 60_000,
  branches: 15_000,
} as const

/** False while the tab is mounted but not on screen (the dock hides it with CSS): nothing is polled then. */
export const StructureOnScreen = createContext(true)

/** Whether the element the returned ref is put on can be seen; looked at once a second (CSS visibility has no event). */
export function useOnScreen(): [boolean, (el: Element | null) => void] {
  const [el, setEl] = useState<Element | null>(null)
  const [onScreen, setOnScreen] = useState(true)
  useEffect(() => {
    if (!el || typeof el.checkVisibility !== "function") return
    const look = () => setOnScreen(el.checkVisibility({ visibilityProperty: true }))
    look()
    const timer = setInterval(look, 1_000)
    return () => clearInterval(timer)
  }, [el])
  return [onScreen, setEl]
}

/** Options shared by the polled queries. */
export const useStructurePollOptions = (ms: number | false) => ({
  retry: false as const,
  refetchInterval: useContext(StructureOnScreen) ? ms : (false as const),
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: true,
})

/** A probed read is still fetched this often, in case a change fell between its reading and the first probe. */
const SAFETY_MS = 120_000

/**
 * Options of a heavy read whose changes a `revOnly` probe tells about (see `useRefetchOnRev`). A server that does not know
 * `revOnly` refuses the probe: then the read is polled as before.
 */
export function useProbedOptions(probe: { errorUpdatedAt: number; dataUpdatedAt: number }, ms: number) {
  const failed = probeFailed(probe)
  const onScreen = useContext(StructureOnScreen)
  const options = useStructurePollOptions(ms)
  return {
    ...options,
    // a read that failed is asked again at the usual pace
    refetchInterval: onScreen ? (query: { state: { status: string } }) => (failed || query.state.status === "error" ? ms : SAFETY_MS) : (false as const),
    refetchOnWindowFocus: failed,
  }
}

/** Not `isError`: a probe that never got an answer drops that flag while it asks again, and the timers would restart each time. */
export const probeFailed = (probe: { errorUpdatedAt: number; dataUpdatedAt: number }): boolean => probe.errorUpdatedAt > probe.dataUpdatedAt

// several views share one read: only the first to see a new revision asks for it
const asked = new Map<string, { rev: string; at: number }>()

export function useRefetchOnRev(scope: string, probe: unknown, refetch: () => unknown): void {
  const rev = (probe as { rev?: string } | undefined)?.rev
  const seen = useRef<{ scope: string; rev: string } | null>(null)
  useEffect(() => {
    if (rev === undefined) return
    const before = seen.current
    seen.current = { scope, rev }
    if (!before || before.scope !== scope || before.rev === rev) return
    const last = asked.get(scope)
    if (last?.rev === rev && Date.now() - last.at < 2_000) return
    asked.set(scope, { rev, at: Date.now() })
    void refetch()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, rev])
}
