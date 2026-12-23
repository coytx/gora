import { useCallback, useMemo, useEffect, useRef, useState } from "react"
import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { toast } from "sonner"
import { trpc } from "../../lib/trpc"
import { readWindowProfileItem, writeWindowProfileItem } from "../../lib/window-storage"
import { useT } from "../../lib/i18n"
import { readOpenSubChatIds } from "../agents/stores/sub-chat-store"
import {
  selectedAgentChatIdAtom,
  selectedDraftIdAtom,
  showNewChatFormAtom,
  loadingSubChatsAtom,
  pendingUserQuestionsAtom,
  pendingPlanApprovalsAtom,
  agentsUnseenChangesAtom,
  agentsSidebarOpenAtom,
  desktopViewAtom,
  rootViewAtom,
} from "../agents/atoms"
import {
  selectedAgentChatIdsAtom,
  isAgentMultiSelectModeAtom,
  toggleAgentChatSelectionAtom,
} from "../../lib/atoms"
import { KanbanBoard } from "./components/kanban-board"
import { KanbanQuestions } from "./components/kanban-questions"
import { KanbanToolbar, type BoardProjectOption } from "./components/kanban-toolbar"
import { AutoArchiveLine } from "./components/auto-archive-line"
import { autoArchiveNote } from "./lib/auto-archive-note"
import { readPinnedChats, togglePinnedChat } from "./lib/pins"
import { boardGroupingAtom } from "./lib/view-prefs"
import { isMissingProcedureError } from "../agents/lib/chat-meta"
import type { KanbanCardData } from "./components/kanban-card"
import { deriveWorkspaceStatus } from "./lib/derive-status"
import { useStableCards } from "./lib/stable-cards"
import { mergeNeedsInput, mergeWorking, taskOutcomes } from "./lib/merge-activity"
import { openBoardCard } from "./lib/open-card"
import { useOpenChat } from "../sidebar/use-open-chat"
import { useBackgroundTasks } from "../background-tasks/use-background-tasks"
import { subagentList } from "../background-tasks/subagent-list"
import { SUBAGENT_SUMMARY, subagentBoardCards } from "./lib/subagent-cards"
import { dockScopeAtom } from "../dock/dock-atoms"
import { HUB_DOCK_KEY, hubDockContext } from "../dock/dock-model"
import { useDock } from "../dock/use-dock"
import { dashboardSectionAtom } from "../agents/atoms"
import { useNewChatDrafts } from "../agents/lib/drafts"
import { exportChat, copyChat } from "../agents/lib/export-chat"
import { AgentsRenameSubChatDialog } from "../agents/components/agents-rename-subchat-dialog"
import { ConfirmArchiveDialog } from "../../components/confirm-archive-dialog"
import { AgentsHeaderControls } from "../agents/ui/agents-header-controls"

// Event for open sub-chats changes
const OPEN_SUB_CHATS_CHANGE_EVENT = "open-sub-chats-change"

