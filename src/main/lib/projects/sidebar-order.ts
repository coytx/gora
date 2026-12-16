/**
 * The order of the projects in the sidebar, kept per owner on the runtime (`hub_runtime`, key `projects.sidebarOrder`) so
 * the desktop, the web and the phone agree. `sort` is how the list is ordered when nothing was dragged: by what needs the
 * owner and by activity («activity», the default), or by the last message («recent»). `manual` lists the ids the owner put
 * in order by dragging; with `sort: "manual"` that order wins.
 */
import { getJson, setJson, type KvSqlite } from "../db/kv"

export const SIDEBAR_ORDER_KEY = "projects.sidebarOrder"
export const SIDEBAR_SORTS = ["activity", "recent", "manual"] as const
export type SidebarSort = (typeof SIDEBAR_SORTS)[number]
export interface SidebarOrder { sort: SidebarSort; ids: string[] }
export const MAX_ORDERED_PROJECTS = 500

export function readSidebarOrder(sqlite?: KvSqlite): SidebarOrder {
  const value = getJson<Partial<SidebarOrder>>(SIDEBAR_ORDER_KEY, sqlite)
  const sort = SIDEBAR_SORTS.includes(value?.sort as SidebarSort) ? (value!.sort as SidebarSort) : "activity"
  const ids = Array.isArray(value?.ids) ? [...new Set(value!.ids.filter((id): id is string => typeof id === "string" && id.length > 0))] : []
  return { sort, ids: ids.slice(0, MAX_ORDERED_PROJECTS) }
}

/** Saves a change; `existing` drops the ids of projects that are gone. A missing part keeps what was stored. */
export function writeSidebarOrder(change: { sort?: SidebarSort; ids?: readonly string[] }, options: { existing?: ReadonlySet<string>; sqlite?: KvSqlite } = {}): SidebarOrder {
  const current = readSidebarOrder(options.sqlite)
  let ids = change.ids ? [...new Set(change.ids)] : current.ids
  if (options.existing) ids = ids.filter((id) => options.existing!.has(id))
  const next: SidebarOrder = { sort: change.sort ?? current.sort, ids: ids.slice(0, MAX_ORDERED_PROJECTS) }
  setJson(SIDEBAR_ORDER_KEY, next, options.sqlite)
  return next
}
