import { mirrorTitle } from "../mac-mirror/mac-mirror-badge"
import { useMirrorProjects } from "../mac-mirror/use-mirror-projects"
import { Archive, ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, ExternalLink, Lock, LockOpen, Pencil, Pin, Plus, ProjectsIcon, RotateCcw, Share2, Trash2, X } from "../../icons/gora"
import { ListRowsSkeleton } from "../agents/ui/chat-messages-skeleton"
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { toast } from "sonner"
import { Button } from "../../components/ui/button"
import { IconAction } from "../../components/ui/icon-action"
import { ProjectIcon } from "../../components/ui/project-icon"
import { confirmDialog } from "../../components/ui/confirm-dialog"
import { deleteWithUndo } from "../../components/ui/undo-toast"
import { EntityActionsButton, EntityContextMenu, type EntityAction } from "../dashboard/entity-actions"
import { ARCHIVED_PROJECTS_KEY, PINNED_CHATS_KEY, pinnedFirst, readIdSet, useIdSet } from "./project-prefs"
import { cn } from "../../lib/utils"
import { trpc } from "../../lib/trpc"
import { CHAT_STATES_QUERY_OPTIONS } from "../results/chat-states-query"
import { useRuntimeTarget } from "../../lib/runtime-target"
import { TrashIcon } from "../../components/ui/icons"
import { AgentsRenameSubChatDialog } from "../agents/components/agents-rename-subchat-dialog"
import type { NewChatDraft } from "../agents/lib/drafts"
import { useDefaultOrchestratorEngine } from "./hooks"
import { ProjectChatRow, type SidebarChat } from "./project-chat-row"
import { buildProjectRows, mainChatSignals, projectTaskSignals, splitProjectRows, type ProjectRowModel } from "./project-rows"
import { isPrivateProject, type ProjectVisibility } from "./project-visibility"
import { PrivateProjectAccessDialog } from "./private-project-access-dialog"
import { TaskStatusDot } from "./task-status"
import { useRefreshTasks } from "./task-actions"
import { useT } from "../../lib/i18n"
import { everyCollapsed, isCollapsed, readCollapsed, readPrivateCollapsed, setAllCollapsed, toggleCollapsed, writeCollapsed, writePrivateCollapsed } from "./project-collapse"
import { useChatSelection, type SelectionKey } from "./use-chat-selection"
import type { SelectionModifiers } from "./chat-selection"
import { useSetAtom } from "jotai"
import { Checkbox } from "../../components/ui/checkbox"
import { undoStackAtom } from "../agents/atoms"
import { archiveProjectsInBulk, restoreProjectsInBulk, summarizeProjectDeletes, type ProjectDeleteSummary } from "./bulk-project-actions"
import { DeleteProjectsDialog, type DeleteDialogProject } from "./delete-projects-dialog"
import { PurgeProjectsDialog } from "./purge-projects-dialog"

export { buildProjectRows, orderedChatIds, splitProjectRows } from "./project-rows"

interface ProjectLike { id: string }

interface ProjectsSectionProps {
  selectedChatId: string | null
  selectedDraftId: string | null
  searchQuery?: string
  chatsByProject: Map<string, SidebarChat[]>
  drafts: NewChatDraft[]
  /** No longer drawn (project avatars are gone); kept so the caller keeps compiling. */
  projectsMap?: Map<string, ProjectLike>
  loadingChatIds: Set<string>
  unseenChanges: Set<string>
  workspacePendingPlans: Set<string>
  workspacePendingQuestions: Set<string>
  workspaceFileStats: Map<string, { additions: number; deletions: number }>
  justCreatedIds: Set<string>
  /** Chat id -> index in the flat keyboard-navigation list. */
  chatIndexById: Map<string, number>
  focusedChatIndex: number
  onOpenChat: (chatId: string) => void
  onNewChat: (projectId: string) => void
  onAddProject: () => void
  onArchiveChat: (chatId: string) => void
  /** Bulk archive of the selected chats (one undo toast). */
  onArchiveChats: (chatIds: string[]) => void
  /** Bulk delete of the selected chats after a confirmation; resolves true when it went ahead. */
  onDeleteChats: (chatIds: string[]) => Promise<boolean>
  onRenameChat: (chat: { id: string; name: string }) => void
  onCopyBranch: (branch: string) => void
  onDeleteChat: (chatId: string) => void
  onSelectDraft: (id: string) => void
  onDeleteDraft: (id: string) => void
  onRowMouseEnter: (chatId: string, chatName: string | null, element: HTMLElement, globalIndex: number) => void
  onRowMouseLeave: () => void
  onRowPrefetchIntent?: (chatId: string, active: boolean) => void
  nameRefCallback: (chatId: string, el: HTMLSpanElement | null) => void
  formatTime: (dateStr: string) => string
}

