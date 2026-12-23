import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { useAtom, useSetAtom } from "jotai"
import { trpc } from "../../lib/trpc"
import { desktopViewAtom, rootViewAtom, selectedAgentChatIdAtom, selectedDraftIdAtom, selectedProjectAtom, showNewChatFormAtom } from "../agents/atoms"
import { toSelectedProject } from "./agents-sidebar"
import { useProjectArchive } from "../project-orchestrator/use-project-archive"
import { useWorkProjectsData } from "../work-projects/use-work-projects-data"
import { useProjectPins } from "../work-projects/project-pins"
import { usePrivateGate } from "../work-projects/private-lock"
import { moveProject, useSidebarOrder, type SidebarOrder, type SidebarSort } from "../work-projects/sidebar-order"
import { buildSidebarModel, sidebarChatItems, type SidebarChatItem, type SidebarModel } from "./sidebar-model"
import { useOpenChat } from "./use-open-chat"
import { useOpenProjectChat } from "./use-open-project-chat"

export interface SidebarProjects extends SidebarModel {
  openChat: (chatId: string) => void
  openProject: (projectId: string) => void
  newChat: (projectId: string) => void
  /** Every chat of a listed project but its main one, and which one is main (the folded rail shows them beside the icon). */
  chatsOf: (projectId: string) => { mainChatId: string | null; chats: SidebarChatItem[] }
  /** Pin or unpin a project (kept on the runtime, so every device follows). */
  pinProject: (projectId: string, pinned: boolean) => void
  /** Rename a project; rejects when the runtime refuses. */
  renameProject: (projectId: string, name: string) => Promise<void>
  /** «В архив»: the same action as on «Все проекты» (one toast with «Отменить», one ⌘Z entry). */
  archiveProject: (projectId: string) => void
  /** «Вернуть из архива». */
  restoreProject: (projectId: string) => void
  /** How the list is sorted and the dragged order (kept on the runtime). */
  order: SidebarOrder
  setSort: (sort: SidebarSort) => void
  /** The owner dropped `dragged` before or after `target` (two rows of the same group): the list is ordered by hand from now on. */
  reorder: (dragged: string, target: string, after: boolean) => void
  /** The code dialog of the private projects: render it once next to the list. */
  lockDialog: ReactNode
}

/** The main sidebar's projects and the open project's chats, with the actions to open, pin and rename them. */
export function useSidebarProjects(): SidebarProjects {
  const data = useWorkProjectsData()
  const [selectedChatId, setSelectedChatId] = useAtom(selectedAgentChatIdAtom)
  const [selectedProject, setSelectedProject] = useAtom(selectedProjectAtom)
  const [selectedDraftId, setSelectedDraftId] = useAtom(selectedDraftIdAtom)
  const [showNewChatForm, setShowNewChatForm] = useAtom(showNewChatFormAtom)
  const setDesktopView = useSetAtom(desktopViewAtom)
  const setRootView = useSetAtom(rootViewAtom)
  const projectList = trpc.projects.list.useQuery()
  const { archivedProjectIds: archived, archiveProjects, restoreProjects } = useProjectArchive()
  const openChat = useOpenChat()
  const openProject = useOpenProjectChat(data.projects)
  const pins = useProjectPins()
  const gate = usePrivateGate()
  const orderControl = useSidebarOrder()
  const lockedPinned = trpc.projects.privateLockedPinned.useQuery(undefined, { enabled: gate.lock.locked, staleTime: 30_000, retry: false })
  const utils = trpc.useUtils()
  const rename = trpc.projects.rename.useMutation()

  const model = useMemo(() => buildSidebarModel({
    workProjects: data.projects,
    archivedProjectIds: archived,
    selectedChatId,
    fallbackProjectId: selectedDraftId || showNewChatForm ? selectedProject?.id ?? null : null,
    pinnedProjectIds: pins.ids,
    order: orderControl.order,
    privateAccess: gate.lock.access,
    lockedPinned: lockedPinned.data ?? [],
  }), [data.projects, archived, selectedChatId, selectedDraftId, showNewChatForm, selectedProject?.id, pins.ids, orderControl.order, gate.lock.access, lockedPinned.data])

  // «Новый чат» in a project: the new-chat form with that project picked (what the old column's project menu did)
  const newChat = useCallback((projectId: string) => {
    const project = projectList.data?.find((item) => item.id === projectId)
    if (project) setSelectedProject(toSelectedProject(project))
    setSelectedChatId(null)
    setSelectedDraftId(null)
    setShowNewChatForm(true)
    setDesktopView(null)
    setRootView("workspace")
  }, [projectList.data, setSelectedProject, setSelectedChatId, setSelectedDraftId, setShowNewChatForm, setDesktopView, setRootView])

  // A locked private project the owner pinned: the code first, then the project (it only exists for this device after the unlock)
  const [pendingOpen, setPendingOpen] = useState<string | null>(null)
  const openAllowed = useCallback((projectId: string) => {
    if (model.projects.find((row) => row.id === projectId)?.locked) gate.request(() => setPendingOpen(projectId))
    else openProject(projectId)
  }, [model.projects, gate, openProject])
  useEffect(() => {
    if (!pendingOpen || !gate.lock.access || !data.projects.some((wp) => wp.project.id === pendingOpen)) return
    setPendingOpen(null)
    openProject(pendingOpen)
  }, [pendingOpen, gate.lock.access, data.projects, openProject])

  const chatsOf = useCallback((projectId: string) => {
    const wp = data.projects.find((item) => item.project.id === projectId)
    return { mainChatId: wp?.project.projectChatId ?? null, chats: wp ? sidebarChatItems(wp) : [] }
  }, [data.projects])

  const { setManual } = orderControl
  const reorder = useCallback((dragged: string, target: string, after: boolean) => {
    const shown = model.projects.map((row) => row.id)
    const group = (id: string) => model.projects.find((row) => row.id === id)?.pinned === true
    if (dragged === target || group(dragged) !== group(target)) return
    setManual(moveProject(shown, dragged, target, after, orderControl.order.ids))
  }, [model.projects, orderControl.order.ids, setManual])

  const { mutateAsync: renameAsync } = rename
  const renameProject = useCallback(async (projectId: string, name: string) => {
    await renameAsync({ id: projectId, name })
    await Promise.all([utils.projects.list.invalidate(), utils.projects.get.invalidate({ id: projectId }), utils.projectOrchestrator.overview.invalidate()])
  }, [renameAsync, utils])

  return { ...model, newChat, chatsOf, openChat: (chatId) => void openChat(chatId), openProject: openAllowed, pinProject: pins.setPinned, order: orderControl.order, setSort: orderControl.setSort, reorder, lockDialog: gate.dialog, renameProject, archiveProject: (projectId) => archiveProjects([projectId]), restoreProject: (projectId) => restoreProjects([projectId]) }
}
