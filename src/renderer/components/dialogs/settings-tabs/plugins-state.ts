/**
 * The state of the «Плагины» page, read once: the catalog's install states and the installed list come in ONE answer
 * (`plugins.overview`), so a card's «Установлен» and the row in «Установленные» are the same fact. Also the installs the
 * owner started here, tracked from the click to their end.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import type { InstalledPlugin } from "../../../../shared/plugin-installed"
import { trpc } from "../../../lib/trpc"
import { nextInstallPhase, statesSignature, type CatalogState, type TrackedInstall } from "./plugins-model"
import type { EntryContents } from "../../../../shared/plugin-catalog"

export interface StatusEntry { state: CatalogState; contents?: EntryContents; missingVariables?: string[]; error?: { code: string; detail: string } }
type Overview = { status: Record<string, StatusEntry>; installed: InstalledPlugin[] }

const NO_STATUS: Record<string, StatusEntry> = {}
const NO_PLUGINS: InstalledPlugin[] = []
const isBusy = (status: Record<string, StatusEntry>) => Object.values(status).some((item) => item.state === "installing" || item.state === "removing")

export function usePluginsOverview(enabled: boolean) {
  const utils = trpc.useUtils()
  const query = trpc.plugins.overview.useQuery(undefined, {
    enabled, staleTime: 5_000, refetchOnWindowFocus: true,
    refetchInterval: (query: { state: { data: unknown } }) => (isBusy(((query.state.data as Overview | undefined)?.status) ?? NO_STATUS) ? 1000 : false),
  })
  const data = query.data as Overview | undefined
  const status = data?.status ?? NO_STATUS
  const installed = data?.installed ?? NO_PLUGINS
  // Any change of a state (not only the end of an install this window watched) makes the lists built from it stale.
  const signature = statesSignature(status)
  const previous = useRef<string | null>(null)
  useEffect(() => {
    if (!data) return
    if (previous.current !== null && previous.current !== signature) {
      void utils.plugins.list.invalidate()
      void utils.plugins.installedHealth.invalidate()
      void utils.plugins.extRecommended.invalidate()
    }
    previous.current = signature
  }, [data, signature, utils])
  const refetch = useCallback(() => query.refetch(), [query])
  return { status, installed, refetch, isLoading: query.isLoading, busy: isBusy(status), /** When this answer was read: an install's result is only read from an answer newer than its request. */ updatedAt: (query as { dataUpdatedAt?: number }).dataUpdatedAt ?? 0 }
}

type Tracked = TrackedInstall & { /** When the install request returned. */ requestedAt?: number }

/** Installs started in this window: `starting` from the click, then what the server says, ending `done` or `failed`. */
export function useInstallTracker(status: Record<string, StatusEntry>, refetch: () => unknown, updatedAt = 0) {
  const [tracked, setTracked] = useState<Record<string, Tracked>>({})
  const patch = (id: string, change: Partial<Tracked>) => setTracked((all) => (all[id] ? { ...all, [id]: { ...all[id]!, ...change } } : all))
  const install = trpc.plugins.catalogInstall.useMutation({
    onSuccess: (_result: unknown, input: { id: string }) => { patch(input.id, { requestedAt: Date.now() }); void refetch() },
    onError: (error: { message?: string }, input: { id: string }) => { patch(input.id, { requestedAt: Date.now(), refused: error.message || "—", phase: "failed" }); void refetch() },
  })
  useEffect(() => {
    setTracked((all) => {
      let next = all
      for (const [id, item] of Object.entries(all)) {
        // The state from before the request (a failed try, an older version) is not this install's result.
        const phase = nextInstallPhase(item, status[id]?.state, item.requestedAt !== undefined && (!updatedAt || updatedAt >= item.requestedAt))
        if (phase !== item.phase) next = { ...next, [id]: { ...item, phase } }
      }
      return next
    })
  }, [status, tracked, updatedAt])
  const start = useCallback((id: string) => {
    setTracked((all) => ({ ...all, [id]: { phase: "starting", at: Date.now() } }))
    install.mutate({ id })
  }, [install])
  const dismiss = useCallback((id: string) => setTracked((all) => { const { [id]: _gone, ...rest } = all; return rest }), [])
  return { tracked, start, dismiss }
}
