/**
 * What the old sidebar could do with a project or one of its chats, as two action lists for the context menu and the
 * «…» button of «Рабочие проекты»: new chat, open the main chat, publish to GitHub, rename, copy the path, private / normal, access,
 * archive and restore, delete (with the undo window); for a chat: open, rename, pin, copy the branch, export,
 * a new window, archive (with the worktree check) and delete. The dialogs they need are returned as `dialogs`.
 */
import { useAtomValue, useSetAtom } from "jotai"
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { Archive, ChevronRight, Copy, ExternalLink, Lock, LockOpen, Pencil, Pin, Plus, RotateCcw, Settings2, Share2, Trash2, Upload } from "../../icons/gora"
import { ConfirmArchiveDialog } from "../../components/confirm-archive-dialog"
import { confirmDialog } from "../../components/ui/confirm-dialog"
import { deleteWithUndo } from "../../components/ui/undo-toast"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { useRuntimeTarget } from "../../lib/runtime-target"
import { isDesktopAtom } from "../../lib/atoms"
import { undoStackAtom } from "../agents/atoms"
import { AgentsRenameSubChatDialog } from "../agents/components/agents-rename-subchat-dialog"
import { copyChat, exportChat } from "../agents/lib/export-chat"
import { pruneSubChatProviderOverrides } from "../agents/lib/sub-chat-provider-overrides"
import { readChatRow } from "../agents/lib/sub-chat-state"
import type { EntityAction } from "../dashboard/entity-actions"
import { summarizeProjectDeletes } from "../project-orchestrator/bulk-project-actions"
import { useProjectArchive } from "../project-orchestrator/use-project-archive"
import { DeleteProjectsDialog, type DeleteDialogProject } from "../project-orchestrator/delete-projects-dialog"
import { PurgeProjectsDialog } from "../project-orchestrator/purge-projects-dialog"
import { useDefaultOrchestratorEngine } from "../project-orchestrator/hooks"
import { PrivateProjectAccessDialog } from "../project-orchestrator/private-project-access-dialog"
import { PINNED_CHATS_KEY, useIdSet } from "../project-orchestrator/project-prefs"
import { isPrivateProject } from "../project-orchestrator/project-visibility"
import { openProjectPublish } from "../project-publish/publish-state"
import { useIsOwner } from "../structure/design/build/use-owner"
import { useProjectPins } from "./project-pins"
import { projectQuickSettingsAtom } from "./project-quick-settings-state"
import { useChangeProjectVisibility } from "./project-settings-hooks"
import { useProjectNavigation } from "./use-project-navigation"
import type { WpChat, WpProject } from "./work-projects-model"

export interface ProjectActions {
  projectActions: (wp: WpProject) => EntityAction[]
  chatActions: (chat: WpChat, wp: WpProject) => EntityAction[]
  /** The project's main chat is being opened (the actions that open it wait). */
  opening: boolean
  /** «Открыть проект»: the main chat, created on first use. */
  openProject: (projectId: string) => Promise<void>
  hiddenProjectIds: ReadonlySet<string>
  archivedProjectIds: ReadonlySet<string>
  pinnedChatIds: ReadonlySet<string>
  /** Pinned projects, in pin order: they lead the list. */
  pinnedProjectIds: readonly string[]
  missingProjectIds: ReadonlySet<string>
  missingLabel: string
  restoreProjects: (ids: readonly string[]) => void
  archiveProjects: (ids: readonly string[]) => void
  /** «Удалить навсегда…»: opens the confirmation for these projects (owner only on the server). */
  purgeProjects: (projects: DeleteDialogProject[], onStarted?: (ids: string[]) => void) => void
  dialogs: ReactNode
}

