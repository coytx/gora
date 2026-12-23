import { compareWorkProjects, listedChats, pinnedProjectsFirst, type WpProject } from "../work-projects/work-projects-model"
import { isPrivateProject } from "../project-orchestrator/project-visibility"
import type { OverviewProject } from "../project-orchestrator/project-rows"

/** How many chats the sidebar shows under the open project. */
export const SIDEBAR_CHAT_LIMIT = 5

export interface SidebarProjectRow {
  id: string
  name: string
  project: Pick<OverviewProject, "id" | "iconAssetId" | "iconPath" | "updatedAt">
  /** One of its chats waits for the owner. */
  waiting: boolean
  /** An agent works in it. */
  working: boolean
  /** Names of its chats (the main chat has none), for the search. */
  chatNames: string[]
  /** The owner pinned it: it is listed first, under «Закреплённые». */
  pinned?: boolean
  /** A private project (it sits in its own section on «Все проекты»): it cannot be archived from the sidebar. */
  private?: boolean
  /** A private project the owner pinned while the code lock is closed: a name and a lock, opening it asks for the code. */
  locked?: boolean
}
/** A chat under the open project. The main chat is not one: it opens with the project. */
export interface SidebarChatItem { id: string; name: string | null; waiting: boolean }
export interface SidebarModel {
  /** All work projects that are not archived: the pinned ones first (in pin order), then waiting for the owner, then working, then by last activity. */
  projects: SidebarProjectRow[]
  /** The archived projects (most recent first), for the quiet «Архив» row at the end of the list. */
  archivedProjects: SidebarProjectRow[]
  /** The project whose chat (or new-chat form) is open, if any. */
  openProjectId: string | null
  chats: SidebarChatItem[]
  /** Chats of the open project (not its main chat) that did not fit: «Ещё N». */
  moreCount: number
}

export interface SidebarModelInput {
  /** The work projects as «Рабочие проекты» reads them (same data, same waiting / working logic). */
  workProjects: readonly WpProject[]
  archivedProjectIds: ReadonlySet<string>
  selectedChatId: string | null
  /** The project of the new-chat form / draft when no chat is open. */
  fallbackProjectId: string | null
  /** Pinned project ids, in pin order. */
  pinnedProjectIds?: readonly string[]
  /** How the list is sorted and the order the owner dragged it into (default: by what needs the owner, then activity). */
  order?: { sort: "activity" | "recent" | "manual"; ids: readonly string[] }
  /**
   * The private projects may be shown (a code exists and was entered). Without it a private project is not listed, whether
   * or not it is pinned; a pinned one shows as a locked row.
   */
  privateAccess?: boolean
  /** Pinned private projects the runtime hides from this device (it is locked): name only. */
  lockedPinned?: readonly { id: string; name: string }[]
}

/** The chats of a project without its main one: waiting ones first, the rest keep their order (newest first). */
export function sidebarChatItems(wp: Pick<WpProject, "chats">): SidebarChatItem[] {
  const all = listedChats(wp.chats).map((chat) => ({ id: chat.id, name: chat.name, waiting: chat.state === "wait" }))
  return [...all.filter((item) => item.waiting), ...all.filter((item) => !item.waiting)]
}

const time = (date: Date | null | undefined) => date?.getTime() ?? 0

/** The list in the order the owner chose: «activity» (waiting, working, then the latest activity), «recent» (the latest message only) or the dragged order. */
export function sortSidebarProjects(list: readonly WpProject[], order: NonNullable<SidebarModelInput["order"]> | undefined): WpProject[] {
  const sorted = [...list]
  if (order?.sort === "recent") return sorted.sort((a, b) => time(b.lastActivity) - time(a.lastActivity) || a.project.name.localeCompare(b.project.name))
  if (order?.sort === "manual") {
    const rank = new Map(order.ids.map((id, index) => [id, index]))
    const known = sorted.filter((wp) => rank.has(wp.project.id)).sort((a, b) => rank.get(a.project.id)! - rank.get(b.project.id)!)
    // Projects the owner never placed (new ones) come after the placed ones, in the default order
    return [...known, ...sorted.filter((wp) => !rank.has(wp.project.id)).sort(compareWorkProjects)]
  }
  return sorted.sort(compareWorkProjects)
}