/** Projects, their main chat, and every chat started under them in one compact, keyboard-accessible hierarchy. */
export const ProjectsSection = memo(function ProjectsSection(props: ProjectsSectionProps) {
  const {
    selectedChatId, selectedDraftId, searchQuery, chatsByProject, drafts, loadingChatIds, unseenChanges,
    workspacePendingPlans, workspacePendingQuestions, workspaceFileStats, justCreatedIds, chatIndexById, focusedChatIndex,
    onOpenChat, onNewChat, onAddProject, onArchiveChat, onArchiveChats, onDeleteChats, onRenameChat, onCopyBranch, onDeleteChat, onSelectDraft, onDeleteDraft,
    onRowMouseEnter, onRowMouseLeave, onRowPrefetchIntent, nameRefCallback, formatTime,
  } = props
  const t = useT()
  const overview = trpc.projectOrchestrator.overview.useQuery(undefined, { staleTime: 5_000 })
  // Projects whose folder is gone (e.g. a Mac path left in a server profile): badge + «Убрать из списка».
  const missingPaths = trpc.projects.missingPaths.useQuery(undefined, { staleTime: 60_000, retry: false })
  const missing = useMemo(() => new Set(missingPaths.data?.ids ?? []), [missingPaths.data])
  const mirrors = useMirrorProjects()
  const { target } = useRuntimeTarget()
  const missingLabel = target?.kind === "server" ? t("macDock.projects.missingOnServer") : t("macDock.projects.missingOnDisk")
  // Where each chat's newest result stands: accepted and rejected chats fold into «Завершённые»
  const resultStates = trpc.results.chatStates.useQuery(undefined, CHAT_STATES_QUERY_OPTIONS)
  const [finishedOpen, setFinishedOpen] = useState<Set<string>>(() => new Set())
  const ensure = trpc.projectOrchestrator.ensure.useMutation()
  const refreshTasks = useRefreshTasks()
  const taskAction = { onSuccess: refreshTasks, onError: (error: { message: string }) => toast.error(t("macDock.projects.actionFailed"), { description: error.message }) }
  const resolveChat = trpc.projectOrchestrator.resolveChatAttention.useMutation(taskAction)
  const renameProject = trpc.projects.rename.useMutation()
  const deleteProjects = trpc.projects.deleteMany.useMutation()
  const setUndoStack = useSetAtom(undoStackAtom)
  // The delete dialog (one project or the selection); null while closed
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialogProject[] | null>(null)
  // «Удалить навсегда…» for the selection (server job, owner only)
  const [purgeDialog, setPurgeDialog] = useState<DeleteDialogProject[] | null>(null)
  const [archivedProjects, setProjectArchived] = useIdSet(ARCHIVED_PROJECTS_KEY)
  const [pinnedChats, setChatPinned] = useIdSet(PINNED_CHATS_KEY)
  const [archiveOpen, setArchiveOpen] = useState(false)
  // Project deletion is permanent (chats cascade): run it only after the undo window.
  const [deletingProjects, setDeletingProjects] = useState<Set<string>>(() => new Set())
  const utils = trpc.useUtils()
  const engine = useDefaultOrchestratorEngine()
  const [collapsed, setCollapsed] = useState<Set<string> | null>(readCollapsed)
  const [openingProject, setOpeningProject] = useState<string | null>(null)
  const [privateCollapsed, setPrivateCollapsed] = useState(readPrivateCollapsed)
  // «Доступ к проектам» of one private project; null while closed
  const [accessProject, setAccessProject] = useState<{ id: string; name: string } | null>(null)
  const [renamingProject, setRenamingProject] = useState<{ id: string; name: string } | null>(null)
  const [renameLoading, setRenameLoading] = useState(false)
  const openingRef = useRef(false)
  const query = searchQuery?.trim().toLowerCase() ?? ""

  // Keep unrelated projects compact on first use; reveal the project of the selected chat.
  useEffect(() => {
    if (!overview.data) return
    const selected = overview.data.find(project =>
      project.projectChatId === selectedChatId
      || project.tasks.some(task => task.taskChatId === selectedChatId)
      || chatsByProject.get(project.id)?.some(chat => chat.id === selectedChatId))
    setCollapsed(previous => {
      if (previous && (!selected || !previous.has(selected.id))) return previous
      const next = new Set(previous ?? overview.data.map(project => project.id))
      if (selected) next.delete(selected.id)
      writeCollapsed(next)
      return next
    })
  }, [overview.data, selectedChatId, chatsByProject])

  const toggle = useCallback((projectId: string) => {
    setCollapsed(previous => {
      const next = toggleCollapsed(previous, projectId, overview.data?.map(project => project.id) ?? [])
      writeCollapsed(next)
      return next
    })
  }, [overview.data])

  const openProjectChat = useCallback(async (projectId: string) => {
    if (openingRef.current) return
    openingRef.current = true; setOpeningProject(projectId)
    try {
      const result = await ensure.mutateAsync({ projectId, provider: engine.provider, model: engine.model })
      if (result.created) await utils.projectOrchestrator.overview.invalidate()
      onOpenChat(result.chatId)
    } catch (error) {
      toast.error(t("macDock.projects.openMainFailed"), { description: error instanceof Error ? error.message : String(error) })
    } finally { openingRef.current = false; setOpeningProject(null) }
  }, [ensure, engine.provider, engine.model, onOpenChat, utils, t])

  const handleRenameProject = useCallback(async (name: string) => {
    if (!renamingProject) return
    const trimmed = name.trim()
    if (!trimmed || trimmed === renamingProject.name) { setRenamingProject(null); return }
    setRenameLoading(true)
    try {
      await renameProject.mutateAsync({ id: renamingProject.id, name: trimmed })
      await Promise.all([utils.projects.list.invalidate(), utils.projectOrchestrator.overview.invalidate()])
      setRenamingProject(null)
    } catch (error) {
      toast.error(t("macDock.projects.renameFailed"), { description: error instanceof Error ? error.message : String(error) })
    } finally { setRenameLoading(false) }
  }, [renamingProject, renameProject, utils, t])

  const visibleProjects = useMemo(
    () => (overview.data ?? []).filter(project => !deletingProjects.has(project.id)),
    [overview.data, deletingProjects],
  )
  const allRows = useMemo(
    () => buildProjectRows(visibleProjects, chatsByProject, query),
    [visibleProjects, chatsByProject, query],
  )
  // Private projects live apart, in their own section below the list (never mixed into it)
  const split = useMemo(() => splitProjectRows(allRows), [allRows])
  // Searching looks through archived projects too; otherwise they sit under «Архив».
  const rows = useMemo(() => query ? split.normal : split.normal.filter(row => !archivedProjects.has(row.project.id)), [split, archivedProjects, query])
  const archivedRows = useMemo(() => query ? [] : split.normal.filter(row => archivedProjects.has(row.project.id)), [split, archivedProjects, query])
  const privateRows = split.private
  const privateOpen = Boolean(query) || !privateCollapsed
  const displayRows = useMemo(() => [...rows, ...(archiveOpen ? archivedRows : [])], [rows, archivedRows, archiveOpen])
  // Everything the keyboard and the selection walk through, in screen order
  const navRows = useMemo(() => [...displayRows, ...(privateOpen ? privateRows : [])], [displayRows, privateRows, privateOpen])
  const displayProjectIds = useMemo(() => navRows.map(row => row.project.id), [navRows])
  const isExpanded = useCallback((projectId: string) => Boolean(query) || !isCollapsed(collapsed, projectId), [query, collapsed])

  // «Свернуть все» / «Развернуть все» over the listed projects, remembered like a single toggle
  const allCollapsed = everyCollapsed(collapsed, displayProjectIds)
  const setAll = useCallback((collapse: boolean) => {
    setCollapsed(previous => {
      const next = setAllCollapsed(previous, displayProjectIds, collapse)
      writeCollapsed(next)
      return next
    })
  }, [displayProjectIds])

  // Multi-select: the user's chats of the expanded projects, in display order (never a main or task chat)
  const selectableIds = useMemo(() => navRows.flatMap(({ project, chats }) => {
    if (!isExpanded(project.id)) return []
    const taskChatIds = new Set(project.tasks.map(task => task.taskChatId))
    return pinnedFirst(chats, pinnedChats).filter(chat => !taskChatIds.has(chat.id) && chat.id !== project.projectChatId).map(chat => chat.id)
  }), [navRows, isExpanded, pinnedChats])
  const sectionRef = useRef<HTMLElement>(null)
  const {
    selectableSet, selectedIds, selectedList, selectionMode, clear: clearSelection,
    handleSelectClick, handleToggleChecked, handleSelectKey, handleListKeyDown,
  } = useChatSelection({ selectableIds, selectedChatId, selectedDraftId, containerRef: sectionRef })
  // Multi-select of the project headings themselves (archive, restore, delete): the same rules as for chats,
  // a Shift range starts at the first project toggled. Projects and chats are never selected together.
  const projectSelection = useChatSelection({
    selectableIds: displayProjectIds, selectedChatId, selectedDraftId, containerRef: sectionRef, rowAttribute: "data-project-id", rangeStartId: null,
  })
  const {
    selectedIds: checkedProjects, selectedList: selectedProjects, selectionMode: projectSelectionMode, clear: clearProjectSelection,
  } = projectSelection
  const chatSelectClick = useCallback((chatId: string, modifiers: SelectionModifiers) => {
    clearProjectSelection()
    return handleSelectClick(chatId, modifiers)
  }, [clearProjectSelection, handleSelectClick])
  const chatToggleChecked = useCallback((chatId: string) => {
    clearProjectSelection()
    handleToggleChecked(chatId)
  }, [clearProjectSelection, handleToggleChecked])
  const chatSelectKey = useCallback((chatId: string, key: SelectionKey) => {
    const used = handleSelectKey(chatId, key)
    if (used) clearProjectSelection()
    return used
  }, [clearProjectSelection, handleSelectKey])
  const projectSelectClick = useCallback((projectId: string, modifiers: SelectionModifiers) => {
    const used = projectSelection.handleSelectClick(projectId, modifiers)
    if (used) clearSelection()
    return used
  }, [projectSelection, clearSelection])
  const projectToggleChecked = useCallback((projectId: string) => {
    clearSelection()
    projectSelection.handleToggleChecked(projectId)
  }, [projectSelection, clearSelection])
  const projectSelectKey = useCallback((projectId: string, key: SelectionKey) => {
    const used = projectSelection.handleSelectKey(projectId, key)
    if (used) clearSelection()
    return used
  }, [projectSelection, clearSelection])
  const listKeyDown = useCallback((event: ReactKeyboardEvent) => {
    handleListKeyDown(event)
    projectSelection.handleListKeyDown(event)
  }, [handleListKeyDown, projectSelection])
  // Opening something ends the selection, also when it is already open (the hook clears on every other change)
  const openMainChat = useCallback((projectId: string) => {
    clearSelection()
    clearProjectSelection()
    void openProjectChat(projectId)
  }, [clearSelection, clearProjectSelection, openProjectChat])
  const newChatIn = useCallback((projectId: string) => {
    clearSelection()
    clearProjectSelection()
    onNewChat(projectId)
  }, [clearSelection, clearProjectSelection, onNewChat])

  const allSelectedPinned = selectionMode && selectedList.every(id => pinnedChats.has(id))
  const archiveSelected = useCallback(() => {
    const ids = selectedList
    clearSelection()
    onArchiveChats(ids)
  }, [selectedList, clearSelection, onArchiveChats])
  const pinSelected = useCallback(() => {
    for (const id of selectedList) setChatPinned(id, !allSelectedPinned)
  }, [selectedList, allSelectedPinned, setChatPinned])
  const deleteSelected = useCallback(() => {
    void onDeleteChats(selectedList).then(done => { if (done) clearSelection() })
  }, [selectedList, onDeleteChats, clearSelection])
  const bulkActions = useMemo<EntityAction[]>(() => {
    const count = selectedList.length
    return [
      { id: "archive", label: t("macDock.projects.selection.archiveCount", { count }), icon: <Archive className="h-4 w-4" />, onSelect: archiveSelected },
      { id: "pin", label: allSelectedPinned ? t("macDock.projects.selection.unpinCount", { count }) : t("macDock.projects.selection.pinCount", { count }), icon: <Pin className="h-4 w-4" />, onSelect: pinSelected },
      { id: "clear", label: t("macDock.projects.selection.clear"), icon: <X className="h-4 w-4" />, onSelect: clearSelection },
      { id: "delete", label: t("macDock.projects.selection.deleteCount", { count }), icon: <Trash2 className="h-4 w-4" />, destructive: true, separatorBefore: true, onSelect: deleteSelected },
    ]
  }, [selectedList.length, allSelectedPinned, archiveSelected, pinSelected, clearSelection, deleteSelected, t])
  const headerActions: EntityAction[] = [
    { id: "collapse-all", label: t("macDock.projects.collapseAll"), icon: <ChevronsDownUp className="h-4 w-4" />, disabled: Boolean(query) || allCollapsed, onSelect: () => setAll(true) },
    { id: "expand-all", label: t("macDock.projects.expandAll"), icon: <ChevronsUpDown className="h-4 w-4" />, disabled: Boolean(query) || displayProjectIds.every(id => !isCollapsed(collapsed, id)), onSelect: () => setAll(false) },
  ]

  const setHidden = useCallback((ids: readonly string[], hidden: boolean) => setDeletingProjects(previous => {
    const next = new Set(previous)
    for (const id of ids) { if (hidden) next.add(id); else next.delete(id) }
    return next
  }), [])

  const showDeleteSummary = useCallback((summary: ProjectDeleteSummary, deleteFolders: boolean) => {
    const count = summary.deletedIds.length
    const title = count === 0
      ? t("macDock.projects.deleteSummary.nothing")
      : deleteFolders && summary.trashedCount > 0 ? t("macDock.projects.deleteSummary.trashed", { count }) : t("macDock.projects.deleteSummary.deleted", { count })
    const description = [
      !deleteFolders && count > 0 && t("macDock.projects.deleteSummary.foldersKept"),
      summary.keptOnDisk.length > 0 && t("macDock.projects.deleteSummary.keptOnDisk", { names: summary.keptOnDisk.join(", ") }),
      summary.worktreesKept > 0 && t("macDock.projects.deleteSummary.worktreesKept", { count: summary.worktreesKept }),
      summary.busy.length > 0 && t("macDock.projects.deleteSummary.busy", { names: summary.busy.join(", ") }),
      summary.failed.length > 0 && t("macDock.projects.deleteSummary.failed", { names: summary.failed.join(", ") }),
    ].filter(Boolean).join(" ")
    const show = summary.busy.length > 0 || summary.failed.length > 0 || count === 0 ? toast.warning : toast.success
    show(title, { description: description || undefined, duration: 8000 })
  }, [t])

  // Deletion is permanent (chats cascade, folders move to the trash): it runs only after the undo window
  const scheduleDelete = useCallback((list: DeleteDialogProject[], deleteFolders: boolean) => {
    const ids = list.map(project => project.id)
    if (ids.length === 0) return
    setHidden(ids, true)
    void deleteWithUndo({
      label: list.length === 1 ? t("macDock.projects.undoLabel", { name: list[0]!.name }) : t("macDock.projects.deleteSummary.undoLabel", { count: list.length }),
      deferred: true,
      run: async () => {
        try {
          const { results } = await deleteProjects.mutateAsync({ ids, deleteFolders })
          const summary = summarizeProjectDeletes(results, deleteFolders)
          for (const id of summary.deletedIds) setProjectArchived(id, false)
          showDeleteSummary(summary, deleteFolders)
        } finally {
          setHidden(ids, false)
          await Promise.all([
            utils.projects.list.invalidate(), utils.projectOrchestrator.overview.invalidate(), utils.chats.list.invalidate(),
            utils.projects.missingPaths.invalidate(), ...(deleteFolders ? [utils.fileManager.trashList.invalidate()] : []),
          ])
        }
      },
      onUndone: () => setHidden(ids, false),
    })
  }, [deleteProjects, setProjectArchived, setHidden, showDeleteSummary, utils, t])

  /** A project whose folder is gone: «Убрать из списка» (nothing on disk to ask about). */
  const removeMissingProject = useCallback(async (project: { id: string; name: string; path: string }) => {
    const ok = await confirmDialog({
      title: t("macDock.projects.removeTitle", { name: project.name }),
      description: t("macDock.projects.removeDescription"),
      confirmText: t("macDock.projects.remove"),
      destructive: true,
    })
    if (ok) scheduleDelete([project], false)
  }, [scheduleDelete, t])

  const confirmDelete = useCallback((deleteFolders: boolean) => {
    const list = deleteDialog
    setDeleteDialog(null)
    if (!list) return
    clearProjectSelection()
    scheduleDelete(list, deleteFolders)
  }, [deleteDialog, clearProjectSelection, scheduleDelete])

  // Archive: a sidebar preference, so the undo is exact. One toast and one ⌘Z entry for the whole batch.
  const archiveProjects = useCallback((ids: readonly string[]) => {
    archiveProjectsInBulk(ids, {
      isArchived: id => readIdSet(ARCHIVED_PROJECTS_KEY).has(id),
      setArchived: setProjectArchived,
      pushUndo: (batch) => {
        const timeoutId = setTimeout(() => {
          setUndoStack(previous => previous.filter(item => !(item.type === "projects" && item.timeoutId === timeoutId)))
        }, 10_000)
        setUndoStack(previous => [...previous, { type: "projects", projectIds: batch, timeoutId }])
        return () => {
          clearTimeout(timeoutId)
          setUndoStack(previous => previous.filter(item => !(item.type === "projects" && item.timeoutId === timeoutId)))
        }
      },
      showUndoToast: (count, undo) => {
        toast(count === 1 ? t("macDock.projects.menu.archived") : t("macDock.projects.projectSelection.archived", { count }), {
          duration: 10_000,
          action: { label: t("macDock.projects.menu.undo"), onClick: undo },
        })
      },
    })
  }, [setProjectArchived, setUndoStack, t])
  const restoreProjects = useCallback((ids: readonly string[]) => {
    const restored = restoreProjectsInBulk(ids, { isArchived: id => readIdSet(ARCHIVED_PROJECTS_KEY).has(id), setArchived: setProjectArchived })
    if (restored.length > 0) toast.success(t("macDock.projects.projectSelection.restored", { count: restored.length }))
  }, [setProjectArchived, t])

  const projectById = useMemo(() => new Map((overview.data ?? []).map(project => [project.id, project])), [overview.data])
  const selectedHasActive = selectedProjects.some(id => !archivedProjects.has(id))
  const selectedHasArchived = selectedProjects.some(id => archivedProjects.has(id))
  const archiveSelectedProjects = useCallback(() => {
    const ids = selectedProjects
    clearProjectSelection()
    archiveProjects(ids)
  }, [selectedProjects, clearProjectSelection, archiveProjects])
  const restoreSelectedProjects = useCallback(() => {
    const ids = selectedProjects
    clearProjectSelection()
    restoreProjects(ids)
  }, [selectedProjects, clearProjectSelection, restoreProjects])
  const deleteSelectedProjects = useCallback(() => {
    const list = selectedProjects.map(id => projectById.get(id)).filter((project): project is NonNullable<typeof project> => Boolean(project))
    if (list.length > 0) setDeleteDialog(list.map(({ id, name, path }) => ({ id, name, path })))
  }, [selectedProjects, projectById])
  const purgeSelectedProjects = useCallback(() => {
    const list = selectedProjects.map(id => projectById.get(id)).filter((project): project is NonNullable<typeof project> => Boolean(project))
    if (list.length > 0) setPurgeDialog(list.map(({ id, name, path }) => ({ id, name, path })))
  }, [selectedProjects, projectById])
  const projectBulkActions = useMemo<EntityAction[]>(() => {
    const count = selectedProjects.length
    return [
      { id: "archive", label: t("macDock.projects.projectSelection.archiveCount", { count }), icon: <Archive className="h-4 w-4" />, hidden: !selectedHasActive, onSelect: archiveSelectedProjects },
      { id: "restore", label: t("macDock.projects.projectSelection.restoreCount", { count }), icon: <RotateCcw className="h-4 w-4" />, hidden: !selectedHasArchived, onSelect: restoreSelectedProjects },
      { id: "clear", label: t("macDock.projects.projectSelection.clear"), icon: <X className="h-4 w-4" />, onSelect: clearProjectSelection },
      { id: "delete", label: t("macDock.projects.projectSelection.deleteCount", { count }), icon: <Trash2 className="h-4 w-4" />, destructive: true, separatorBefore: true, onSelect: deleteSelectedProjects },
      { id: "purge", label: t("macDock.workProjects.selectMode.purge"), icon: <Trash2 className="h-4 w-4" />, destructive: true, onSelect: purgeSelectedProjects },
    ]
  }, [selectedProjects.length, selectedHasActive, selectedHasArchived, archiveSelectedProjects, restoreSelectedProjects, clearProjectSelection, deleteSelectedProjects, purgeSelectedProjects, t])

  // «Сделать приватным» / «Сделать обычным»: a short honest confirm first, then the lists the sidebar draws from are refreshed
  const changeVisibility = useCallback(async (project: { id: string; name: string }, visibility: ProjectVisibility) => {
    const toPrivate = visibility === "private"
    const ok = await confirmDialog({
      title: t(toPrivate ? "macDock.projects.private.makePrivateTitle" : "macDock.projects.private.makeNormalTitle", { name: project.name }),
      description: t(toPrivate ? "macDock.projects.private.makePrivateBody" : "macDock.projects.private.makeNormalBody"),
      confirmText: t(toPrivate ? "macDock.projects.private.makePrivateAction" : "macDock.projects.private.makeNormalAction"),
    })
    if (!ok) return
    try {
      await utils.client.projects.setVisibility.mutate({ id: project.id, visibility })
      await Promise.all([
        utils.projects.list.invalidate(), utils.projectOrchestrator.overview.invalidate(), utils.chats.list.invalidate(), utils.projects.missingPaths.invalidate(),
      ])
      toast.success(t(toPrivate ? "macDock.projects.private.madePrivate" : "macDock.projects.private.madeNormal", { name: project.name }))
    } catch (error) {
      toast.error(t("macDock.projects.private.failed"), { description: error instanceof Error ? error.message : String(error) })
    }
  }, [utils, t])

  const projectActions = (project: { id: string; name: string; path: string; projectChatId: string | null; visibility?: string | null }, expanded: boolean): EntityAction[] => {
    const archived = archivedProjects.has(project.id)
    const isPrivate = isPrivateProject(project)
    // A private project sits in its own section: «В архив» is only for returning one that was archived before
    const hideArchive = isPrivate && !archived
    return [
      { id: "chat", label: t("macDock.projects.menu.newChat"), icon: <Plus className="h-4 w-4" />, onSelect: () => newChatIn(project.id) },
      { id: "main", label: t("macDock.projects.menu.openMain"), icon: <ExternalLink className="h-4 w-4" />, disabled: openingProject !== null, onSelect: () => openMainChat(project.id) },
      { id: "rename", label: t("macDock.projects.menu.rename"), icon: <Pencil className="h-4 w-4" />, separatorBefore: true, onSelect: () => setRenamingProject({ id: project.id, name: project.name }) },
      { id: "path", label: t("macDock.projects.menu.copyPath"), icon: <Copy className="h-4 w-4" />, onSelect: () => { void navigator.clipboard.writeText(project.path); toast.success(t("macDock.projects.menu.pathCopied"), { description: project.path }) } },
      { id: "toggle", label: expanded ? t("macDock.projects.menu.collapse") : t("macDock.projects.menu.expand"), icon: <ChevronRight className={cn("h-4 w-4", expanded && "rotate-90")} />, disabled: Boolean(query), onSelect: () => toggle(project.id) },
      ...headerActions,
      { id: "visibility", separatorBefore: true, label: isPrivate ? t("macDock.projects.menu.makeNormal") : t("macDock.projects.menu.makePrivate"), icon: isPrivate ? <LockOpen className="h-4 w-4" /> : <Lock className="h-4 w-4" />, onSelect: () => void changeVisibility(project, isPrivate ? "normal" : "private") },
      { id: "access", label: t("macDock.projects.menu.access"), icon: <Share2 className="h-4 w-4" />, hidden: !isPrivate, onSelect: () => setAccessProject({ id: project.id, name: project.name }) },
      {
        id: "archive", hidden: hideArchive, separatorBefore: true, label: archived ? t("macDock.projects.menu.restore") : t("macDock.projects.menu.archive"),
        icon: archived ? <RotateCcw className="h-4 w-4" /> : <Archive className="h-4 w-4" />,
        onSelect: () => { if (archived) restoreProjects([project.id]); else archiveProjects([project.id]) },
      },
      missing.has(project.id)
        ? { id: "delete", separatorBefore: hideArchive, label: t("macDock.projects.menu.removeFromList"), icon: <Trash2 className="h-4 w-4" />, destructive: true, onSelect: () => void removeMissingProject(project) }
        : { id: "delete", separatorBefore: hideArchive, label: t("macDock.projects.menu.deleteProject"), icon: <Trash2 className="h-4 w-4" />, destructive: true, onSelect: () => setDeleteDialog([{ id: project.id, name: project.name, path: project.path }]) },
    ]
  }

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const project of overview.data ?? []) {
      const key = project.name.trim().toLocaleLowerCase()
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name))
  }, [overview.data])

  if (overview.isLoading) return <ListRowsSkeleton rows={5} />
  if (overview.error) return <div className="px-2 py-2 text-meta text-muted-foreground" role="alert">{t("macDock.projects.loadFailed")} <Button variant="link" size="sm" onClick={() => void overview.refetch()}>{t("common.retry")}</Button></div>

  if ((overview.data ?? []).length === 0) {
    return <section className="mb-4 flex flex-col items-center gap-2 px-4 py-8 text-center" aria-label={t("macDock.projects.sectionLabel")}>
      <ProjectsIcon className="h-6 w-6 text-muted-foreground" />
      <h3 className="text-body font-medium">{t("macDock.projects.emptyTitle")}</h3>
      <p className="text-meta text-muted-foreground">{t("macDock.projects.emptyDescription")}</p>
      <Button size="sm" variant="outline" className="mt-1" onClick={onAddProject}>{t("macDock.projects.newProject")}</Button>
    </section>
  }

  const renderProjectRow = ({ project, chats, showMainChat }: ProjectRowModel, rowIndex: number) => {
        const expanded = isExpanded(project.id)
        const projectDrafts = query ? [] : drafts.filter(draft => draft.project?.id === project.id)
        const signals = projectTaskSignals(project.tasks)
        const activeCount = signals.activeCount
        const chatSignals = mainChatSignals(project, (chatsByProject.get(project.id) ?? []).map(chat => chat.id),
          { loading: loadingChatIds, waiting: id => workspacePendingQuestions.has(id) || workspacePendingPlans.has(id) })
        const { needsYou, running } = chatSignals
        const mainReasons = [...signals.reasons, ...(chatSignals.waitingCount ? [t("macDock.projects.waitingChats", { count: chatSignals.waitingCount })] : [])]
        // Task chats are not listed (they live in «Фоновые задачи»): while one is open, its project's main chat stands for it.
        const isSelected = Boolean(project.projectChatId) && (project.projectChatId === selectedChatId || project.tasks.some(task => task.taskChatId === selectedChatId))
        // The current project is the one whose chat or draft is open; its name is the brightest of the group headings
        const isCurrent = isSelected
          || (selectedChatId !== null && (chatsByProject.get(project.id) ?? []).some(chat => chat.id === selectedChatId))
          || (!selectedChatId && selectedDraftId !== null && projectDrafts.some(draft => draft.id === selectedDraftId))
        const mainIndex = project.projectChatId ? chatIndexById.get(project.projectChatId) ?? -1 : -1
        const actions = projectActions(project, expanded)
        const mainActions: EntityAction[] = [
          { id: "open", label: t("common.open"), disabled: openingProject !== null, onSelect: () => openMainChat(project.id) },
          { id: "resolve", label: t("macDock.projects.menu.markResolved"), disabled: !needsYou || !project.projectChatId, onSelect: () => { if (project.projectChatId) resolveChat.mutate({ chatId: project.projectChatId }) } },
        ]
        const archiveHeader = archivedRows.length > 0 && rowIndex === rows.length
        const projectChecked = checkedProjects.has(project.id)
        return <div key={project.id}>
          {archiveHeader && <ArchiveToggle open={archiveOpen} count={archivedRows.length} toggle={() => setArchiveOpen(value => !value)} />}
          <EntityContextMenu actions={projectChecked ? projectBulkActions : actions}>
              <div className={cn("group flex min-h-8 items-center rounded-md pr-2 transition-colors hover:bg-foreground/5", projectChecked && "bg-foreground/[.06]")}>
                <button type="button" aria-label={t(expanded ? "macDock.projects.collapseProject" : "macDock.projects.expandProject", { name: project.name })} aria-expanded={expanded} aria-controls={`project-tasks-${project.id}`}
                  disabled={Boolean(query)} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                  // ⌥-click, as in Finder: the same for every project
                  onClick={(e) => { if (e.altKey) setAll(expanded); else toggle(project.id) }}>
                  <ChevronRight className={cn("h-4 w-4 transition-transform", expanded && "rotate-90")} />
                </button>
                {/* ⌘/Ctrl-click selects the project, Shift-click a range; Space and Shift+↑/↓ from the keyboard; Enter or a plain click expands */}
                <button type="button" aria-expanded={expanded} data-project-id={project.id}
                  className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 pl-2 text-left text-caption font-medium", isCurrent || projectChecked ? "text-foreground" : "text-ink-secondary")}
                  onMouseDown={(e) => { if (e.shiftKey) e.preventDefault() }}
                  onClick={(e) => {
                    if (projectSelectClick(project.id, { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey })) return
                    if (!query) toggle(project.id)
                  }}
                  onKeyDown={(e) => {
                    if (e.target === e.currentTarget && projectSelectKey(project.id, { key: e.key, shift: e.shiftKey, toggle: e.metaKey || e.ctrlKey, alt: e.altKey })) e.preventDefault()
                  }}
                  // Space selects; it must not also expand the project on release
                  onKeyUp={(e) => { if (e.key === " ") e.preventDefault() }}
                  title={mirrors.has(project.id) ? `${project.path}\n${mirrorTitle(mirrors.get(project.id)!, t)}` : project.path}>
                  <ProjectIcon project={project} className="h-4 w-4" />
                  <span className="min-w-0 flex-1"><span className="block truncate">{project.name}</span>{duplicateNames.has(project.name.trim().toLocaleLowerCase()) && <span className="block truncate text-meta font-normal text-muted-foreground">{project.path.replace(/\\/g, "/").replace(/\/$/, "").split("/").slice(-2).join("/")}</span>}{missing.has(project.id) && <span className="block truncate text-meta font-normal text-muted-foreground">{missingLabel}</span>}{mirrors.has(project.id) && <span className="block truncate text-meta font-normal text-muted-foreground" data-testid="mac-mirror-row-badge">{t("chat.macMirror.badge")}</span>}</span>
                  {/* Active tasks show as a count only while the project is collapsed; open, the dot on the chat says it */}
                  {!expanded && activeCount > 0 && <span className="w-10 text-right text-meta font-normal tabular-nums text-muted-foreground group-hover:hidden" aria-label={t("macDock.projects.activeTasks", { count: activeCount })}>{activeCount}</span>}
                  {/* Folded, the rows of the project are hidden: its heading carries the dot of any chat in it */}
                  {!expanded && activeCount === 0 && (chatSignals.anyNeedsYou || chatSignals.anyRunning) && <span className="flex w-10 items-center justify-end group-hover:hidden">{chatSignals.anyNeedsYou ? <TaskStatusDot status="needs_input" /> : <TaskStatusDot snake="running" status="running" />}</span>}
                </button>
                {/* The checkbox: on hover, always while projects are selected */}
                <span className={cn("h-6 w-6 shrink-0 items-center justify-center", projectSelectionMode || projectChecked ? "inline-flex" : "hidden group-hover:inline-flex group-focus-within:inline-flex")}
                  onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
                  <Checkbox checked={projectChecked} onCheckedChange={() => projectToggleChecked(project.id)}
                    aria-label={t("macDock.projects.projectSelection.select", { name: project.name })}
                    // The heading takes the keyboard (Space toggles it): one tab stop per project
                    tabIndex={-1} className="size-3.5 cursor-pointer" />
                </span>
                <Button variant="ghost" size="icon" className="hidden h-6 w-6 shrink-0 text-muted-foreground group-hover:inline-flex" aria-label={t("macDock.projects.newChatIn", { name: project.name })} title={t("macDock.projects.menu.newChat")} onClick={() => newChatIn(project.id)}><Plus className="h-4 w-4" /></Button>
                <EntityActionsButton actions={actions} label={t("macDock.projects.projectActions", { name: project.name })} className="hidden group-hover:inline-flex data-[state=open]:inline-flex" />
              </div>
          </EntityContextMenu>
          {expanded && <div id={`project-tasks-${project.id}`} className="ml-[13px] border-l border-hairline py-1 pl-[14px]">
            {showMainChat && <EntityContextMenu actions={mainActions}><button type="button" data-chat-item data-chat-index={mainIndex} aria-current={isSelected ? "page" : undefined} disabled={openingProject !== null}
              title={mainReasons.length ? mainReasons.join("\n") : undefined}
              onClick={() => openMainChat(project.id)}
              className={cn("flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-caption transition-[background-color,color,transform] duration-150 active:scale-[0.99] disabled:opacity-60",
                isSelected
                  ? "bg-foreground/[.08] text-foreground shadow-[inset_0_0_0_1px_hsl(var(--foreground)/.08)]"
                  : mainIndex >= 0 && mainIndex === focusedChatIndex ? "bg-foreground/5 text-foreground" : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground")}>
              <span className="min-w-0 flex-1 truncate">{t("macDock.projects.mainChat")}</span>
              <span className="ml-auto flex w-10 shrink-0 items-center justify-end">{needsYou ? <TaskStatusDot status="needs_input" /> : running ? <TaskStatusDot snake="running" status="running" /> : null}</span>
            </button></EntityContextMenu>}
            {(() => {
              const isFinished = (chat: SidebarChat) => {
                const state = resultStates.data?.[chat.id]
                return (state === "accepted" || state === "rejected") && !loadingChatIds.has(chat.id) && !pinnedChats.has(chat.id)
              }
              const finished = chats.filter(isFinished)
              const active = chats.filter(chat => !isFinished(chat))
              const finishedShown = finishedOpen.has(project.id) || finished.some(chat => chat.id === selectedChatId)
              const renderChat = (chat: SidebarChat) => {
                const index = chatIndexById.get(chat.id) ?? -1
                return <ProjectChatRow key={chat.id} chat={chat} globalIndex={index} isSelected={chat.id === selectedChatId} isFocused={index >= 0 && index === focusedChatIndex}
                  isLoading={loadingChatIds.has(chat.id)} hasUnseenChanges={unseenChanges.has(chat.id)} hasPendingPlan={workspacePendingPlans.has(chat.id)} hasPendingQuestion={workspacePendingQuestions.has(chat.id)}
                  resultState={resultStates.data?.[chat.id]}
                  stats={workspaceFileStats.get(chat.id)} isJustCreated={justCreatedIds.has(chat.id)}
                  onOpen={onOpenChat} onArchive={onArchiveChat} onRename={onRenameChat} onCopyBranch={onCopyBranch} onDelete={onDeleteChat}
                  isPinned={pinnedChats.has(chat.id)} onTogglePin={setChatPinned}
                  selectable={selectableSet.has(chat.id)} isChecked={selectedIds.has(chat.id)} selectionMode={selectionMode}
                  onSelectClick={chatSelectClick} onSelectKey={chatSelectKey} onToggleChecked={chatToggleChecked} bulkActions={selectionMode ? bulkActions : undefined}
                  onMouseEnter={onRowMouseEnter} onMouseLeave={onRowMouseLeave} onPrefetchIntent={onRowPrefetchIntent} nameRefCallback={nameRefCallback} formatTime={formatTime} />
              }
              return <>
                {pinnedFirst(active, pinnedChats).map(renderChat)}
                {finished.length > 0 && <button type="button" aria-expanded={finishedShown} data-testid="finished-group"
                  onClick={() => setFinishedOpen(previous => { const next = new Set(previous); if (next.has(project.id)) next.delete(project.id); else next.add(project.id); return next })}
                  className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-meta text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground">
                  <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 transition-transform", finishedShown && "rotate-90")} />
                  <span className="min-w-0 flex-1 truncate">{t("macDock.projects.finishedGroup")}</span>
                  <span className="shrink-0 tabular-nums">{finished.length}</span>
                </button>}
                {finishedShown && pinnedFirst(finished, pinnedChats).map(renderChat)}
              </>
            })()}
            {projectDrafts.map(draft => <div key={draft.id} role="button" tabIndex={0} onClick={() => { clearSelection(); clearProjectSelection(); onSelectDraft(draft.id) }}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); clearSelection(); clearProjectSelection(); onSelectDraft(draft.id) } }}
              className={cn("group flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-caption transition-[background-color,color,transform] duration-150 active:scale-[0.99] hover:bg-foreground/5",
                selectedDraftId === draft.id && !selectedChatId ? "bg-foreground/[.08] text-foreground shadow-[inset_0_0_0_1px_hsl(var(--foreground)/.08)]" : "text-muted-foreground")}>
              <span className="min-w-0 flex-1 truncate">{draft.text.trim() ? t("macDock.projects.draftWithText", { text: draft.text.trim().slice(0, 120) }) : t("macDock.projects.draft")}</span>
              <button type="button" tabIndex={-1} aria-label={t("macDock.projects.deleteDraft")} onClick={(e) => { e.stopPropagation(); onDeleteDraft(draft.id) }}
                className="hidden shrink-0 text-muted-foreground hover:text-foreground group-hover:block"><TrashIcon className="h-4 w-4" /></button>
            </div>)}
          </div>}
        </div>
  }

  // Esc with the focus in the list ends the selection (Rule 12: the chat and the docks keep their own Esc)
  return <section ref={sectionRef} className="mb-4 -mx-1" aria-label={t("macDock.projects.sectionLabel")} onKeyDown={listKeyDown}>
    <DeleteProjectsDialog projects={deleteDialog} onCancel={() => setDeleteDialog(null)} onConfirm={confirmDelete} />
    <PurgeProjectsDialog projects={purgeDialog} onClose={() => setPurgeDialog(null)} onStarted={clearProjectSelection} />
    {accessProject && <PrivateProjectAccessDialog projectId={accessProject.id} projectName={accessProject.name} open onOpenChange={open => { if (!open) setAccessProject(null) }} />}
    <AgentsRenameSubChatDialog
      isOpen={renamingProject !== null}
      onClose={() => setRenamingProject(null)}
      onSave={handleRenameProject}
      currentName={renamingProject?.name ?? ""}
      isLoading={renameLoading}
    />
    <EntityContextMenu actions={selectionMode ? bulkActions : projectSelectionMode ? projectBulkActions : headerActions}>
      <div className="flex h-7 items-center gap-0.5 pl-2 pr-1" role="toolbar" aria-label={t("macDock.projects.sectionLabel")}>
        {projectSelectionMode ? <>
          <span className="min-w-0 flex-1 truncate text-meta text-foreground" aria-live="polite">{t("macDock.projects.projectSelection.count", { count: selectedProjects.length })}</span>
          {selectedHasActive && <IconAction size="sm" label={t("macDock.projects.projectSelection.archive")} onClick={archiveSelectedProjects}><Archive /></IconAction>}
          {selectedHasArchived && <IconAction size="sm" label={t("macDock.projects.projectSelection.restore")} onClick={restoreSelectedProjects}><RotateCcw /></IconAction>}
          <IconAction size="sm" danger label={t("macDock.projects.projectSelection.delete")} onClick={deleteSelectedProjects}><Trash2 /></IconAction>
          <IconAction size="sm" label={t("macDock.projects.projectSelection.clear")} shortcut="Esc" onClick={clearProjectSelection}><X /></IconAction>
        </> : selectionMode ? <>
          <span className="min-w-0 flex-1 truncate text-meta text-foreground" aria-live="polite">{t("macDock.projects.selection.count", { count: selectedList.length })}</span>
          <IconAction size="sm" label={t("macDock.projects.selection.archive")} onClick={archiveSelected}><Archive /></IconAction>
          <IconAction size="sm" label={allSelectedPinned ? t("macDock.projects.selection.unpin") : t("macDock.projects.selection.pin")} pressed={allSelectedPinned} onClick={pinSelected}><Pin /></IconAction>
          <IconAction size="sm" danger label={t("macDock.projects.selection.delete")} onClick={deleteSelected}><Trash2 /></IconAction>
          <IconAction size="sm" label={t("macDock.projects.selection.clear")} shortcut="Esc" onClick={clearSelection}><X /></IconAction>
        </> : <>
          {/* The panel title above already says «Проекты»: no second label, only the fold-all button */}
          <span className="min-w-0 flex-1" aria-hidden />
          <IconAction size="sm" label={allCollapsed ? t("macDock.projects.expandAll") : t("macDock.projects.collapseAll")} disabled={Boolean(query) || displayProjectIds.length === 0}
            onClick={() => setAll(!allCollapsed)}>
            {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
          </IconAction>
        </>}
      </div>
    </EntityContextMenu>
    {rows.length === 0 && (archivedRows.length > 0 || privateRows.length === 0) && <p className="px-2 py-1 text-meta text-muted-foreground">{archivedRows.length > 0 ? t("macDock.projects.allArchived") : t("macDock.projects.noMatches")}</p>}
    <div className="space-y-1">
      {displayRows.map(renderProjectRow)}
      {archivedRows.length > 0 && !archiveOpen && <ArchiveToggle open={false} count={archivedRows.length} toggle={() => setArchiveOpen(true)} />}
    </div>
    {privateRows.length > 0 && <div className="mt-2 border-t border-hairline pt-1" data-testid="private-projects">
      <PrivateToggle open={privateOpen} count={privateRows.length} disabled={Boolean(query)}
        toggle={() => setPrivateCollapsed(value => { writePrivateCollapsed(!value); return !value })} />
      {privateOpen && <div id="private-projects-list" className="space-y-1">{privateRows.map(row => renderProjectRow(row, -1))}</div>}
    </div>}
  </section>
})