export function useProjectActions(): ProjectActions {
  const t = useT()
  const utils = trpc.useUtils()
  const { openChat, newChatIn } = useProjectNavigation()
  const engine = useDefaultOrchestratorEngine()
  const isDesktop = useAtomValue(isDesktopAtom)
  const setUndoStack = useSetAtom(undoStackAtom)
  const { target } = useRuntimeTarget()
  const missingPaths = trpc.projects.missingPaths.useQuery(undefined, { staleTime: 60_000, retry: false })
  const missingProjectIds = useMemo(() => new Set(missingPaths.data?.ids ?? []), [missingPaths.data])
  const missingLabel = target?.kind === "server" ? t("macDock.projects.missingOnServer") : t("macDock.projects.missingOnDisk")
  const { archivedProjectIds, setProjectArchived, archiveProjects, restoreProjects } = useProjectArchive()
  const [pinnedChatIds, setChatPinned] = useIdSet(PINNED_CHATS_KEY)
  const projectPins = useProjectPins()
  const isOwner = useIsOwner()
  const openQuickSettings = useSetAtom(projectQuickSettingsAtom)

  const ensure = trpc.projectOrchestrator.ensure.useMutation()
  const renameProject = trpc.projects.rename.useMutation()
  const deleteProjects = trpc.projects.deleteMany.useMutation()
  const renameChat = trpc.chats.rename.useMutation()
  const archiveChat = trpc.chats.archive.useMutation()
  const restoreChat = trpc.chats.restore.useMutation()
  const deleteChat = trpc.chats.delete.useMutation()

  const [opening, setOpening] = useState(false)
  const openingRef = useRef(false)
  const [renamingProject, setRenamingProject] = useState<{ id: string; name: string } | null>(null)
  const [renamingChat, setRenamingChat] = useState<{ id: string; name: string } | null>(null)
  const [renameLoading, setRenameLoading] = useState(false)
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialogProject[] | null>(null)
  const [purgeDialog, setPurgeDialog] = useState<{ projects: DeleteDialogProject[]; onStarted?: (ids: string[]) => void } | null>(null)
  const [accessProject, setAccessProject] = useState<{ id: string; name: string } | null>(null)
  const [hiddenProjectIds, setHiddenProjectIds] = useState<ReadonlySet<string>>(() => new Set())
  const [archiveDialog, setArchiveDialog] = useState<{ chatId: string; processes: number; worktree: boolean; uncommitted: number } | null>(null)

  const refreshAll = useCallback(() => Promise.all([
    utils.projects.list.invalidate(), utils.projectOrchestrator.overview.invalidate(), utils.chats.list.invalidate(),
    utils.chats.listArchived.invalidate(), utils.projects.missingPaths.invalidate(),
  ]), [utils])

  const openProject = useCallback(async (projectId: string) => {
    if (openingRef.current) return
    openingRef.current = true; setOpening(true)
    try {
      const result = await ensure.mutateAsync({ projectId, provider: engine.provider, model: engine.model })
      if (result.created) await utils.projectOrchestrator.overview.invalidate()
      await openChat(result.chatId)
    } catch (error) {
      toast.error(t("macDock.projects.openMainFailed"), { description: error instanceof Error ? error.message : String(error) })
    } finally { openingRef.current = false; setOpening(false) }
  }, [ensure, engine.provider, engine.model, openChat, utils, t])

  // ---- projects ----
  const saveProjectName = useCallback(async (name: string) => {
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

  const setHidden = useCallback((ids: readonly string[], hidden: boolean) => setHiddenProjectIds((previous) => {
    const next = new Set(previous)
    for (const id of ids) { if (hidden) next.add(id); else next.delete(id) }
    return next
  }), [])

  // Deletion is permanent (chats cascade, folders move to the trash): it runs only after the undo window
  const scheduleDelete = useCallback((list: DeleteDialogProject[], deleteFolders: boolean) => {
    const ids = list.map((project) => project.id)
    if (ids.length === 0) return
    setHidden(ids, true)
    void deleteWithUndo({
      label: t("macDock.projects.undoLabel", { name: list[0]!.name }),
      deferred: true,
      run: async () => {
        try {
          const { results } = await deleteProjects.mutateAsync({ ids, deleteFolders })
          const summary = summarizeProjectDeletes(results, deleteFolders)
          for (const id of summary.deletedIds) setProjectArchived(id, false)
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
        } finally {
          setHidden(ids, false)
          await Promise.all([refreshAll(), ...(deleteFolders ? [utils.fileManager.trashList.invalidate()] : [])])
        }
      },
      onUndone: () => setHidden(ids, false),
    })
  }, [deleteProjects, setProjectArchived, setHidden, refreshAll, utils, t])

  const removeMissing = useCallback(async (project: DeleteDialogProject) => {
    const ok = await confirmDialog({
      title: t("macDock.projects.removeTitle", { name: project.name }),
      description: t("macDock.projects.removeDescription"),
      confirmText: t("macDock.projects.remove"),
      destructive: true,
    })
    if (ok) scheduleDelete([project], false)
  }, [scheduleDelete, t])

  const changeVisibility = useChangeProjectVisibility()

  const projectActions = useCallback((wp: WpProject): EntityAction[] => {
    const { project } = wp
    const archived = archivedProjectIds.has(project.id)
    const isPrivate = isPrivateProject(project)
    // A private project sits in its own section: «В архив» is only for returning one that was archived before
    const hideArchive = isPrivate && !archived
    const asDeletable = { id: project.id, name: project.name, path: project.path }
    const pinned = projectPins.ids.includes(project.id)
    return [
      { id: "chat", label: t("macDock.projects.menu.newChat"), icon: <Plus className="h-4 w-4" />, onSelect: () => newChatIn(project) },
      { id: "main", label: t("macDock.projects.menu.openMain"), icon: <ExternalLink className="h-4 w-4" />, disabled: opening, onSelect: () => void openProject(project.id) },
      { id: "pin", label: t(pinned ? "shell.mainSidebar.unpin" : "shell.mainSidebar.pin"), icon: <Pin className="h-4 w-4" />, separatorBefore: true, onSelect: () => projectPins.setPinned(project.id, !pinned) },
      { id: "quick", label: t("shell.mainSidebar.projectSettings"), icon: <Settings2 className="h-4 w-4" />, onSelect: () => openQuickSettings(project.id) },
      { id: "publish", label: t("publish.entry.menu"), icon: <Upload className="h-4 w-4" />, hidden: !isOwner || missingProjectIds.has(project.id), onSelect: () => openProjectPublish(project.id) },
      { id: "rename", label: t("macDock.projects.menu.rename"), icon: <Pencil className="h-4 w-4" />, onSelect: () => setRenamingProject({ id: project.id, name: project.name }) },
      { id: "path", label: t("macDock.projects.menu.copyPath"), icon: <Copy className="h-4 w-4" />, onSelect: () => { void navigator.clipboard.writeText(project.path); toast.success(t("macDock.projects.menu.pathCopied"), { description: project.path }) } },
      { id: "visibility", separatorBefore: true, label: isPrivate ? t("macDock.projects.menu.makeNormal") : t("macDock.projects.menu.makePrivate"), icon: isPrivate ? <LockOpen className="h-4 w-4" /> : <Lock className="h-4 w-4" />, onSelect: () => void changeVisibility(project, isPrivate ? "normal" : "private") },
      { id: "access", label: t("macDock.projects.menu.access"), icon: <Share2 className="h-4 w-4" />, hidden: !isPrivate, onSelect: () => setAccessProject({ id: project.id, name: project.name }) },
      {
        id: "archive", hidden: hideArchive, separatorBefore: true, label: archived ? t("macDock.projects.menu.restore") : t("macDock.projects.menu.archive"),
        icon: archived ? <RotateCcw className="h-4 w-4" /> : <Archive className="h-4 w-4" />,
        onSelect: () => { if (archived) restoreProjects([project.id]); else archiveProjects([project.id]) },
      },
      missingProjectIds.has(project.id)
        ? { id: "delete", separatorBefore: hideArchive, label: t("macDock.projects.menu.removeFromList"), icon: <Trash2 className="h-4 w-4" />, destructive: true, onSelect: () => void removeMissing(asDeletable) }
        : { id: "delete", separatorBefore: hideArchive, label: t("macDock.projects.menu.deleteProject"), icon: <Trash2 className="h-4 w-4" />, destructive: true, onSelect: () => setDeleteDialog([asDeletable]) },
      { id: "purge", hidden: missingProjectIds.has(project.id), label: t("macDock.workProjects.selectMode.purge"), icon: <Trash2 className="h-4 w-4" />, destructive: true, onSelect: () => setPurgeDialog({ projects: [asDeletable] }) },
    ]
  }, [archivedProjectIds, missingProjectIds, opening, newChatIn, openProject, changeVisibility, archiveProjects, restoreProjects, removeMissing, projectPins, openQuickSettings, isOwner, t])

  // ---- chats ----
  const saveChatName = useCallback(async (name: string) => {
    if (!renamingChat) return
    const { id, name: oldName } = renamingChat
    setRenameLoading(true)
    try {
      utils.chats.list.setData({}, (old) => old?.map((chat) => (chat.id === id ? { ...chat, name } : chat)))
      try {
        await renameChat.mutateAsync({ id, name })
      } catch (error) {
        utils.chats.list.setData({}, (old) => old?.map((chat) => (chat.id === id ? { ...chat, name: oldName } : chat)))
        throw error
      }
      setRenamingChat(null)
    } catch {
      toast.error(t("shell.sidebar.renameFailed"))
    } finally { setRenameLoading(false) }
  }, [renamingChat, renameChat, utils, t])

  const runArchive = useCallback((chatId: string, deleteWorktree?: boolean) => {
    archiveChat.mutate({ id: chatId, deleteWorktree }, {
      onSuccess: () => {
        void utils.chats.list.invalidate()
        void utils.chats.listArchived.invalidate()
        pruneSubChatProviderOverrides((readChatRow(chatId)?.subChats ?? []).map((subChat) => subChat.id))
        const timeoutId = setTimeout(() => setUndoStack((previous) => previous.filter((item) => !(item.type === "workspace" && item.chatId === chatId))), 10_000)
        setUndoStack((previous) => [...previous, { type: "workspace", chatId, timeoutId }])
        toast(t("shell.sidebar.archived"), {
          duration: 10_000,
          action: {
            label: t("shell.sidebar.undo"),
            onClick: () => {
              clearTimeout(timeoutId)
              setUndoStack((previous) => previous.filter((item) => !(item.type === "workspace" && item.chatId === chatId)))
              restoreChat.mutate({ id: chatId }, { onSuccess: () => { void utils.chats.list.invalidate(); void utils.chats.listArchived.invalidate() } })
            },
          },
        })
      },
    })
  }, [archiveChat, restoreChat, utils, setUndoStack, t])

  // Running terminals and a worktree are named in a confirmation first; a plain chat goes straight to the archive
  const archiveOne = useCallback(async (chat: WpChat) => {
    const local = !chat.branch
    const [processes, worktree] = await Promise.all([
      local ? Promise.resolve(0) : utils.terminal.getActiveSessionCount.fetch({ workspaceId: chat.id }),
      utils.chats.getWorktreeStatus.fetch({ chatId: chat.id }),
    ])
    if (processes > 0 || worktree.hasWorktree) setArchiveDialog({ chatId: chat.id, processes, worktree: worktree.hasWorktree, uncommitted: worktree.uncommittedCount })
    else runArchive(chat.id)
  }, [utils, runArchive])

  // Permanent: it runs only after the undo window, and the chat is hidden from the list meanwhile
  const deleteOne = useCallback(async (chat: WpChat) => {
    const name = chat.name || t("shell.subChats.untitled")
    const ok = await confirmDialog({
      title: t("shell.subChats.deleteDialog.title"),
      description: t("shell.sidebar.deleteDialog.description", { name: t("shell.quotedName", { name }) }),
      confirmText: t("common.delete"),
      destructive: true,
    })
    if (!ok) return
    utils.chats.list.setData({}, (old) => old?.filter((item) => item.id !== chat.id))
    void deleteWithUndo({
      label: t("shell.subChats.deleteLabel", { name }),
      deferred: true,
      run: async () => {
        pruneSubChatProviderOverrides((readChatRow(chat.id)?.subChats ?? []).map((subChat) => subChat.id))
        await deleteChat.mutateAsync({ id: chat.id, deleteFiles: false })
        await Promise.all([utils.chats.list.invalidate(), utils.chats.listArchived.invalidate(), utils.projects.list.invalidate()])
      },
      onUndone: () => { void utils.chats.list.invalidate() },
    })
  }, [deleteChat, utils, t])

  const chatActions = useCallback((chat: WpChat): EntityAction[] => {
    const pinned = pinnedChatIds.has(chat.id)
    const name = chat.name ?? ""
    return [
      { id: "open", label: t("common.open"), onSelect: () => void openChat(chat.id) },
      { id: "rename", label: t("macDock.chatRow.renameChat"), hidden: chat.isMain, onSelect: () => setRenamingChat({ id: chat.id, name }) },
      { id: "pin", label: pinned ? t("macDock.chatRow.unpin") : t("macDock.chatRow.pin"), icon: <Pin className="h-4 w-4" />, hidden: chat.isMain, onSelect: () => setChatPinned(chat.id, !pinned) },
      { id: "branch", label: t("macDock.chatRow.copyBranch"), hidden: !chat.branch, onSelect: () => { navigator.clipboard.writeText(chat.branch!); toast.success(t("shell.sidebar.branchCopied"), { description: chat.branch! }) } },
      {
        id: "export", label: t("macDock.chatRow.export"), icon: <ChevronRight className="h-4 w-4" />, children: [
          { id: "md", label: t("macDock.chatRow.downloadMarkdown"), onSelect: () => exportChat({ chatId: chat.id, format: "markdown" }) },
          { id: "json", label: t("macDock.chatRow.downloadJson"), onSelect: () => exportChat({ chatId: chat.id, format: "json" }) },
          { id: "text", label: t("macDock.chatRow.downloadText"), onSelect: () => exportChat({ chatId: chat.id, format: "text" }) },
          { id: "copy-md", label: t("macDock.chatRow.copyMarkdown"), separatorBefore: true, onSelect: () => copyChat({ chatId: chat.id, format: "markdown" }) },
          { id: "copy-json", label: t("macDock.chatRow.copyJson"), onSelect: () => copyChat({ chatId: chat.id, format: "json" }) },
          { id: "copy-text", label: t("macDock.chatRow.copyText"), onSelect: () => copyChat({ chatId: chat.id, format: "text" }) },
        ],
      },
      {
        id: "window", label: t("macDock.chatRow.openInNewWindow"), hidden: !isDesktop,
        onSelect: () => {
          void window.desktopApi?.newWindow({ chatId: chat.id }).then((result) => {
            if (result?.blocked) toast.info(t("macDock.chatRow.alreadyOpen"), { description: t("macDock.chatRow.switching"), duration: 3000 })
          })
        },
      },
      { id: "archive", label: t("macDock.chatRow.archiveChat"), icon: <Archive className="h-4 w-4" />, hidden: chat.isMain, separatorBefore: true, onSelect: () => void archiveOne(chat) },
      { id: "delete", label: t("macDock.chatRow.deleteChat"), icon: <Trash2 className="h-4 w-4" />, hidden: chat.isMain, destructive: true, separatorBefore: true, onSelect: () => void deleteOne(chat) },
    ]
  }, [pinnedChatIds, isDesktop, openChat, setChatPinned, archiveOne, deleteOne, t])

  const dialogs = (
    <>
      <DeleteProjectsDialog
        projects={deleteDialog}
        onCancel={() => setDeleteDialog(null)}
        onConfirm={(deleteFolders) => { const list = deleteDialog; setDeleteDialog(null); if (list) scheduleDelete(list, deleteFolders) }}
      />
      <PurgeProjectsDialog projects={purgeDialog?.projects ?? null} onClose={() => setPurgeDialog(null)} onStarted={(ids) => purgeDialog?.onStarted?.(ids)} />
      {accessProject && <PrivateProjectAccessDialog projectId={accessProject.id} projectName={accessProject.name} open onOpenChange={(open) => { if (!open) setAccessProject(null) }} />}
      <AgentsRenameSubChatDialog isOpen={renamingProject !== null} onClose={() => setRenamingProject(null)} onSave={saveProjectName} currentName={renamingProject?.name ?? ""} isLoading={renameLoading} />
      <AgentsRenameSubChatDialog isOpen={renamingChat !== null} onClose={() => setRenamingChat(null)} onSave={saveChatName} currentName={renamingChat?.name ?? ""} isLoading={renameLoading} />
      <ConfirmArchiveDialog
        isOpen={archiveDialog !== null}
        onClose={() => setArchiveDialog(null)}
        onConfirm={(deleteWorktree) => { const pending = archiveDialog; setArchiveDialog(null); if (pending) runArchive(pending.chatId, deleteWorktree) }}
        activeProcessCount={archiveDialog?.processes ?? 0}
        hasWorktree={archiveDialog?.worktree ?? false}
        uncommittedCount={archiveDialog?.uncommitted ?? 0}
      />
    </>
  )

  const purgeProjects = useCallback((list: DeleteDialogProject[], onStarted?: (ids: string[]) => void) => setPurgeDialog({ projects: list, onStarted }), [])

  return { projectActions, chatActions, opening, openProject, hiddenProjectIds, archivedProjectIds, pinnedChatIds, pinnedProjectIds: projectPins.ids, missingProjectIds, missingLabel, restoreProjects, archiveProjects, purgeProjects, dialogs }
}
