/**
 * The order of the sidebar's projects, read from the runtime (`projects.sidebarOrder`) so every device agrees: how the list is
 * sorted and the order the owner dragged it into. A change shows at once and is rolled back if the runtime refuses it.
 */
import { useCallback } from "react"
import { toast } from "sonner"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"

export type SidebarSort = "activity" | "recent" | "manual"
export interface SidebarOrder { sort: SidebarSort; ids: readonly string[] }
const DEFAULT: SidebarOrder = { sort: "activity", ids: [] }

export interface SidebarOrderControl {
  order: SidebarOrder
  setSort: (sort: SidebarSort) => void
  /** The owner dragged: this is the whole order now, and the sort becomes «manual». */
  setManual: (ids: readonly string[]) => void
}

export function useSidebarOrder(): SidebarOrderControl {
  const t = useT()
  const utils = trpc.useUtils()
  const query = trpc.projects.sidebarOrder.useQuery(undefined, { staleTime: 30_000, retry: false })
  const mutation = trpc.projects.setSidebarOrder.useMutation({
    onMutate: async (change) => {
      await utils.projects.sidebarOrder.cancel()
      const previous = utils.projects.sidebarOrder.getData()
      utils.projects.sidebarOrder.setData(undefined, (old) => ({ sort: change.sort ?? old?.sort ?? "activity", ids: change.ids ?? old?.ids ?? [] }))
      return { previous }
    },
    onError: (_error, _input, context) => {
      utils.projects.sidebarOrder.setData(undefined, context?.previous)
      toast.error(t("macDock.sidebarOrder.failed"))
    },
    onSuccess: (data) => { utils.projects.sidebarOrder.setData(undefined, data) },
  })
  const { mutate } = mutation
  const setSort = useCallback((sort: SidebarSort) => mutate({ sort }), [mutate])
  const setManual = useCallback((ids: readonly string[]) => mutate({ sort: "manual", ids: [...ids] }), [mutate])
  return { order: query.data ?? DEFAULT, setSort, setManual }
}

/** The ids of `shown` after `dragged` moved next to `target` (before it, or after it); the ids not shown keep their place at the end. */
export function moveProject(shown: readonly string[], dragged: string, target: string, after: boolean, rest: readonly string[] = []): string[] {
  if (dragged === target || !shown.includes(dragged) || !shown.includes(target)) return [...shown, ...rest.filter((id) => !shown.includes(id))]
  const without = shown.filter((id) => id !== dragged)
  const at = without.indexOf(target) + (after ? 1 : 0)
  const next = [...without.slice(0, at), dragged, ...without.slice(at)]
  return [...next, ...rest.filter((id) => !next.includes(id))]
}