/** The sidebars projects and the open projects chats, taken from the work projects model. */
export function buildSidebarModel(input: SidebarModelInput): SidebarModel {
  const { workProjects, archivedProjectIds, selectedChatId } = input
  const privateAccess = input.privateAccess ?? true
  const pinnedIds = input.pinnedProjectIds ?? []
  const pinned = new Set(pinnedIds)
  // A private project is not in the list unless the owner pinned it; while the code lock is closed it is only a locked row
  const isPrivate = (wp: WpProject) => isPrivateProject(wp.project)
  const listable = workProjects.filter((wp) => !archivedProjectIds.has(wp.project.id) && (!isPrivate(wp) || (pinned.has(wp.project.id) && privateAccess)))
  const manual = input.order?.sort === "manual"
  // In the dragged order the pinned ones follow it too, so they can be moved among themselves
  const pinRank = manual ? [...pinnedIds].sort((a, b) => { const ids = input.order!.ids; const ia = ids.indexOf(a), ib = ids.indexOf(b); return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib) }) : pinnedIds
  const usable = pinnedProjectsFirst(sortSidebarProjects(listable, input.order), pinRank)
  const toRow = (wp: WpProject): SidebarProjectRow => ({
    id: wp.project.id,
    name: wp.project.name,
    project: wp.project,
    waiting: wp.state === "wait",
    working: wp.state === "work",
    chatNames: wp.chats.filter((chat) => !chat.isMain && chat.name).map((chat) => chat.name as string),
    pinned: pinned.has(wp.project.id),
    ...(isPrivate(wp) ? { private: true } : {}),
  })
  const lockedRow = (id: string, name: string, project?: WpProject["project"]): SidebarProjectRow => ({
    id, name, project: (project ?? { id, iconAssetId: null, iconPath: null, updatedAt: null }) as SidebarProjectRow["project"],
    waiting: false, working: false, chatNames: [], pinned: true, private: true, locked: true,
  })
  const projects = usable.map(toRow)
  if (!privateAccess) {
    // The pinned private projects the lock hides: first those the data still names, then those the runtime reports by name
    const stubs = [
      ...workProjects.filter((wp) => isPrivate(wp) && pinned.has(wp.project.id) && !archivedProjectIds.has(wp.project.id)).map((wp) => lockedRow(wp.project.id, wp.project.name, wp.project)),
      ...(input.lockedPinned ?? []).filter((item) => !workProjects.some((wp) => wp.project.id === item.id)).map((item) => lockedRow(item.id, item.name)),
    ]
    // They stand among the pinned ones, in pin order
    const rank = (id: string) => { const at = pinRank.indexOf(id); return at < 0 ? 1e9 : at }
    const pinnedRows = [...projects.filter((row) => row.pinned), ...stubs].sort((a, b) => rank(a.id) - rank(b.id))
    projects.splice(0, projects.length, ...pinnedRows, ...projects.filter((row) => !row.pinned))
  }
  const archivedProjects = workProjects.filter((wp) => archivedProjectIds.has(wp.project.id) && !isPrivateProject(wp.project)).sort(compareWorkProjects).map(toRow)

  // The open project: the one that owns the selected chat (its main chat and its task chats included)
  const owner = selectedChatId
    ? workProjects.find((wp) => wp.chats.some((chat) => chat.id === selectedChatId) || wp.project.tasks.some((task) => task.taskChatId === selectedChatId))?.project.id ?? null
    : null
  const openProjectId = owner ?? (selectedChatId ? null : input.fallbackProjectId)

  const open = usable.find((wp) => wp.project.id === openProjectId)
  // The main chat has no row of its own: its waiting state still marks the project row (SidebarProjectRow.waiting)
  const items = open ? sidebarChatItems(open) : []
  let shown = items.slice(0, SIDEBAR_CHAT_LIMIT)
  const active = items.find((item) => item.id === selectedChatId)
  // The chat that is open always has its row
  if (active && !shown.includes(active)) shown = [...shown.slice(0, SIDEBAR_CHAT_LIMIT - 1), active]
  return { projects, archivedProjects, openProjectId, chats: shown, moreCount: items.length - shown.length }
}

/** The sidebar search: a project matches by its name or by the name of any of its chats. */
export function filterSidebarProjects<T extends Pick<SidebarProjectRow, "name" | "chatNames">>(projects: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...projects]
  return projects.filter((row) => row.name.toLowerCase().includes(q) || row.chatNames.some((name) => name.toLowerCase().includes(q)))
}