function ArchiveToggle({ open, count, toggle }: { open: boolean; count: number; toggle: () => void }) {
  const t = useT()
  return <button type="button" aria-expanded={open} onClick={toggle}
    className="mt-2 flex h-8 w-full items-center gap-2 rounded-md pl-0 pr-2 text-left text-meta text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-foreground/5 hover:text-foreground active:scale-[0.99]">
    <span className="flex h-7 w-7 shrink-0 items-center justify-center"><ChevronRight className={cn("h-4 w-4 transition-transform", open && "rotate-90")} /></span><Archive className="h-4 w-4 shrink-0" /><span>{t("macDock.projects.archiveToggle")}</span><span className="ml-auto tabular-nums">{count}</span>
  </button>
}

/** «Приватные»: its own fold below the projects, the lock on the heading says what the section is. */
function PrivateToggle({ open, count, disabled, toggle }: { open: boolean; count: number; disabled: boolean; toggle: () => void }) {
  const t = useT()
  return <button type="button" aria-expanded={open} aria-controls="private-projects-list" disabled={disabled} onClick={toggle}
    className="flex h-8 w-full items-center gap-2 rounded-md pl-0 pr-2 text-left text-meta text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-foreground/5 hover:text-foreground active:scale-[0.99]">
    <span className="flex h-7 w-7 shrink-0 items-center justify-center"><ChevronRight className={cn("h-4 w-4 transition-transform", open && "rotate-90")} /></span>
    <Lock className="h-3.5 w-3.5 shrink-0" /><span>{t("macDock.projects.private.sectionLabel")}</span><span className="ml-auto tabular-nums">{count}</span>
  </button>
}