export function KanbanView() {
  const setSelectedChatId = useSetAtom(selectedAgentChatIdAtom)
  const setSelectedDraftId = useSetAtom(selectedDraftIdAtom)
  const setShowNewChatForm = useSetAtom(showNewChatFormAtom)
  const setDesktopView = useSetAtom(desktopViewAtom)
  const setRootView = useSetAtom(rootViewAtom)
  const setDashboardSection = useSetAtom(dashboardSectionAtom)
  const dockScope = useAtomValue(dockScopeAtom)
  const openChat = useOpenChat()

  // Sidebar state for header controls
  const [sidebarOpen, setSidebarOpen] = useAtom(agentsSidebarOpenAtom)

  // Multi-select state
  const [selectedChatIds] = useAtom(selectedAgentChatIdsAtom)
  const isMultiSelectMode = useAtomValue(isAgentMultiSelectModeAtom)
  const toggleChatSelection = useSetAtom(toggleAgentChatSelectionAtom)

  // Status atoms
  const loadingSubChats = useAtomValue(loadingSubChatsAtom)
  const pendingQuestions = useAtomValue(pendingUserQuestionsAtom)
  const pendingPlanApprovals = useAtomValue(pendingPlanApprovalsAtom)
  const unseenChanges = useAtomValue(agentsUnseenChangesAtom)

  const t = useT()
  const [grouping, setGrouping] = useAtom(boardGroupingAtom)
  const [projectFilter, setProjectFilter] = useState<string | null>(null)

  // Rename dialog state
  const [renameDialogOpen, setRenameDialogOpen] = useState(false)
  const [renamingChat, setRenamingChat] = useState<{ id: string; name: string | null } | null>(null)

  // Archive confirmation dialog state
  const [confirmArchiveDialogOpen, setConfirmArchiveDialogOpen] = useState(false)
  const [archivingChatId, setArchivingChatId] = useState<string | null>(null)
  const [activeProcessCount, setActiveProcessCount] = useState(0)
  const [hasWorktree, setHasWorktree] = useState(false)
  const [uncommittedCount, setUncommittedCount] = useState(0)

  // tRPC utils
  const utils = trpc.useUtils()

  // Fetch all chats (workspaces)
  const { data: chats } = trpc.chats.list.useQuery({})

  // Fetch projects for metadata
  const { data: projects } = trpc.projects.list.useQuery()

  const chatsRef = useRef(chats)
  chatsRef.current = chats
  const projectIds = useMemo(() => (projects ?? []).map((project) => project.id), [projects])

  // Pinned chats: every project's list (the board shows all projects), re-read after a toggle
  const [pinVersion, setPinVersion] = useState(0)
  const pinnedChatIds = useMemo(() => {
    void pinVersion
    return readPinnedChats(projectIds, readWindowProfileItem)
  }, [projectIds, pinVersion])

  // Toggle pin handler: the chat's own project keeps its list
  const handleTogglePin = useCallback(
    (chatId: string) => {
      const projectId = chatsRef.current?.find((chat) => chat.id === chatId)?.projectId
      if (!projectId) return
      togglePinnedChat(projectId, chatId, readWindowProfileItem, writeWindowProfileItem)
      setPinVersion((version) => version + 1)
    },
    [],
  )

  // Drafts from localStorage
  const drafts = useNewChatDrafts()

  // Create projects map
  type Project = NonNullable<typeof projects>[number]
  const projectsMap = useMemo(() => {
    if (!projects) return new Map<string, Project>()
    return new Map(projects.map((p) => [p.id, p]))
  }, [projects])

  // Track open sub-chat changes for reactivity
  const [openSubChatsVersion, setOpenSubChatsVersion] = useState(0)
  useEffect(() => {
    const handleChange = () => setOpenSubChatsVersion((v) => v + 1)
    window.addEventListener(OPEN_SUB_CHATS_CHANGE_EVENT, handleChange)
    return () => window.removeEventListener(OPEN_SUB_CHATS_CHANGE_EVENT, handleChange)
  }, [])

  // Store previous value to avoid unnecessary React Query refetches
  const prevOpenSubChatIdsRef = useRef<string[]>([])

  // Collect all open sub-chat IDs from localStorage for all workspaces
  const allOpenSubChatIds = useMemo(() => {
    void openSubChatsVersion
    if (!chats) return prevOpenSubChatIdsRef.current

    const allIds: string[] = []
    for (const chat of chats) {
      try {
        // Same window+profile-scoped key and migration as sub-chat-store.ts
        allIds.push(...readOpenSubChatIds(chat.id))
      } catch {
        // Skip invalid JSON
      }
    }

    const prev = prevOpenSubChatIdsRef.current
    const sorted = [...allIds].sort()
    const prevSorted = [...prev].sort()
    if (sorted.length === prevSorted.length && sorted.every((id, i) => id === prevSorted[i])) {
      return prev
    }

    prevOpenSubChatIdsRef.current = allIds
    return allIds
  }, [chats, openSubChatsVersion])

  // Pending plan approvals from DB
  const { data: pendingPlanApprovalsData } = trpc.chats.getPendingPlanApprovals.useQuery(
    { openSubChatIds: allOpenSubChatIds },
    { enabled: allOpenSubChatIds.length > 0, placeholderData: (prev) => prev }
  )

  // File stats from DB
  const { data: fileStatsData } = trpc.chats.getFileStats.useQuery(
    { openSubChatIds: allOpenSubChatIds },
    { enabled: allOpenSubChatIds.length > 0, placeholderData: (prev) => prev }
  )

  // Build set of chatIds with pending plan approvals from DB
  const workspacesWithPendingApprovalsFromDb = useMemo(() => {
    const set = new Set<string>()
    if (pendingPlanApprovalsData) {
      for (const item of pendingPlanApprovalsData) {
        set.add(item.chatId)
      }
    }
    return set
  }, [pendingPlanApprovalsData])

  // Build set of chatIds with pending plan approvals from runtime atom
  const workspacesWithPendingApprovals = useMemo(() => {
    const set = new Set<string>(workspacesWithPendingApprovalsFromDb)
    // Add from runtime atom (parentChatId is the workspace id)
    pendingPlanApprovals.forEach((parentChatId) => {
      set.add(parentChatId)
    })
    return set
  }, [workspacesWithPendingApprovalsFromDb, pendingPlanApprovals])

  // Build file stats map (chatId -> stats)
  const workspaceFileStats = useMemo(() => {
    const statsMap = new Map<string, { fileCount: number; additions: number; deletions: number }>()
    if (fileStatsData) {
      for (const stat of fileStatsData) {
        statsMap.set(stat.chatId, {
          fileCount: stat.fileCount,
          additions: stat.additions,
          deletions: stat.deletions,
        })
      }
    }
    return statsMap
  }, [fileStatsData])

  // Build set of chatIds with pending questions
  // The server knows runs this window has no Chat for (orchestrator tasks, subagents, automations, other devices)
  const activityQuery = trpc.kanban.activity.useQuery(undefined, {
    // Only while the window is visible; one refetch on focus. Only an older server without the procedure stops being polled; other errors keep the timer so a restart recovers.
    refetchInterval: (query) => (query.state.status === "error" && isMissingProcedureError(query.state.error) ? false : 10_000),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    placeholderData: (prev) => prev,
    retry: (count, error) => !isMissingProcedureError(error) && count < 2,
  })
  const activity = activityQuery.data

  const workspacesWithPendingQuestions = useMemo(
    () => mergeNeedsInput([...pendingQuestions.values()].map((q) => q.parentChatId), activity),
    [pendingQuestions, activity],
  )

  // Build set of chatIds (workspace IDs) that are loading
  // loadingSubChats is Map<subChatId, parentChatId>, we need the VALUES (parentChatId)
  const workspacesLoading = useMemo(
    () => mergeWorking(loadingSubChats.values(), activity),
    [loadingSubChats, activity],
  )

  // Tasks that failed, were cancelled or stalled (only the server knows)
  const outcomes = useMemo(() => taskOutcomes(activity), [activity])

  // Build kanban cards from workspaces (chats) + drafts
  const rawCards = useMemo(() => {
    const result: KanbanCardData[] = []

    // Add drafts first (they go to "draft" column)
    for (const draft of drafts) {
      result.push({
        id: draft.id,
        name: draft.text.slice(0, 50) + (draft.text.length > 50 ? "..." : ""),
        chatId: draft.id, // Use draft id as chatId for navigation
        chatName: null,
        projectName: draft.project?.gitRepo || draft.project?.name || null,
        project: (draft.project && projectsMap.get(draft.project.id)) || draft.project || null,
        branch: null,
        mode: "agent",
        status: "draft",
        hasUnseenChanges: false,
        hasPendingPlan: false,
        hasPendingQuestion: false,
        createdAt: new Date(draft.updatedAt),
        updatedAt: new Date(draft.updatedAt),
        isDraft: true,
        isPinned: false,
        isSelected: false,
      })
    }

    // Add workspaces
    if (chats) {
      for (const chat of chats) {
        const project = projectsMap.get(chat.projectId)

        const outcome = outcomes.get(chat.id)
        const status = deriveWorkspaceStatus(chat.id, {
          workspacesUnfinished: outcome && outcome !== "stalled" ? outcomes : undefined,
          workspacesLoading,
          workspacesWithPendingQuestions,
          workspacesWithPendingApprovals,
        })

        result.push({
          id: chat.id,
          name: chat.name,
          chatId: chat.id,
          chatName: chat.name,
          projectName: project?.gitRepo || project?.name || null,
          project: project ?? null,
          branch: chat.branch,
          mode: "agent",
          status,
          // «Зависла» stays on a running card; how a task ended shows only once nothing runs in its chat
          outcome: outcome === "stalled" || status === "unfinished" ? outcome : undefined,
          hasUnseenChanges: unseenChanges.has(chat.id),
          hasPendingPlan: workspacesWithPendingApprovals.has(chat.id),
          hasPendingQuestion: workspacesWithPendingQuestions.has(chat.id),
          createdAt: new Date(chat.createdAt || Date.now()),
          updatedAt: chat.updatedAt ? new Date(chat.updatedAt) : null,
          isDraft: false,
          stats: workspaceFileStats.get(chat.id),
          isPinned: pinnedChatIds.has(chat.id),
          isSelected: selectedChatIds.has(chat.id),
        })
      }
    }

    return result
  }, [chats, drafts, projectsMap, workspacesLoading, workspacesWithPendingQuestions, workspacesWithPendingApprovals, outcomes, unseenChanges, workspaceFileStats, pinnedChatIds, selectedChatIds])
  // The main agent's sub-agents (Hub chat): their own cards, apart from the project chats and from the Gora project tasks
  const hub = trpc.chats.hubId.useQuery(undefined, { staleTime: 5 * 60_000, retry: false })
  const hubChatId = hub.data?.id ?? null
  const { openPanel: openHubPanel } = useDock({ projectKey: HUB_DOCK_KEY, ctx: hubDockContext(dockScope), chatId: hubChatId })
  const hubTasks = useBackgroundTasks(hubChatId ?? "", { enabled: !!hubChatId, primary: true })
  const hubSubagents = useMemo(() => subagentList(hubTasks), [hubTasks])
  const laneName = t("shell.board.subagent.lane")
  // A minute clock for the 24 h cut-off of finished sub-agent cards
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  const subagentCards = useMemo(
    () => (hubChatId ? subagentBoardCards(hubSubagents, { hubChatId, laneName, now: clock, grouping, summaryName: (count) => t("shell.board.subagent.summary", { count }) }) : []),
    [hubChatId, hubSubagents, laneName, clock, grouping, t],
  )
  // Unchanged cards keep their object, so the memoised cards skip the render after a refetch
  const cards = useStableCards(useMemo(() => [...rawCards, ...subagentCards], [rawCards, subagentCards]))

  // Pins go to the server too: the auto-archive never takes a pinned chat
  const syncPins = trpc.kanban.syncPins.useMutation()
  const pinsSyncedRef = useRef<string | null>(null)
  const pinsUnsupportedRef = useRef(false)
  useEffect(() => {
    if (!chats || !projects || pinsUnsupportedRef.current) return
    const scope = chats.map((chat) => chat.id)
    const pinned = scope.filter((id) => pinnedChatIds.has(id)).sort()
    const key = `${pinned.join(",")}|${scope.length}`
    if (key === pinsSyncedRef.current) return
    pinsSyncedRef.current = key
    syncPins.mutate(
      { pinned, scope },
      {
        onError: (error) => {
          if (isMissingProcedureError(error)) pinsUnsupportedRef.current = true
          else pinsSyncedRef.current = null
        },
      },
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chats, projects, pinnedChatIds])

  // Auto-archive: the server archives; the board shows the setting, what it did and what is coming
  const autoArchiveQuery = trpc.kanban.autoArchive.useQuery(undefined, {
    refetchInterval: 60_000,
    retry: (count, error) => !isMissingProcedureError(error) && count < 2,
  })
  const autoArchiveStatus = autoArchiveQuery.data
  const setAutoArchive = trpc.kanban.setAutoArchive.useMutation({
    onSuccess: () => {
      void utils.kanban.autoArchive.invalidate()
    },
  })
  const lastArchiveAtRef = useRef<number | null | undefined>(undefined)
  useEffect(() => {
    if (!autoArchiveStatus) return
    const at = autoArchiveStatus.last?.at ?? null
    if (lastArchiveAtRef.current !== undefined && lastArchiveAtRef.current !== at) {
      void utils.chats.list.invalidate()
      void utils.chats.listArchived.invalidate()
    }
    lastArchiveAtRef.current = at
  }, [autoArchiveStatus, utils])
  const note = useMemo(() => autoArchiveNote(autoArchiveStatus, Date.now()), [autoArchiveStatus])
  const doneNote = useMemo(() => (note ? <AutoArchiveLine note={note} /> : undefined), [note])

  // «По статусу» can show one project's cards; the menu lists the projects that have cards
  const projectOptions = useMemo<BoardProjectOption[]>(() => {
    const seen = new Map<string, BoardProjectOption>()
    for (const card of cards) {
      if (card.project && !seen.has(card.project.id)) seen.set(card.project.id, { id: card.project.id, name: card.projectName || card.project.id, project: card.project })
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [cards])
  const activeFilter = projectFilter && projectOptions.some((option) => option.id === projectFilter) ? projectFilter : null
  const shownCards = useMemo(() => (grouping === "status" && activeFilter ? cards.filter((card) => card.project?.id === activeFilter) : cards), [cards, grouping, activeFilter])

  // Navigation on card click
  const handleCardClick = useCallback(
    (card: KanbanCardData, e?: React.MouseEvent) => {
      // In multi-select mode with shift/cmd, toggle selection instead of navigating
      if (isMultiSelectMode || e?.shiftKey || e?.metaKey) {
        if (!card.isDraft) {
          toggleChatSelection(card.chatId)
        }
        return
      }

      // A sub-agent opens beside the main chat: the Hub, with that helper in the right panel
      if (card.subagent) {
        setDesktopView(null)
        setRootView("dashboard")
        setDashboardSection("chat")
        openHubPanel("tasks", card.subagent.itemId === SUBAGENT_SUMMARY ? undefined : { reveal: { kind: "task", taskId: card.subagent.itemId } })
        return
      }

      // One click opens the card's chat: leaves the board, claims the chat, switches to the workspace
      openBoardCard(card, {
        openChat: (chatId) => void openChat(chatId),
        openDraft: (draftId) => {
          setSelectedChatId(null)
          setSelectedDraftId(draftId)
          setShowNewChatForm(false)
          setDesktopView(null)
          setRootView("workspace")
        },
      })
    },
    [openChat, setSelectedChatId, setSelectedDraftId, setShowNewChatForm, setDesktopView, setRootView, setDashboardSection, openHubPanel, isMultiSelectMode, toggleChatSelection]
  )

  // Checkbox click handler for multi-select
  const handleCheckboxClick = useCallback((e: React.MouseEvent, chatId: string) => {
    e.stopPropagation()
    toggleChatSelection(chatId)
  }, [toggleChatSelection])

  // Rename mutation
  const renameChatMutation = trpc.chats.rename.useMutation({
    onSuccess: () => {
      utils.chats.list.invalidate()
    },
    onError: () => {
      toast.error(t("shell.board.toast.renameFailed"))
    },
  })

  // Rename handler
  const handleRenameClick = useCallback((chat: { id: string; name: string | null }) => {
    setRenamingChat(chat)
    setRenameDialogOpen(true)
  }, [])

  const handleRenameSave = async (newName: string) => {
    if (!renamingChat) return
    await renameChatMutation.mutateAsync({ id: renamingChat.id, name: newName })
    setRenameDialogOpen(false)
    setRenamingChat(null)
  }

  // Archive mutation
  const archiveChatMutation = trpc.chats.archive.useMutation({
    onSuccess: () => {
      utils.chats.list.invalidate()
      toast.success(t("shell.board.toast.archived"))
    },
    onError: () => {
      toast.error(t("shell.board.toast.archiveFailed"))
    },
  })

  // Archive handler with confirmation for active processes
  const archiveMutateRef = useRef(archiveChatMutation.mutateAsync)
  archiveMutateRef.current = archiveChatMutation.mutateAsync
  const handleArchive = useCallback(async (chatId: string) => {
    // Check for active processes and worktree
    const chat = chatsRef.current?.find((c) => c.id === chatId)
    const isLocalMode = !chat?.branch
    const [sessionCount, worktreeStatus] = await Promise.all([
      // Local mode: terminals are shared and won't be killed on archive, so skip count
      isLocalMode
        ? Promise.resolve(0)
        : utils.terminal.getActiveSessionCount.fetch({ workspaceId: chatId }),
      utils.chats.getWorktreeStatus.fetch({ chatId }),
    ])

    const needsConfirmation = sessionCount > 0 || worktreeStatus.hasWorktree

    if (needsConfirmation) {
      setArchivingChatId(chatId)
      setActiveProcessCount(sessionCount)
      setHasWorktree(worktreeStatus.hasWorktree)
      setUncommittedCount(worktreeStatus.uncommittedCount)
      setConfirmArchiveDialogOpen(true)
    } else {
      await archiveMutateRef.current({ id: chatId })
    }
  }, [utils])

  const handleConfirmArchive = useCallback(async () => {
    if (!archivingChatId) return
    await archiveChatMutation.mutateAsync({ id: archivingChatId })
    setConfirmArchiveDialogOpen(false)
    setArchivingChatId(null)
  }, [archivingChatId, archiveChatMutation])

  const handleCancelArchive = useCallback(() => {
    setConfirmArchiveDialogOpen(false)
    setArchivingChatId(null)
  }, [])

  // Copy branch name to clipboard
  const handleCopyBranch = useCallback((branch: string) => {
    navigator.clipboard.writeText(branch)
    toast.success(t("shell.board.toast.branchCopied"), { description: branch })
  }, [t])

  // Export chat handler
  const handleExportChat = useCallback((params: { chatId: string; format: "markdown" | "json" | "text" }) => {
    exportChat(params)
  }, [])

  // Copy chat handler
  const handleCopyChat = useCallback((params: { chatId: string; format: "markdown" | "json" | "text" }) => {
    copyChat(params)
  }, [])

  return (
    <div className="flex flex-col h-full w-full bg-background">
      {/* Header with sidebar toggle */}
      <div className="gora-drag-region flex-shrink-0 flex min-h-10 items-center px-1">
        <AgentsHeaderControls
          isSidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
        />
        <h1 className="px-2 text-[15px] font-semibold text-foreground">{t("shell.board.title")}</h1>
        <div className="flex-1" />
        <div className="pr-3">
          <KanbanToolbar
            grouping={grouping}
            onGroupingChange={setGrouping}
            projects={projectOptions}
            projectFilter={activeFilter}
            onProjectFilterChange={setProjectFilter}
            autoArchive={autoArchiveStatus ? { days: autoArchiveStatus.days, onChange: (days) => setAutoArchive.mutate({ days }) } : null}
          />
        </div>
      </div>

      <KanbanQuestions onOpenChat={(chatId) => void openChat(chatId)} />

      {/* Board */}
      <div className="flex-1 overflow-hidden">
        <KanbanBoard
          cards={shownCards}
          grouping={grouping}
          doneNote={doneNote}
          isMultiSelectMode={isMultiSelectMode}
          onCardClick={handleCardClick}
          onCheckboxClick={handleCheckboxClick}
          onTogglePin={handleTogglePin}
          onRename={handleRenameClick}
          onArchive={handleArchive}
          onCopyBranch={handleCopyBranch}
          onExportChat={handleExportChat}
          onCopyChat={handleCopyChat}
        />
      </div>

      {/* Rename Dialog */}
      <AgentsRenameSubChatDialog
        isOpen={renameDialogOpen}
        onClose={() => setRenameDialogOpen(false)}
        currentName={renamingChat?.name || ""}
        onSave={handleRenameSave}
      />

      {/* Archive Confirmation Dialog */}
      <ConfirmArchiveDialog
        isOpen={confirmArchiveDialogOpen}
        onClose={handleCancelArchive}
        onConfirm={handleConfirmArchive}
        activeProcessCount={activeProcessCount}
        hasWorktree={hasWorktree}
        uncommittedCount={uncommittedCount}
      />
    </div>
  )
}
