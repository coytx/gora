"use client"

import { useT, translate } from "../../../lib/i18n"
import { Button } from "../../../components/ui/button"
import { subChatDisplayName } from "../utils/sub-chat-name"
import {
  AttachIcon,
} from "../../../components/ui/icons"

import {
  PromptInput,
  PromptInputActions
} from "../../../components/ui/prompt-input"

// e2b API routes are used instead of useSandboxManager for agents
// import { clearSubChatSelectionAtom, isSubChatMultiSelectModeAtom, selectedSubChatIdsAtom } from "@/lib/atoms/agent-subchat-selection"
import { Chat } from "@ai-sdk/react"
import { SingleStreamChat } from "../../../lib/single-stream-chat"
import { atom, useAtom, useAtomValue, useSetAtom } from "jotai"
import {
  ChevronDown,
} from "../../../icons/gora"

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import { toast } from "sonner"
import { choiceFromSelection, useChatChoiceWriter } from "../../settings/models/use-models-config"
import { createChatViewSnapshot } from "../stores/chat-view-snapshot"

import {
  CANONICAL_DEFAULT_PROVIDER,
} from "../../../../shared/provider-policy"

import {
  defaultAgentModeAtom,
  defaultWorkspaceProviderAtom,
  lastSelectedAgentIdAtom,
  preferredEditorAtom,
  subChatProviderOverridesAtom,
  sessionInfoAtom,
  soundNotificationsEnabledAtom
} from "../../../lib/atoms"

import { appStore } from "../../../lib/jotai-store"
import { withSubChatSessionInfo } from "../../../lib/session-info"
import { placeholderSubChatRow } from "../lib/chat-detail"
import { getChatMetaSupport } from "../lib/chat-meta"
import { forgetSeed, getSeed, rememberSeed, useChatOpen, useDelayedFlag, wantedSubChatIds } from "../lib/chat-open"
import { createTranscriptClient, getTranscriptDisk } from "../lib/transcript-lifecycle"
import { noteLiveTranscript, peekTranscript, shouldRecreateForStream, shouldSwapTranscript } from "../lib/transcript-store"
import { resolveComposerMode, resolveTurnMode } from "../lib/hub-mode"
import {
  insertSubChatRow,
  patchSubChatRow,
  readSubChatMode,
  readSubChatRow,
  useAllSubChats,
  useRenameSubChat,
  useSubChatMode,
} from "../lib/sub-chat-state"
import { trpc, trpcClient } from "../../../lib/trpc"

import { useChatViewVisible } from "../context/chat-view-visibility"
import {
  isCustomAcpProviderId,
  type CustomAcpProviderId,
} from "../../../../shared/custom-acp"
import { ChatOpenError, ChatOpenSkeleton, RefreshDot } from "../ui/chat-open-skeleton"

import { isDesktopApp, hasPrimaryModifier, isWebBuild } from "../../../lib/utils/platform"
import { downloadServerFile } from "../../../lib/download-server-file"



import { useBackgroundTasks } from "../../background-tasks/use-background-tasks"
import { showGitError } from "../../project-publish/show-git-error"
import { backgroundCounts } from "../../background-tasks/model"
import { FileSearchDialog } from "../../file-viewer/components/file-search-dialog"
import { getTerminalScopeKey } from "../../terminal/utils"
import {
  agentsSubChatsSidebarModeAtom,
  agentsSubChatUnseenChangesAtom,
  agentsUnseenChangesAtom,
  currentPlanPathAtomFamily,
  fileSearchDialogOpenAtom,
  filteredSubChatIdAtom,
  isCreatingPrAtom,
  justCreatedIdsAtom,
  pendingBuildPlanSubChatIdAtom,
  pendingConflictResolutionMessageAtom,
  pendingPrMessageAtom,
  pendingReviewMessageAtom,
  planEditRefetchTriggerAtomFamily,
  selectedAgentChatIdAtom,
  rootViewAtom,
  dashboardSectionAtom,
  agentsViewAtom,
  subChatFilesAtom,
  agentsSidebarOpenAtom,
  subChatCodexModelIdAtomFamily,
  subChatCodexThinkingAtomFamily,
  subChatModelIdAtomFamily,
  suppressInputFocusAtom,
  undoStackAtom,
  workspaceDiffCacheAtomFamily,
  type AgentMode,
} from "../atoms"

import { AgentSendButton } from "../components/agent-send-button"

import { TextSelectionProvider } from "../context/text-selection-context"

import { useDesktopNotifications } from "../hooks/use-desktop-notifications"

import { createTransport, transportProvider } from "../lib/transports/create-transport"
import { bindChatStop } from "../lib/transports/chat-stop"

import { isHubReportTurn } from "../lib/hub-report-turn"
import { isOpenAICompatibleProviderId } from "../../../../shared/openai-compatible"
import { isChatProviderId, resolveChatProviderForNewWork, type ChatProviderId } from "../lib/chat-provider"
import { latestOpenAICompatibleModel, openAICompatibleModelIdsAtom, openAICompatibleModelKey } from "../lib/openai-compatible-model"

import {
  FileOpenProvider,
} from "../mentions"

import { agentChatStore } from "../stores/agent-chat-store"
import { useMessageQueueStore } from "../stores/message-queue-store"

import { isSubChatStreaming } from "../stores/sub-chat-status"
import { useAgentSubChatStore } from "../stores/sub-chat-store"

import { isPlanFile } from "../ui/agent-tool-utils"

import { SplitViewContainer } from "../ui/split-view-container"

import { autoRenameAgentChat } from "../utils/auto-rename"
import { generatePrMessage, generateReviewMessage } from "../utils/pr-message"
import { useProviderAvailability } from "../hooks/use-provider-availability"

import { ChatViewInner, clearRuntimeCachesForSubChat } from "./chat-view-inner"
import { ChatHeader } from "./chat-header"
import { ChatDocks, hubFileAbsolutePath, useChatDock, useDockActivityDots, useDockHotkeys } from "./chat-docks"
import { useAgentPreviewRequests } from "../ui/use-agent-preview-requests"
import type { DockTabContext } from "../../dock/tabs"
import { useChatContent } from "../../dock/tabs/tab-state"
import type { TabId } from "../../dock/dock-model"
import { useDiffStats } from "../hooks/use-diff-stats"
import { usePhoneWantsPanel } from "../../mobile-shell/phone/areas/project/dock-context"
import type { ParsedDiffFile } from "../ui/agent-diff-view-shared"
import { agentsSettingsDialogActiveTabAtom, agentsSettingsDialogOpenAtom } from "../../../lib/atoms"

const clearSubChatSelectionAtom = atom(null, () => {})
const isSubChatMultiSelectModeAtom = atom(false)
const selectedSubChatIdsAtom = atom(new Set<string>())

// Get the ID of the first sub-chat by creation date
function getFirstSubChatId(
  subChats:
    | Array<{ id: string; created_at?: Date | string | null }>
    | undefined,
): string | null {
  if (!subChats?.length) return null
  const sorted = [...subChats].sort(
    (a, b) =>
      (a.created_at ? new Date(a.created_at).getTime() : 0) -
      (b.created_at ? new Date(b.created_at).getTime() : 0),
  )
  return sorted[0]?.id ?? null
}

/** Sub-chats bound to a custom ACP agent (task chats never switch engines). */
const customProviderBySubChat = new Map<string, CustomAcpProviderId>()

// Chat View wrapper - handles loading and creates chat object
/**
 * Whether the user is currently looking at this chat. The Hub chat lives in
 * dashboard mode and is not tracked by selectedAgentChatIdAtom.
 */
function isChatInView(
  chatId: string,
  currentSelectedChatId: string | null,
  hubMode: boolean,
  agentMode = false,
): boolean {
  if (agentMode) {
    // A conversation with a system agent lives inside «Агенты»: in view while that section shows it
    return (
      appStore.get(rootViewAtom) === "dashboard" &&
      appStore.get(dashboardSectionAtom) === "agents" &&
      Object.values(appStore.get(agentsViewAtom).chatByAgent).includes(chatId)
    )
  }
  if (hubMode) {
    return (
      appStore.get(rootViewAtom) === "dashboard" &&
      appStore.get(dashboardSectionAtom) === "chat"
    )
  }
  return currentSelectedChatId === chatId
}

export function ChatView({
  chatId,
  isSidebarOpen,
  onToggleSidebar,
  hideHeader = false,
  hubMode: hubModeProp = false,
  agentMode = false,
}: {
  chatId: string
  isSidebarOpen: boolean
  onToggleSidebar: () => void
  hideHeader?: boolean
  /** Personal Hub chat — strip workspace IDE chrome (title, preview/diff/terminal). */
  hubMode?: boolean
  /** A conversation with a system agent, inside «Агенты»: no IDE chrome (like the Hub), but its own header and Plan mode. */
  agentMode?: boolean
}) {
  const t = useT()
  // «bare»: the Hub and an agent's conversation drop the workspace chrome (preview, diff, terminal, sub-chat tabs).
  // Only the Hub is also without Plan mode, a chat header and a new tab: those keep reading `hubModeProp`.
  const hubMode = hubModeProp || agentMode
  // Get active sub-chat ID from store for mode tracking (reactive)
  const selectViewSnapshot = useMemo(() => createChatViewSnapshot(chatId), [chatId])
  const viewSnapshot = useAgentSubChatStore(selectViewSnapshot)
  const activeSubChatIdForMode = viewSnapshot.activeSubChatId
  // Per-subChat mode from the chats.get cache - falls back to "agent" if no active sub-chat
  const [subChatMode] = useSubChatMode(activeSubChatIdForMode || "", chatId)
  // Default mode for new sub-chats (used as fallback when no active sub-chat)
  const defaultAgentMode = useAtomValue(defaultAgentModeAtom)
  // Current mode - use subChatMode when there's an active sub-chat, otherwise use user's default preference
  // The Hub chat has no Plan mode: a persisted "plan" is overridden to "agent".
  const currentMode: AgentMode = resolveComposerMode(
    hubModeProp,
    activeSubChatIdForMode ? subChatMode : defaultAgentMode,
  )

  const sidebarOpen = useAtomValue(agentsSidebarOpenAtom)
  const providerAvailability = useProviderAvailability().data
  const unseenChanges = useAtomValue(agentsUnseenChangesAtom)
  const setUnseenChanges = useSetAtom(agentsUnseenChangesAtom)
  const setSubChatUnseenChanges = useSetAtom(agentsSubChatUnseenChangesAtom)
  const setJustCreatedIds = useSetAtom(justCreatedIdsAtom)
  const selectedChatId = useAtomValue(selectedAgentChatIdAtom)
  const setUndoStack = useSetAtom(undoStackAtom)
  const { notifyAgentComplete } = useDesktopNotifications()

  // Check if any chat has unseen changes
  const hasAnyUnseenChanges = unseenChanges.size > 0
  const [, forceUpdate] = useState({})
  // Subscribe to activeSubChatId for plan sidebar (needs to update when switching sub-chats)
  const activeSubChatIdForPlan = viewSnapshot.activeSubChatId

  const currentPlanPathAtom = useMemo(
    () => currentPlanPathAtomFamily(activeSubChatIdForPlan || ""),
    [activeSubChatIdForPlan],
  )
  const [currentPlanPath, setCurrentPlanPath] = useAtom(currentPlanPathAtom)

  // File search dialog (Cmd+P)
  const [fileSearchOpen, setFileSearchOpen] = useAtom(fileSearchDialogOpenAtom)

  const setPendingBuildPlanSubChatId = useSetAtom(pendingBuildPlanSubChatIdAtom)

  // Read plan edit refetch trigger from atom (set by ChatViewInner when Edit completes)
  const planEditRefetchTriggerAtom = useMemo(
    () => planEditRefetchTriggerAtomFamily(activeSubChatIdForPlan || ""),
    [activeSubChatIdForPlan],
  )
  const planEditRefetchTrigger = useAtomValue(planEditRefetchTriggerAtom)

  // Handler for plan sidebar "Build plan" button
  // Uses getState() to get fresh activeSubChatId (avoids stale closure)
  const handleApprovePlanFromSidebar = useCallback(() => {
    const activeSubChatId = useAgentSubChatStore.getState().activeSubChatId
    if (activeSubChatId) {
      setPendingBuildPlanSubChatId(activeSubChatId)
    }
  }, [setPendingBuildPlanSubChatId])

  // Diff data cache - stored in atoms to persist across workspace switches
  const diffCacheAtom = useMemo(
    () => workspaceDiffCacheAtomFamily(chatId),
    [chatId],
  )
  const [diffCache, setDiffCache] = useAtom(diffCacheAtom)

  // Extract diff data from cache
  const diffStats = diffCache.diffStats
  const parsedFileDiffs = diffCache.parsedFileDiffs as ParsedDiffFile[] | null
  const prefetchedFileContents = diffCache.prefetchedFileContents
  const diffContent = diffCache.diffContent

  // Smart setters that update the cache
  const setDiffStats = useCallback((val: any) => {
    setDiffCache((prev) => {
      const newVal = typeof val === 'function' ? val(prev.diffStats) : val
      // Only update if something changed
      if (
        prev.diffStats.fileCount === newVal.fileCount &&
        prev.diffStats.additions === newVal.additions &&
        prev.diffStats.deletions === newVal.deletions &&
        prev.diffStats.isLoading === newVal.isLoading &&
        prev.diffStats.hasChanges === newVal.hasChanges
      ) {
        return prev // Return same reference to prevent re-render
      }
      return { ...prev, diffStats: newVal }
    })
  }, [setDiffCache])

  const setParsedFileDiffs = useCallback((files: ParsedDiffFile[] | null) => {
    setDiffCache((prev) => ({ ...prev, parsedFileDiffs: files as any }))
  }, [setDiffCache])

  const setPrefetchedFileContents = useCallback((contents: Record<string, string>) => {
    setDiffCache((prev) => ({ ...prev, prefetchedFileContents: contents }))
  }, [setDiffCache])

  const setDiffContent = useCallback((content: string | null) => {
    setDiffCache((prev) => ({ ...prev, diffContent: content }))
  }, [setDiffCache])
  const subChatsSidebarMode = useAtomValue(agentsSubChatsSidebarModeAtom)

  // Track changed files across all sub-chats for filtering
  const subChatFiles = useAtomValue(subChatFilesAtom)

  // Clear "unseen changes" when chat is opened
  useEffect(() => {
    setUnseenChanges((prev: Set<string>) => {
      if (prev.has(chatId)) {
        const next = new Set(prev)
        next.delete(chatId)
        return next
      }
      return prev
    })
  }, [chatId, setUnseenChanges])

  const chatViewVisible = useChatViewVisible()
  const storeChatId = viewSnapshot.chatId
  const { activeSubChatId, openSubChatIds, pinnedSubChatIds, splitPaneIds } = viewSnapshot
  // Sub-chat names/modes/timestamps from the chats.get cache (+ placeholders for open tabs it lacks)
  const allSubChats = useAllSubChats(chatId)
  const [subChatProviderOverrides, setSubChatProviderOverrides] = useAtom(
    subChatProviderOverridesAtom,
  )
  const defaultWorkspaceProvider = useAtomValue(defaultWorkspaceProviderAtom)
  const setLastSelectedAgentId = useSetAtom(lastSelectedAgentIdAtom)

  // Clear sub-chat "unseen changes" indicator when sub-chat becomes active
  useEffect(() => {
    if (!activeSubChatId) return
    setSubChatUnseenChanges((prev: Set<string>) => {
      if (prev.has(activeSubChatId)) {
        const next = new Set(prev)
        next.delete(activeSubChatId)
        return next
      }
      return prev
    })
  }, [activeSubChatId, setSubChatUnseenChanges])

  // tRPC utils for optimistic cache updates
  const utils = trpc.useUtils()

  // Renaming (sub-chat renames patch the chats.get cache optimistically)
  const { rename: renameSubChatInCache } = useRenameSubChat(chatId)
  const renameChatMutation = trpc.chats.rename.useMutation()
  const generateSubChatNameMutation = trpc.chats.generateSubChatName.useMutation()

  // PR creation loading state - using atom to allow ChatViewInner to reset it
  const [isCreatingPr, setIsCreatingPr] = useAtom(isCreatingPrAtom)
  // Review loading state
  const [isReviewing, setIsReviewing] = useState(false)
  // Subchat filter setter - used by handleReview to filter by active subchat
  const setFilteredSubChatId = useSetAtom(filteredSubChatIdAtom)
  const setSessionInfo = useSetAtom(sessionInfoAtom)

  // Fetch chat data (local SQLite via tRPC).
  // Typed loosely on purpose: the downstream props were written against an
  // untyped (any) chat object and must keep accepting it as-is.
  // The row (names, tabs, modes) and only the transcripts of the tabs in view, from memory or disk first:
  // a chat that was open before shows its messages at once and is checked against the server in the background.
  const wantedIds = useMemo(
    () => wantedSubChatIds({ activeSubChatId, splitPaneIds, pinnedSubChatIds, openSubChatIds }),
    [activeSubChatId, splitPaneIds, pinnedSubChatIds, openSubChatIds],
  )
  const { data: agentChatData, isLoading, refreshing, error: openError, retry: retryOpen, metaCurrent, legacy: legacyOpen } = useChatOpen(chatId, wantedIds)
  const metaCurrentRef = useRef(metaCurrent)
  metaCurrentRef.current = metaCurrent
  const agentChat = agentChatData as any
  const showRefreshDot = useDelayedFlag(refreshing)

  const agentSubChats = (agentChat?.subChats ?? []) as Array<{
    id: string
    name?: string | null
    mode?: "plan" | "agent" | null
    created_at?: Date | string | null
    updated_at?: Date | string | null
    messages?: any
    stream_id?: string | null
    workingDir?: string | null
    transcriptReady?: boolean
    transcriptFromStore?: boolean
    transcriptRevision?: number | null
  }>

  // NOTE: empty sub-chats intentionally get no persisted provider override —
  // inferProviderFromMessages falls back to the Settings default, and the
  // transport pins the provider on first send (pinSubChatProvider).

  // Workspace isolation: limit mounted tabs to prevent memory growth
  // CRITICAL: Filter by workspace to prevent rendering sub-chats from other workspaces
  // Always render: active + pinned, then fill with recent up to limit
  const MAX_MOUNTED_TABS = 3
  const tabsToRender = useMemo(() => {
    if (!activeSubChatId) return []

    // Combine server data (agentSubChats) with local store (allSubChats) for validation.
    // This handles:
    // 1. Race condition where setChatId resets allSubChats but activeSubChatId loads from localStorage
    // 2. Optimistic updates when creating new sub-chats (new sub-chat is in allSubChats but not in agentSubChats yet)
    //
    // By combining both sources, we validate against all known sub-chats from both server and local state.
    const validSubChatIds = new Set([
      ...agentSubChats.map(sc => sc.id),
      ...allSubChats.map(sc => sc.id),
    ])

    // If active sub-chat doesn't belong to this workspace → return []
    // This prevents rendering sub-chats from another workspace during race condition
    if (!validSubChatIds.has(activeSubChatId)) {
      return []
    }

    // Filter openSubChatIds and pinnedSubChatIds to only valid IDs for this workspace
    const validOpenIds = openSubChatIds.filter(id => validSubChatIds.has(id))
    const validPinnedIds = pinnedSubChatIds.filter(id => validSubChatIds.has(id))
    const validSplitPaneIds = splitPaneIds.filter(id => validSubChatIds.has(id))

    // Start with active (must always be mounted)
    const mustRender = new Set([activeSubChatId])

    // Split panes must always be mounted
    for (const id of validSplitPaneIds) {
      mustRender.add(id)
    }

    // Add pinned tabs (only valid ones)
    for (const id of validPinnedIds) {
      mustRender.add(id)
    }

    // If we have room, add recent tabs from openSubChatIds (only valid ones)
    if (mustRender.size < MAX_MOUNTED_TABS) {
      const remaining = MAX_MOUNTED_TABS - mustRender.size
      const recentTabs = validOpenIds
        .filter(id => !mustRender.has(id))
        .slice(-remaining) // Take the most recent (end of array)

      for (const id of recentTabs) {
        mustRender.add(id)
      }
    }

    // Return tabs to render
    // Always include activeSubChatId even if not in validOpenIds (handles race condition
    // where openSubChatIds from localStorage doesn't include the active tab yet)
    const result = validOpenIds.filter(id => mustRender.has(id))
    if (!result.includes(activeSubChatId)) {
      result.unshift(activeSubChatId)
    }

    for (const id of validSplitPaneIds) {
      if (!result.includes(id)) {
        result.push(id)
      }
    }

    return result
  }, [activeSubChatId, splitPaneIds, pinnedSubChatIds, openSubChatIds, allSubChats, agentSubChats])

  // Prune chat instances from previous workspace when switching parent chat.
  // Prevents cross-workspace memory accumulation.
  const previousParentChatIdRef = useRef<string | null>(chatId)
  useEffect(() => {
    const previousParentChatId = previousParentChatIdRef.current
    if (previousParentChatId && previousParentChatId !== chatId) {
      for (const subChatId of agentChatStore.keys()) {
        if (agentChatStore.getParentChatId(subChatId) !== previousParentChatId) continue
        if (isSubChatStreaming(subChatId)) continue
        if ((useMessageQueueStore.getState().queues[subChatId]?.length ?? 0) > 0) continue
        agentChatStore.delete(subChatId)
        clearRuntimeCachesForSubChat(subChatId)
      }
    }
    previousParentChatIdRef.current = chatId
  }, [chatId])

  // Bound resident chat instances in memory for current workspace.
  // Keep mounted tabs and currently streaming chats; evict everything else.
  useEffect(() => {
    if (!activeSubChatId) return
    if (tabsToRender.length === 0) return

    const keep = new Set(tabsToRender)
    keep.add(activeSubChatId)
    for (const subChatId of agentChatStore.keys()) {
      if (agentChatStore.getParentChatId(subChatId) !== chatId) continue
      if (keep.has(subChatId)) continue
      if (isSubChatStreaming(subChatId)) continue
      if ((useMessageQueueStore.getState().queues[subChatId]?.length ?? 0) > 0) continue

      agentChatStore.delete(subChatId)
      clearRuntimeCachesForSubChat(subChatId)
    }
  }, [activeSubChatId, chatId, tabsToRender])

  // Get PR status when PR exists (for checking if it's open/merged/closed)
  const hasPrNumber = !!agentChat?.prNumber
  const { data: prStatusData, isLoading: isPrStatusLoading } = trpc.chats.getPrStatus.useQuery(
    { chatId },
    {
      enabled: hasPrNumber,
      refetchInterval: 30000, // Poll every 30 seconds
    }
  )
  const prState = prStatusData?.pr?.state as "open" | "draft" | "merged" | "closed" | undefined
  const prMergeable = prStatusData?.pr?.mergeable
  const hasMergeConflicts = prMergeable === "CONFLICTING"
  // PR is open if state is explicitly "open" or "draft"
  // When PR status is still loading, assume open to avoid showing wrong button
  const isPrOpen = hasPrNumber && (isPrStatusLoading || prState === "open" || prState === "draft")

  // Merge PR mutation
  const trpcUtils = trpc.useUtils()

  // Direct PR creation mutation (push branch and open GitHub)
  const createPrMutation = trpc.changes.createPR.useMutation({
    onSuccess: () => {
      toast.success(translate("chat.active.prOpening"), { position: "top-center" })
      refetchGitStatus()
    },
    onError: (error) => {
      // The server's own sentence (keys in the versions to send) is shown as it is, git's words are explained
      if (error.data?.code === "PRECONDITION_FAILED") toast.error(error.message, { position: "top-center" })
      else showGitError(error.message, { projectId: structureProjectId, remoteHost: gitStatus?.remoteHost })
    },
  })

  // Sync from main mutation (for resolving merge conflicts)
  const mergeFromDefaultMutation = trpc.changes.mergeFromDefault.useMutation({
    onSuccess: () => {
      toast.success(translate("chat.active.syncedWithMain"), { position: "top-center" })
      // Invalidate PR status to refresh mergeability
      trpcUtils.chats.getPrStatus.invalidate({ chatId })
    },
    onError: (error) => {
      showGitError(error.message, { projectId: structureProjectId, remoteHost: gitStatus?.remoteHost })
    },
  })

  const mergePrMutation = trpc.chats.mergePr.useMutation({
    onSuccess: () => {
      toast.success(translate("chat.active.prMerged"), { position: "top-center" })
      // Invalidate PR status to update button state
      trpcUtils.chats.getPrStatus.invalidate({ chatId })
    },
    onError: (error) => {
      const errorMsg = error.message || translate("chat.active.prMergeFailed")

      // Check if it's a merge conflict error
      if (errorMsg.includes("MERGE_CONFLICT")) {
        toast.error(
          translate("chat.active.prConflicts"),
          {
            position: "top-center",
            duration: 8000,
            action: worktreePath ? {
              label: translate("chat.active.sync"),
              onClick: () => {
                mergeFromDefaultMutation.mutate({ worktreePath, useRebase: false })
              },
            } : undefined,
          }
        )
      } else {
        toast.error(errorMsg, { position: "top-center" })
      }
    },
  })

  const handleMergePr = useCallback(() => {
    mergePrMutation.mutate({ chatId, method: "squash" })
  }, [chatId, mergePrMutation])

  // Restore archived workspace mutation (silent - no toast)
  const restoreWorkspaceMutation = trpc.chats.restore.useMutation({
    onSuccess: (restoredChat) => {
      if (restoredChat) {
        // Update the main chat list cache
        trpcUtils.chats.list.setData({}, (oldData) => {
          if (!oldData) return [restoredChat]
          if (oldData.some((c) => c.id === restoredChat.id)) return oldData
          return [restoredChat, ...oldData]
        })
      }
      // Invalidate both lists to refresh
      trpcUtils.chats.list.invalidate()
      trpcUtils.chats.listArchived.invalidate()
      // Invalidate this chat's data to update isArchived state
      utils.chats.get.invalidate({ id: chatId })
    },
  })

  const handleRestoreWorkspace = useCallback(() => {
    restoreWorkspaceMutation.mutate({ id: chatId })
  }, [chatId, restoreWorkspaceMutation])

  // Check if this workspace is archived
  const isArchived = !!agentChat?.archivedAt

  // Get user usage data for credit checks

  // Desktop: use worktreePath instead of sandbox
  const worktreePath = agentChat?.worktreePath as string | null
  // Desktop: original project path for MCP config lookup
  const originalProjectPath = (agentChat as any)?.project?.path as string | undefined

  // Sub-chats may have their own workingDir (a nested folder inside the
  // workspace). When set, root the file tree / terminal / preview there so it
  // shows as the chat's folder. Normal chats have no workingDir and fall back
  // to the workspace root.
  const detailsWorktreePath = useMemo(() => {
    const active = agentSubChats.find((sc) => sc.id === activeSubChatIdForPlan)
    return active?.workingDir || worktreePath
  }, [agentSubChats, activeSubChatIdForPlan, worktreePath])

  // Terminal scope key: shared by project path (local mode) or isolated per workspace (worktree)
  const terminalScopeKey = useMemo(() => {
    return getTerminalScopeKey({
      branch: (agentChat as any)?.branch ?? null,
      worktreePath: worktreePath,
      id: chatId,
    })
  }, [(agentChat as any)?.branch, worktreePath, chatId])
  // Plugin MCP approval - disabled for now since official marketplace plugins
  // are trusted by default. Will re-enable when third-party plugin support is added.

  // Extract port, repository, and quick setup flag from meta
  const meta = agentChat?.meta as {
    sandboxConfig?: { port?: number }
    repository?: string
    branch?: string | null
    isQuickSetup?: boolean
  } | null
  const repository = meta?.repository

  // The chat's docks (spec «Правая часть»): layout per project, content per chat. Only useDock() changes them.
  // «Структура бэкенда» of the project: the «Структура» tab exists only while it is on
  const structureProjectId = (agentChat?.projectId ?? agentChat?.project?.id ?? null) as string | null
  const structureMode = trpc.structure.getMode.useQuery({ projectId: structureProjectId ?? "" }, { enabled: !!structureProjectId && !hubMode, retry: false, staleTime: 30_000 })
  // «Артефакт» applies while this chat has an artifact open in its panel (the chat's own record, so another chat never shows it)
  const [dockContent] = useChatContent(chatId)
  const chatDock = useChatDock({
    projectId: (agentChat?.projectId ?? agentChat?.project?.id ?? null) as string | null,
    chatId,
    hub: hubMode,
    hasWorktree: !!worktreePath,
    hasPlan: !!currentPlanPath,
    hasStructure: !!structureMode.data?.enabled,
    hasArtifact: !!dockContent.artifact?.assetId,
    ready: !!agentChat,
  })
  const dock = chatDock.dock
  // An agent asked for the preview (preview_open, preview_resize, preview_highlight): show the tab, carry the address and viewport
  useAgentPreviewRequests(hubMode ? null : chatId, () => dock.openPanel("preview", { focus: false }))
  const phoneWantsChanges = usePhoneWantsPanel(chatId, "changes")
  const isChangesShown = dock.isShown("changes") || phoneWantsChanges
  const isRightDockOpen = dock.view.right.open

  // Create list of subchats with changed files for filtering
  // Only include subchats that have uncommitted changes, sorted by most recent first
  const subChatsWithFiles = useMemo(() => {
    const result: Array<{
      id: string
      name: string
      filePaths: string[]
      fileCount: number
      updatedAt: string
    }> = []

    // Only include subchats that have files (uncommitted changes)
    for (const subChat of allSubChats) {
      const files = subChatFiles.get(subChat.id) || []
      if (files.length > 0) {
        result.push({
          id: subChat.id,
          name: subChatDisplayName(subChat.name),
          filePaths: files.map((f) => f.filePath),
          fileCount: files.length,
          updatedAt: subChat.updated_at || subChat.created_at || "",
        })
      }
    }

    // Sort by most recent first
    result.sort((a, b) => {
      if (!a.updatedAt && !b.updatedAt) return 0
      if (!a.updatedAt) return 1
      if (!b.updatedAt) return -1
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    })

    return result
  }, [allSubChats, subChatFiles])

  // Diff stats for the header button and the diff sidebar: fetched on mount,
  // when the sidebar opens, after a turn finishes and on file-system changes.
  const { fetchDiffStats, fetchDiffStatsRef, scheduleDiffRefresh } = useDiffStats({
    worktreePath,
    chatId,
    isDiffSidebarOpen: isChangesShown,
    setDiffStats,
    setParsedFileDiffs,
    setPrefetchedFileContents,
    setDiffContent,
  })

  // Handle Create PR (Direct) - pushes branch and opens GitHub compare URL
  const handleCreatePrDirect = useCallback(async () => {
    if (!worktreePath) {
      toast.error(translate("chat.active.noFolderPath"), { position: "top-center" })
      return
    }

    setIsCreatingPr(true)
    try {
      await createPrMutation.mutateAsync({ worktreePath })
    } finally {
      setIsCreatingPr(false)
    }
  }, [worktreePath, createPrMutation])

  // Handle Create PR with AI - sends a message to Claude to create the PR
  const setPendingPrMessage = useSetAtom(pendingPrMessageAtom)

  const handleCreatePr = useCallback(async () => {
    if (!chatId) {
      toast.error(translate("chat.active.chatIdRequired"), { position: "top-center" })
      return
    }

    setIsCreatingPr(true)
    try {
      const activeSubChatId = useAgentSubChatStore.getState().activeSubChatId
      if (!activeSubChatId) {
        toast.error(translate("chat.active.noActiveChat"), { position: "top-center" })
        setIsCreatingPr(false)
        return
      }

      // Ensure the target sub-chat is focused before sending
      const store = useAgentSubChatStore.getState()
      store.addToOpenSubChats(activeSubChatId)
      store.setActiveSubChat(activeSubChatId)

      // Get PR context from backend
      const context = await trpcClient.chats.getPrContext.query({ chatId })
      if (!context) {
        toast.error(translate("chat.active.gitStateFailed"), { position: "top-center" })
        setIsCreatingPr(false)
        return
      }

      // Generate message and set it for ChatViewInner to send
      const message = generatePrMessage(context)
      setPendingPrMessage({ message, subChatId: activeSubChatId })
      // Don't reset isCreatingPr here - it will be reset after message is sent
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : translate("chat.active.prPrepareFailed"),
        { position: "top-center" },
      )
      setIsCreatingPr(false)
    }
  }, [chatId, setPendingPrMessage, setIsCreatingPr])

  // Handle Review - sends a message to Claude to review the diff
  const setPendingReviewMessage = useSetAtom(pendingReviewMessageAtom)

  const handleReview = useCallback(async () => {
    if (!chatId) {
      toast.error(translate("chat.active.chatIdRequired"), { position: "top-center" })
      return
    }

    setIsReviewing(true)
    try {
      // Get PR context from backend
      const context = await trpcClient.chats.getPrContext.query({ chatId })
      if (!context) {
        toast.error(translate("chat.active.gitStateFailed"), { position: "top-center" })
        return
      }

      // Set filter to show only files from the active subchat
      if (activeSubChatId) {
        setFilteredSubChatId(activeSubChatId)
      }

      // Generate review message and set it for ChatViewInner to send
      const message = generateReviewMessage(context)
      if (activeSubChatId) {
        setPendingReviewMessage({ message, subChatId: activeSubChatId })
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : translate("chat.active.reviewFailed"),
        { position: "top-center" },
      )
    } finally {
      setIsReviewing(false)
    }
  }, [chatId, activeSubChatId, setPendingReviewMessage, setFilteredSubChatId])

  // Handle Fix Conflicts - sends a message to Claude to sync with main and fix merge conflicts
  const setPendingConflictResolutionMessage = useSetAtom(pendingConflictResolutionMessageAtom)

  const handleFixConflicts = useCallback(() => {
    const message = `This PR has merge conflicts with the main branch. Please:

1. First, fetch and merge the latest changes from main branch using git commands
2. If there are any merge conflicts, resolve them carefully by keeping the correct code from both branches
3. After resolving conflicts, commit the merge
4. Push the changes to update the PR

Make sure to preserve all functionality from both branches when resolving conflicts.`

    if (activeSubChatId) {
      setPendingConflictResolutionMessage({ message, subChatId: activeSubChatId })
    }
  }, [activeSubChatId, setPendingConflictResolutionMessage])

  // Fetch branch data for diff sidebar header
  const { data: branchData } = trpc.changes.getBranches.useQuery(
    { worktreePath: worktreePath || "" },
    { enabled: !!worktreePath }
  )

  // Fetch git status for sync counts (pushCount, pullCount, hasUpstream)
  const { data: gitStatus, refetch: refetchGitStatus, isLoading: isGitStatusLoading } = trpc.changes.getStatus.useQuery(
    { worktreePath: worktreePath || "" },
    { enabled: !!worktreePath && isRightDockOpen, staleTime: 30000 }
  )

  // Refetch git status and diff stats when window gains focus
  useEffect(() => {
    if (!worktreePath || !isChangesShown) return

    const handleWindowFocus = () => {
      // Refetch git status
      refetchGitStatus()
      // Refetch diff stats to get latest changes
      fetchDiffStats()
    }

    window.addEventListener('focus', handleWindowFocus)
    return () => window.removeEventListener('focus', handleWindowFocus)
  }, [worktreePath, isChangesShown, refetchGitStatus, fetchDiffStats])

  // Sync parsedFileDiffs with git status - clear diff data when all files are committed
  // This fixes the issue where diff sidebar shows stale files after external git commit
  useEffect(() => {
    if (!gitStatus || isGitStatusLoading) return

    // Check if git status shows no uncommitted changes
    const hasUncommittedChanges =
      (gitStatus.staged?.length ?? 0) > 0 ||
      (gitStatus.unstaged?.length ?? 0) > 0 ||
      (gitStatus.untracked?.length ?? 0) > 0

    // If git shows no changes but we still have parsedFileDiffs, clear them
    if (!hasUncommittedChanges && parsedFileDiffs && parsedFileDiffs.length > 0) {
      console.log('[active-chat] Git status empty but parsedFileDiffs has files, refreshing diff data')
      setParsedFileDiffs([])
      setPrefetchedFileContents({})
      setDiffContent(null)
      setDiffStats({
        fileCount: 0,
        additions: 0,
        deletions: 0,
        isLoading: false,
        hasChanges: false,
      })
    }
  }, [gitStatus, isGitStatusLoading, parsedFileDiffs])

  // Stable callbacks for DiffSidebarHeader to prevent re-renders
  const handleRefreshGitStatus = useCallback(() => {
    refetchGitStatus()
    scheduleDiffRefresh()
  }, [refetchGitStatus, scheduleDiffRefresh])

  // Initialize store when chat data loads. A hidden ChatView (the Hub kept
  // alive behind the workspace) must not take over the shared store.
  useEffect(() => {
    if (!agentChat || !chatViewVisible) return

    const store = useAgentSubChatStore.getState()

    // Only initialize if chatId changed
    if (store.chatId !== chatId) {
      store.setChatId(chatId)
    }

    // Re-get fresh state after setChatId may have loaded from localStorage
    const freshState = useAgentSubChatStore.getState()

    // Sub-chat names/modes come from the chats.get cache (useAllSubChats adds a
    // placeholder for every open tab the chat does not list yet, so no tab is
    // lost mid-race). Only the tab selection is reconciled here.
    const validOpenIds = freshState.openSubChatIds

    if (validOpenIds.length === 0 && agentSubChats.length > 0) {
      // No open tabs, open the first sub-chat
      freshState.addToOpenSubChats(agentSubChats[0].id)
      freshState.setActiveSubChat(agentSubChats[0].id)
    } else if (validOpenIds.length > 0) {
      // Validate active tab is in open tabs
      const currentActive = freshState.activeSubChatId
      if (!currentActive || !validOpenIds.includes(currentActive)) {
        freshState.setActiveSubChat(validOpenIds[0])
      }
    }
  }, [agentChat, chatId, chatViewVisible])

  // Auto-detect plan path from ACTIVE sub-chat messages when sub-chat changes
  // This ensures the plan sidebar shows the correct plan for the active sub-chat only
  useEffect(() => {
    if (!agentSubChats || agentSubChats.length === 0 || !activeSubChatIdForPlan) {
      setCurrentPlanPath(null)
      return
    }

    // Find the active sub-chat
    const activeSubChat = agentSubChats.find(sc => sc.id === activeSubChatIdForPlan)
    if (!activeSubChat) {
      setCurrentPlanPath(null)
      return
    }

    // Find last plan file path from active sub-chat only
    let lastPlanPath: string | null = null
    const messages = (activeSubChat.messages as any[]) || []
    for (const msg of messages) {
      if (msg.role !== "assistant") continue
      const parts = msg.parts || []
      for (const part of parts) {
        if (
          part.type === "tool-Write" &&
          isPlanFile(part.input?.file_path || "")
        ) {
          lastPlanPath = part.input.file_path
        }
      }
    }

    setCurrentPlanPath(lastPlanPath)
  }, [agentSubChats, activeSubChatIdForPlan, setCurrentPlanPath])

  /**
   * Custom ACP agent (`acp:<id>`) of a sub-chat: the persisted column, or the
   * provider recorded on its messages. Cached because optimistic cache
   * updates may drop the column and must not flip the transport back.
   */
  const getPersistedCustomProvider = useCallback(
    (subChatId: string): CustomAcpProviderId | null => {
      const cached = customProviderBySubChat.get(subChatId)
      if (cached) return cached
      const subChat = ((agentChat as any)?.subChats || []).find(
        (sc: any) => sc?.id === subChatId,
      ) as { provider?: string | null; messages?: any } | undefined
      let found: CustomAcpProviderId | null = isCustomAcpProviderId(subChat?.provider)
        ? subChat.provider
        : null
      if (!found && Array.isArray(subChat?.messages)) {
        for (const message of [...subChat.messages].reverse()) {
          const provider = message?.metadata?.provider
          if (isCustomAcpProviderId(provider)) {
            found = provider
            break
          }
        }
      }
      if (found) customProviderBySubChat.set(subChatId, found)
      return found
    },
    [agentChat],
  )

  const inferProviderFromMessages = useCallback(
    (subChatId?: string): ChatProviderId => {
      const fallback =
        resolveChatProviderForNewWork(
          defaultWorkspaceProvider,
          providerAvailability,
        ) ?? CANONICAL_DEFAULT_PROVIDER

      if (!subChatId) return fallback

      const override = subChatProviderOverrides[subChatId]
      if (override) return override

      const subChat = ((agentChat as any)?.subChats || []).find(
        (sc: any) => sc?.id === subChatId,
      ) as { messages?: any; provider?: string | null } | undefined
      // Provider persisted on the sub-chat (project orchestrator tasks).
      if (isChatProviderId(subChat?.provider)) return subChat.provider
      const rawMessages = subChat?.messages

      let messages: any[] = []
      if (Array.isArray(rawMessages)) {
        messages = rawMessages
      } else if (typeof rawMessages === "string") {
        try {
          const parsed = JSON.parse(rawMessages)
          messages = Array.isArray(parsed) ? parsed : []
        } catch {
          messages = []
        }
      }

      if (messages.length === 0) {
        // Brand-new / empty sub-chat → Settings → Preferences default
        return fallback
      }

      for (const message of [...messages].reverse()) {
        const metaProvider = (message as any)?.metadata?.provider
        if (isOpenAICompatibleProviderId(metaProvider)) return metaProvider
        if (
          metaProvider === "opencode" ||
          metaProvider === "qwen" ||
          metaProvider === "cursor" ||
          metaProvider === "kimi" ||
          metaProvider === "codex" ||
          metaProvider === "claude-code"
        ) {
          return metaProvider
        }

        const model = (message as any)?.metadata?.model
        if (typeof model !== "string") continue
        const normalizedModel = model.toLowerCase()
        if (
          normalizedModel === "opencode" ||
          normalizedModel === "qwen" ||
          normalizedModel === "cursor"
        ) {
          return normalizedModel
        }
        if (
          normalizedModel.includes("codex") ||
          normalizedModel.startsWith("gpt-")
        ) {
          return "codex"
        }
      }

      // User-only turns with no provider tags (failed/hung send) → Settings default
      const onlyUserTurns = messages.every((m) => m?.role === "user")
      if (onlyUserTurns) return fallback

      // Legacy Claude history (assistant replies, no provider metadata) stays Claude
      return "claude-code"
    },
    [
      agentChat,
      subChatProviderOverrides,
      defaultWorkspaceProvider,
      providerAvailability,
    ],
  )

  const activeSubChatProvider = useMemo(
    () => inferProviderFromMessages(activeSubChatId || undefined),
    [activeSubChatId, inferProviderFromMessages],
  )

  const { data: codexMcpConfig } = trpc.codex.getAllMcpConfig.useQuery(undefined, {
    enabled: activeSubChatProvider === "codex",
    staleTime: 5 * 60 * 1000,
  })

  const codexMcpSessionData = useMemo(() => {
    if (activeSubChatProvider !== "codex") return null
    if (!codexMcpConfig) return null

    const groups = codexMcpConfig?.groups || []
    if (groups.length === 0) {
      return {
        mcpServers: [],
        mcpTools: [],
      }
    }

    const orderedGroups = [
      ...groups.filter((group) => group.projectPath === null),
      ...groups.filter(
        (group) =>
          group.projectPath !== null &&
          !!originalProjectPath &&
          group.projectPath === originalProjectPath,
      ),
    ]

    const effectiveServers = new Map<string, (typeof groups)[number]["mcpServers"][number]>()
    for (const group of orderedGroups) {
      for (const server of group.mcpServers || []) {
        if (typeof server?.name !== "string" || server.name.length === 0) continue
        effectiveServers.set(server.name, server)
      }
    }

    const mcpServers: Array<{
      name: string
      status: "connected" | "failed" | "pending" | "needs-auth"
      serverInfo?: { name: string; version: string; icons?: Array<{ src: string }> }
      error?: string
    }> = []
    const mcpToolIds = new Set<string>()

    for (const server of effectiveServers.values()) {
      // A server started from a missing Mac path never connects: not a chat server.
      if (server.status === "mac-path-missing") continue
      const status =
        server.status === "connected" ||
        server.status === "failed" ||
        server.status === "pending" ||
        server.status === "needs-auth"
          ? server.status
          : "failed"

      mcpServers.push({
        name: server.name,
        status,
        ...(server.serverInfo ? { serverInfo: server.serverInfo } : {}),
        ...(server.error ? { error: server.error } : {}),
      })

      for (const tool of Array.isArray(server.tools) ? server.tools : []) {
        const toolName =
          typeof tool === "string"
            ? tool
            : typeof tool?.name === "string"
              ? tool.name
              : null
        if (!toolName) continue
        mcpToolIds.add(`mcp__${server.name}__${toolName}`)
      }
    }

    return {
      mcpServers,
      mcpTools: [...mcpToolIds].sort((a, b) => a.localeCompare(b)),
    }
  }, [activeSubChatProvider, codexMcpConfig?.groups, originalProjectPath])

  useEffect(() => {
    if (activeSubChatProvider !== "codex" || !codexMcpSessionData) return

    if (!activeSubChatId) return
    setSessionInfo((map) => withSubChatSessionInfo(map, activeSubChatId, (prev) => {
      const nonMcpTools = (prev?.tools || []).filter(
        (tool) => !tool.startsWith("mcp__"),
      )

      return {
        tools: [...nonMcpTools, ...codexMcpSessionData.mcpTools],
        mcpServers: codexMcpSessionData.mcpServers,
        plugins: prev?.plugins || [],
        skills: prev?.skills || [],
      }
    }))
  }, [activeSubChatId, activeSubChatProvider, codexMcpSessionData, setSessionInfo])

  const syncFinishedMessagesToChatCache = useCallback(
    (subChatId: string, chat: Chat<any>) => {
      const latestMessages = (chat as any)?.messages
      if (!Array.isArray(latestMessages)) return
      if (getChatMetaSupport() !== "no") {
        // The Chat's messages are the freshest copy: they become the stored transcript of this sub-chat (the
        // revision is read back cheaply) and what a reopened tab starts from.
        const row = readSubChatRow(chatId, subChatId) as { messagesBytes?: number } | undefined
        void noteLiveTranscript({
          subChatId,
          chatId,
          messages: latestMessages,
          client: createTranscriptClient(),
          disk: getTranscriptDisk(),
          bytes: row?.messagesBytes,
        })
        // The Chat is what it is now: a server copy that arrives later (another device wrote too) may replace it
        // while it stays idle and untouched.
        rememberSeed(subChatId, {
          revision: null,
          length: latestMessages.length,
          lastId: (latestMessages[latestMessages.length - 1] as { id?: string } | undefined)?.id,
          streamId: getSeed(subChatId)?.streamId ?? null,
          staleMeta: false,
        })
        return
      }
      const latestMessagesJson = JSON.stringify(latestMessages)

      utils.chats.get.setData({ id: chatId }, (old: any) => {
        if (!old?.subChats || !Array.isArray(old.subChats)) return old

        let found = false
        const subChats = old.subChats.map((sc: any) => {
          if (sc.id !== subChatId) return sc
          found = true
          return { ...sc, messages: latestMessagesJson }
        })

        return found ? { ...old, subChats } : old
      })
    },
    [chatId, utils],
  )

  // If a stream finishes after user already switched to another workspace,
  // eagerly evict this runtime chat once it's idle to avoid permanent retention.
  const hubModeRef = useRef(hubMode)
  hubModeRef.current = hubMode
  const hubOnlyRef = useRef(hubModeProp)
  hubOnlyRef.current = hubModeProp
  const agentModeRef = useRef(agentMode)
  agentModeRef.current = agentMode
  const pruneIfDetachedAndIdle = useCallback((subChatId: string, parentChatId: string) => {
    // The Hub chat is never the selected workspace (it isn't written into
    // selectedAgentChatIdAtom), so it must not be treated as detached.
    if (hubModeRef.current) return
    const currentSelectedChatId = appStore.get(selectedAgentChatIdAtom)
    if (!currentSelectedChatId || currentSelectedChatId === parentChatId) return
    if (isSubChatStreaming(subChatId)) return
    if ((useMessageQueueStore.getState().queues[subChatId]?.length ?? 0) > 0) return

    agentChatStore.delete(subChatId)
    clearRuntimeCachesForSubChat(subChatId)
  }, [])

  // Create or get Chat instance for a sub-chat
  const getOrCreateChat = useCallback(
    (subChatId: string): Chat<any> | null => {
      if (!worktreePath || !agentChat) {
        return null
      }

      // Create the transport for the local worktree chat
      // Note: Extended thinking setting is read dynamically inside the transport
      // projectPath: original project path for MCP config lookup (worktreePath is the cwd)
      const projectPath = (agentChat as any)?.project?.path as string | undefined

      // Fast path for existing chats — recreate when the desired provider
      // (override → message metadata → Settings default) no longer matches the
      // cached transport. Previously we only checked overrides, so switching
      // the default to Cursor still sent through a stale Claude transport.
      const existing = agentChatStore.get(subChatId)
      if (existing) {
        const existingProvider = transportProvider((existing as any)?.transport) ?? "claude-code"
        // Task chats on a custom ACP agent (`acp:<id>`) keep their engine.
        const persistedCustom = getPersistedCustomProvider(subChatId)
        const desiredProvider = persistedCustom ?? inferProviderFromMessages(subChatId)
        if (existingProvider === desiredProvider) return existing

        // Never tear down a transport mid-stream — the provider switch will
        // apply on the next call once the current turn has finished.
        const existingStatus = (existing as Chat<any>).status
        if (existingStatus === "streaming" || existingStatus === "submitted") {
          return existing
        }

        console.log("[getOrCreateChat] Recreating transport for provider change", {
          subChatId: subChatId.slice(-8),
          from: existingProvider,
          to: desiredProvider,
        })
        try {
          void existing.stop()
        } catch {
          // ignore — chat is idle, stop() is just defensive cleanup
        }
        agentChatStore.delete(subChatId)
      }

      // Find sub-chat data
      const subChat = agentSubChats.find((sc) => sc.id === subChatId)
      // Never create a Chat from a transcript that is merely not loaded yet: it would keep the empty list.
      if (subChat && subChat.transcriptReady === false) return null
      const rawMessages = subChat?.messages
      const messages = Array.isArray(rawMessages)
        ? rawMessages
        : typeof rawMessages === "string"
          ? (() => {
              try {
                const parsed = JSON.parse(rawMessages)
                return Array.isArray(parsed) ? parsed : []
              } catch {
                return []
              }
            })()
          : []

      // Creation mode from the chats.get cache (falls back to currentMode);
      // the transport reads the live mode per turn through readMode.
      const subChatMode = resolveComposerMode(
        hubOnlyRef.current,
        readSubChatMode(chatId, subChatId) || currentMode,
      )

      const customProvider = getPersistedCustomProvider(subChatId)
      const chatProvider = inferProviderFromMessages(subChatId)
      if (isOpenAICompatibleProviderId(chatProvider)) {
        const model = latestOpenAICompatibleModel(messages, chatProvider)
        const key = openAICompatibleModelKey(chatProvider, subChatId)
        const selections = appStore.get(openAICompatibleModelIdsAtom)
        if (model && !selections[key]) appStore.set(openAICompatibleModelIdsAtom, { ...selections, [key]: model })
      }

      // Task chats on a custom ACP agent (`acp:<id>`) keep their engine.
      const transportProviderId = customProvider ?? chatProvider
      console.log("[getOrCreateChat] Transport selection", {
        subChatId: subChatId.slice(-8),
        provider: transportProviderId,
      })
      const transport = createTransport({
        chatId,
        subChatId,
        cwd: worktreePath,
        projectPath,
        mode: subChatMode,
        // A Hub turn is always "agent", even for a sub-chat that has "plan" saved.
        readMode: () => resolveTurnMode(hubOnlyRef.current, readSubChatMode(chatId, subChatId)),
        provider: transportProviderId,
        // Its own Chat, even after agentChatStore dropped or replaced it (profile
        // reset, prune): a resume must see that this Chat is already streaming.
        getChat: () => newChat,
      })

      const newChat = new SingleStreamChat<any>({
        id: subChatId,
        messages,
        transport,
        // Status (and the loading indicators derived from it) follows the Chat
        // itself via stores/sub-chat-status, mounted or not.
        onError: () => {
          syncFinishedMessagesToChatCache(subChatId, newChat)
          pruneIfDetachedAndIdle(subChatId, chatId)
        },
        onFinish: ({ isError }) => {
          syncFinishedMessagesToChatCache(subChatId, newChat)

          // Check if this was a manual abort (ESC/Ctrl+C) - skip sound if so
          const wasManuallyAborted =
            agentChatStore.wasManuallyAborted(subChatId)
          const quiet = wasManuallyAborted || (isError && isHubReportTurn(newChat.messages))
          agentChatStore.clearManuallyAborted(subChatId)

          // Get CURRENT values at runtime (not stale closure values)
          const currentActiveSubChatId =
            useAgentSubChatStore.getState().activeSubChatId
          const currentSelectedChatId = appStore.get(selectedAgentChatIdAtom)

          const isViewingThisSubChat = currentActiveSubChatId === subChatId
          const isViewingThisChat = isChatInView(
            chatId,
            currentSelectedChatId,
            hubModeRef.current,
            agentModeRef.current,
          )

          if (!isViewingThisSubChat) {
            setSubChatUnseenChanges((prev: Set<string>) => {
              const next = new Set(prev)
              next.add(subChatId)
              return next
            })
          }

          // Also mark parent chat as unseen if user is not viewing it
          if (!isViewingThisChat) {
            setUnseenChanges((prev: Set<string>) => {
              const next = new Set(prev)
              next.add(chatId)
              return next
            })

            // Play completion sound only if NOT manually aborted and sound is enabled
            if (!quiet) {
              const isSoundEnabled = appStore.get(soundNotificationsEnabledAtom)
              if (isSoundEnabled) {
                try {
                  const audio = new Audio("./sound.mp3")
                  audio.volume = 1.0
                  audio.play().catch(() => {})
                } catch {
                  // Ignore audio errors
                }
              }
            }
          }

          // Show native notification if not manually aborted
          // (the hook handles focus/preference checks internally)
          if (!quiet) {
            notifyAgentComplete(agentChat?.name || translate("chat.active.agentName"))
          }

          // Refresh diff stats after agent finishes making changes
          fetchDiffStatsRef.current()

          pruneIfDetachedAndIdle(subChatId, chatId)

          // Note: sidebar timestamp update is handled via optimistic update in handleSend
          // No need to refetch here as it would overwrite the optimistic update with stale data
        },
      })
      // Stop must also reach a resumed stream, which the SDK gives no abort signal.
      bindChatStop(newChat, () => transport)

      agentChatStore.set(subChatId, newChat, chatId)
      // What this Chat was seeded with (a stored copy): a newer revision may replace it later while it is idle.
      if (subChat?.transcriptFromStore) {
        rememberSeed(subChatId, {
          revision: subChat.transcriptRevision ?? null,
          length: messages.length,
          lastId: (messages[messages.length - 1] as { id?: string } | undefined)?.id,
          streamId: subChat.stream_id ?? null,
          staleMeta: !metaCurrentRef.current,
        })
      }
      // Store streamId at creation time to prevent resume during active streaming
      // tRPC refetch would update stream_id in DB, but store stays stable
      agentChatStore.setStreamId(subChatId, subChat?.stream_id || null)
      forceUpdate({}) // Trigger re-render to use new chat
      return newChat
    },
    [
      agentChat,
      worktreePath,
      chatId,
      currentMode,
      inferProviderFromMessages,
      getPersistedCustomProvider,
      subChatProviderOverrides,
      setSubChatUnseenChanges,
      selectedChatId,
      setUnseenChanges,
      notifyAgentComplete,
      syncFinishedMessagesToChatCache,
      pruneIfDetachedAndIdle,
    ],
  )

  // A Chat that was created from a stored (older) copy takes the server's newer revision when it arrives, but only
  // while it is idle and untouched: a streaming Chat, a queued send or any message of its own keeps the Chat as is.
  useEffect(() => {
    if (legacyOpen) return
    for (const sc of agentSubChats) {
      if (!sc.transcriptFromStore) continue
      const chat = agentChatStore.get(sc.id) as Chat<any> | undefined
      const entry = peekTranscript(sc.id)
      if (!chat || !entry) continue
      const streaming = isSubChatStreaming(sc.id)
      const queued = useMessageQueueStore.getState().queues[sc.id]?.length ?? 0
      const seeded = getSeed(sc.id)
      // The Chat was created before the server confirmed the row, and the row names a run it does not know:
      // recreate it so it attaches to that run (the same delete-and-recreate a provider change uses).
      if (metaCurrent && seeded?.staleMeta) {
        const freshStreamId = sc.stream_id ?? null
        if (shouldRecreateForStream({ seeded, freshStreamId, chat, streaming, queued })) {
          forgetSeed(sc.id)
          agentChatStore.delete(sc.id)
          forceUpdate({})
          continue
        }
        rememberSeed(sc.id, { ...seeded, staleMeta: false, streamId: freshStreamId === null ? seeded.streamId : freshStreamId })
      }
      if (!shouldSwapTranscript({ seeded: getSeed(sc.id), fresh: entry, chat, streaming, queued })) continue
      chat.messages = entry.messages
      rememberSeed(sc.id, {
        ...getSeed(sc.id),
        revision: entry.revision,
        length: entry.messages.length,
        lastId: (entry.messages[entry.messages.length - 1] as { id?: string } | undefined)?.id,
      })
    }
  }, [agentChat, legacyOpen, metaCurrent]) // eslint-disable-line react-hooks/exhaustive-deps

  // The same ordered writer as the composer's: a provider switch and the model pick that follows it never race.
  const saveHubChatChoice = useChatChoiceWriter()
  const persistHubProviderChoice = useCallback(
    (subChatId: string, provider: ChatProviderId) => { void saveHubChatChoice(subChatId, choiceFromSelection(provider, null)) },
    [saveHubChatChoice],
  )

  const handleProviderChange = useCallback(
    (subChatId: string, nextProvider: ChatProviderId) => {
      // Switch the active provider/binary for this sub-chat. Allowed both for
      // brand-new sub-chats (empty → direct switch) and mid-conversation: the
      // "continue with provider" flow attaches the prior history + forces a
      // fresh session before calling this, so the switch is safe in place.
      setSubChatProviderOverrides((prev) => ({
        ...prev,
        [subChatId]: nextProvider,
      }))
      setLastSelectedAgentId(nextProvider)
      // The assistant chat is routed by the server (models/turn-routing.ts): its per-chat choice outranks Settings, so a
      // switch that stays on this device would be undone on the next turn. Save it as this chat's choice.
      if (hubModeRef.current) persistHubProviderChoice(subChatId, nextProvider)

      // Force transport recreation with the newly selected provider.
      agentChatStore.delete(subChatId)
      forceUpdate({})
    },
    [setSubChatProviderOverrides, setLastSelectedAgentId, persistHubProviderChoice],
  )

  // Handle creating a new sub-chat
  const handleCreateNewSubChat = useCallback(async () => {
    if (agentModeRef.current) return
    if (hubModeRef.current) {
      // The Hub shows one conversation and has no tab selector: a new tab would silently hide its history.
      toast.info(translate("chat.active.hubNoNewTab"), { position: "top-center" })
      return
    }
    const store = useAgentSubChatStore.getState()
    const sourceSubChatId = activeSubChatId || ""
    // New sub-chats use the user's default mode preference
    const newSubChatMode = resolveComposerMode(hubOnlyRef.current, defaultAgentMode)

    const newSubChatProvider = resolveChatProviderForNewWork(
      defaultWorkspaceProvider,
      providerAvailability,
    )

    // Create the sub-chat in the DB first to get the real ID
    const newSubChat = await trpcClient.chats.createSubChat.mutate({
      chatId,
      name: "New Chat",
      mode: newSubChatMode,
      provider: newSubChatProvider ?? undefined,
    })
    const newId = newSubChat.id
    utils.chats.get.invalidate({ id: chatId })

    // Optimistic update: add new sub-chat to React Query cache immediately
    // This is CRITICAL for workspace isolation - without this, the new sub-chat
    // won't be in validSubChatIds and will be filtered out by tabsToRender
    insertSubChatRow(
      chatId,
      placeholderSubChatRow({ id: newId, chatId, mode: newSubChatMode, provider: newSubChatProvider ?? null }),
    )

    // Track this subchat as just created for typewriter effect
    setJustCreatedIds((prev) => new Set([...prev, newId]))
    // Provider is pinned on first send (see pinSubChatProvider); until then
    // the empty sub-chat follows the Settings default.

    // Inherit model preferences from source sub-chat for deterministic behavior.
    appStore.set(
      subChatModelIdAtomFamily(newId),
      appStore.get(subChatModelIdAtomFamily(sourceSubChatId)),
    )
    appStore.set(
      subChatCodexModelIdAtomFamily(newId),
      appStore.get(subChatCodexModelIdAtomFamily(sourceSubChatId)),
    )
    appStore.set(
      subChatCodexThinkingAtomFamily(newId),
      appStore.get(subChatCodexThinkingAtomFamily(sourceSubChatId)),
    )

    // Add to open tabs and set as active
    store.addToOpenSubChats(newId)
    store.setActiveSubChat(newId)

    // Create empty Chat instance for the new sub-chat
    const projectPath = (agentChat as any)?.project?.path as string | undefined

    const chatProvider =
      newSubChatProvider ?? CANONICAL_DEFAULT_PROVIDER
    const newSubChatTransport = worktreePath
      ? createTransport({
          chatId,
          subChatId: newId,
          cwd: worktreePath,
          projectPath,
          mode: newSubChatMode,
          readMode: () => resolveTurnMode(hubOnlyRef.current, readSubChatMode(chatId, newId)),
          provider: chatProvider,
        })
      : null

    if (newSubChatTransport) {
      const transport = newSubChatTransport

      const newChat = new SingleStreamChat<any>({
        id: newId,
        messages: [],
        transport,
        // Status (and the loading indicators derived from it) follows the Chat
        // itself via stores/sub-chat-status, mounted or not.
        onError: () => {
          syncFinishedMessagesToChatCache(newId, newChat)
          pruneIfDetachedAndIdle(newId, chatId)
        },
        onFinish: ({ isError }) => {
          syncFinishedMessagesToChatCache(newId, newChat)

          // Check if this was a manual abort (ESC/Ctrl+C) - skip sound if so
          const wasManuallyAborted = agentChatStore.wasManuallyAborted(newId)
          const quiet = wasManuallyAborted || (isError && isHubReportTurn(newChat.messages))
          agentChatStore.clearManuallyAborted(newId)

          // Get CURRENT values at runtime (not stale closure values)
          const currentActiveSubChatId =
            useAgentSubChatStore.getState().activeSubChatId
          const currentSelectedChatId = appStore.get(selectedAgentChatIdAtom)

          const isViewingThisSubChat = currentActiveSubChatId === newId
          const isViewingThisChat = isChatInView(
            chatId,
            currentSelectedChatId,
            hubModeRef.current,
            agentModeRef.current,
          )

          if (!isViewingThisSubChat) {
            setSubChatUnseenChanges((prev: Set<string>) => {
              const next = new Set(prev)
              next.add(newId)
              return next
            })
          }

          // Also mark parent chat as unseen if user is not viewing it
          if (!isViewingThisChat) {
            setUnseenChanges((prev: Set<string>) => {
              const next = new Set(prev)
              next.add(chatId)
              return next
            })

            // Play completion sound only if NOT manually aborted and sound is enabled
            if (!quiet) {
              const isSoundEnabled = appStore.get(soundNotificationsEnabledAtom)
              if (isSoundEnabled) {
                try {
                  const audio = new Audio("./sound.mp3")
                  audio.volume = 1.0
                  audio.play().catch(() => {})
                } catch {
                  // Ignore audio errors
                }
              }
            }
          }

          // Show native notification if not manually aborted
          // (the hook handles focus/preference checks internally)
          if (!quiet) {
            notifyAgentComplete(agentChat?.name || translate("chat.active.agentName"))
          }

          // Refresh diff stats after agent finishes making changes
          fetchDiffStatsRef.current()

          pruneIfDetachedAndIdle(newId, chatId)

          // Note: sidebar timestamp update is handled via optimistic update in handleSend
          // No need to refetch here as it would overwrite the optimistic update with stale data
        },
      })
      bindChatStop(newChat, () => transport)
      agentChatStore.set(newId, newChat, chatId)
      agentChatStore.setStreamId(newId, null) // New chat has no active stream
      forceUpdate({}) // Trigger re-render
    }
  }, [
    worktreePath,
    chatId,
    defaultAgentMode,
    defaultWorkspaceProvider,
    providerAvailability,
    activeSubChatId,
    inferProviderFromMessages,
    utils,
    setSubChatUnseenChanges,
    selectedChatId,
    setUnseenChanges,
    notifyAgentComplete,
    syncFinishedMessagesToChatCache,
    pruneIfDetachedAndIdle,
    agentChat?.name,
  ])

  // Keyboard shortcut: New sub-chat
  // Web: Opt+Cmd+T (browser uses Cmd+T for new tab)
  // Desktop: Cmd+T
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isDesktop = isDesktopApp()

      // Desktop: Cmd+T (without Alt)
      if (isDesktop && hasPrimaryModifier(e) && e.code === "KeyT" && !e.altKey) {
        e.preventDefault()
        handleCreateNewSubChat()
        return
      }

      // Web: Opt+Cmd+T (with Alt)
      if (e.altKey && e.metaKey && e.code === "KeyT") {
        e.preventDefault()
        handleCreateNewSubChat()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [handleCreateNewSubChat])

  // NOTE: Desktop notifications for pending questions are now triggered directly
  // in ipc-chat-transport.ts when the ask-user-question chunk arrives.
  // This prevents duplicate notifications from multiple ChatView instances.

  // Multi-select state for sub-chats (for Cmd+W bulk close)
  const selectedSubChatIds = useAtomValue(selectedSubChatIdsAtom)
  const isSubChatMultiSelectMode = useAtomValue(isSubChatMultiSelectModeAtom)
  const clearSubChatSelection = useSetAtom(clearSubChatSelectionAtom)

  // Helper to add sub-chat to undo stack
  const addSubChatToUndoStack = useCallback((subChatId: string) => {
    const timeoutId = setTimeout(() => {
      setUndoStack((prev) => prev.filter(
        (item) => !(item.type === "subchat" && item.subChatId === subChatId)
      ))
    }, 10000)

    setUndoStack((prev) => [...prev, {
      type: "subchat",
      subChatId,
      chatId,
      timeoutId,
    }])
  }, [chatId, setUndoStack])

  // Keyboard shortcut: Close active sub-chat (or bulk close if multi-select mode)
  // Web: Opt+Cmd+W (browser uses Cmd+W to close tab)
  // Desktop: Cmd+W
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isDesktop = isDesktopApp()

      // Desktop: Cmd+W (without Alt)
      const isDesktopShortcut =
        isDesktop &&
        hasPrimaryModifier(e) &&
        e.code === "KeyW" &&
        !e.altKey &&
        !e.shiftKey
      // Web: Opt+Cmd+W (with Alt)
      const isWebShortcut = e.altKey && e.metaKey && e.code === "KeyW"

      if (isDesktopShortcut || isWebShortcut) {
        e.preventDefault()

        const store = useAgentSubChatStore.getState()

        // If multi-select mode, bulk close selected sub-chats
        if (isSubChatMultiSelectMode && selectedSubChatIds.size > 0) {
          const idsToClose = Array.from(selectedSubChatIds)
          const remainingOpenIds = store.openSubChatIds.filter(
            (id) => !idsToClose.includes(id),
          )

          // Don't close all tabs via hotkey - user should use sidebar dialog for last tab
          if (remainingOpenIds.length > 0) {
            idsToClose.forEach((id) => {
              store.removeFromOpenSubChats(id)
              addSubChatToUndoStack(id)
            })
          }
          clearSubChatSelection()
          return
        }

        // Otherwise close active sub-chat
        const activeId = store.activeSubChatId
        const openIds = store.openSubChatIds

        // Only close if we have more than one tab open and there's an active tab
        // removeFromOpenSubChats automatically switches to the last remaining tab
        if (activeId && openIds.length > 1) {
          store.removeFromOpenSubChats(activeId)
          addSubChatToUndoStack(activeId)
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [isSubChatMultiSelectMode, selectedSubChatIds, clearSubChatSelection, addSubChatToUndoStack])

  // Keyboard shortcut: Navigate between sub-chats
  // Web: Opt+Cmd+[ and Opt+Cmd+] (browser uses Cmd+[ for back)
  // Desktop: Cmd+[ and Cmd+]
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isDesktop = isDesktopApp()

      // Check for previous sub-chat shortcut ([ key)
      const isPrevDesktop =
        isDesktop &&
        hasPrimaryModifier(e) &&
        e.code === "BracketLeft" &&
        !e.altKey &&
        !e.shiftKey
      const isPrevWeb = e.altKey && e.metaKey && e.code === "BracketLeft"

      if (isPrevDesktop || isPrevWeb) {
        e.preventDefault()

        const store = useAgentSubChatStore.getState()
        const activeId = store.activeSubChatId
        const openIds = store.openSubChatIds

        // Only navigate if we have multiple tabs
        if (openIds.length <= 1) return

        // If no active tab, select first one
        if (!activeId) {
          store.setActiveSubChat(openIds[0])
          return
        }

        // Find current index
        const currentIndex = openIds.indexOf(activeId)

        if (currentIndex === -1) {
          // Current tab not found, select first
          store.setActiveSubChat(openIds[0])
          return
        }

        // Navigate to previous tab (cycle to end if at start)
        const nextIndex =
          currentIndex - 1 < 0 ? openIds.length - 1 : currentIndex - 1
        const nextId = openIds[nextIndex]

        if (nextId) {
          store.setActiveSubChat(nextId)
        }
      }

      // Check for next sub-chat shortcut (] key)
      const isNextDesktop =
        isDesktop &&
        hasPrimaryModifier(e) &&
        e.code === "BracketRight" &&
        !e.altKey &&
        !e.shiftKey
      const isNextWeb = e.altKey && e.metaKey && e.code === "BracketRight"

      if (isNextDesktop || isNextWeb) {
        e.preventDefault()

        const store = useAgentSubChatStore.getState()
        const activeId = store.activeSubChatId
        const openIds = store.openSubChatIds

        // Only navigate if we have multiple tabs
        if (openIds.length <= 1) return

        // If no active tab, select first one
        if (!activeId) {
          store.setActiveSubChat(openIds[0])
          return
        }

        // Find current index
        const currentIndex = openIds.indexOf(activeId)

        if (currentIndex === -1) {
          // Current tab not found, select first
          store.setActiveSubChat(openIds[0])
          return
        }

        // Navigate to next tab (cycle to start if at end)
        const nextIndex = (currentIndex + 1) % openIds.length
        const nextId = openIds[nextIndex]

        if (nextId) {
          store.setActiveSubChat(nextId)
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [])

  // Keyboard shortcut: Cmd + Shift + E to restore archived workspace
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        hasPrimaryModifier(e) &&
        e.shiftKey &&
        !e.altKey &&
        e.code === "KeyE"
      ) {
        if (isArchived && !restoreWorkspaceMutation.isPending) {
          e.preventDefault()
          e.stopPropagation()
          handleRestoreWorkspace()
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown, true)
    return () => window.removeEventListener("keydown", handleKeyDown, true)
  }, [isArchived, restoreWorkspaceMutation.isPending, handleRestoreWorkspace])

  // Handle auto-rename for sub-chat and parent chat
  // Receives subChatId as param to avoid stale closure issues
  const handleAutoRename = useCallback(
    (userMessage: string, subChatId: string) => {
      // Check if this is the first sub-chat using agentSubChats directly
      // to avoid race condition with store initialization
      const firstSubChatId = getFirstSubChatId(agentSubChats)
      const isFirst = firstSubChatId === subChatId

      autoRenameAgentChat({
        subChatId,
        parentChatId: chatId,
        userMessage,
        // Hub is a fixed chat kind — never rename the parent workspace title
        isFirstSubChat: isFirst && !hubMode,
        generateName: async (msg) => {
          return generateSubChatNameMutation.mutateAsync({ userMessage: msg })
        },
        renameSubChat: async ({ subChatId: id, name }) => {
          await renameSubChatInCache(id, name)
        },
        renameChat: async ({ chatId: id, name }) => {
          await renameChatMutation.mutateAsync({ id, name })
        },
        updateSubChatName: (subChatIdToUpdate, name) => {
          // Keep the cache's name (the rename already patched it); a sub-chat the
          // cache does not hold yet (DB save still in flight) gets a row.
          if (readSubChatRow(chatId, subChatIdToUpdate)) {
            patchSubChatRow(chatId, subChatIdToUpdate, { name })
          } else {
            insertSubChatRow(chatId, placeholderSubChatRow({ id: subChatIdToUpdate, chatId, name }))
          }
        },
        updateChatName: (chatIdToUpdate, name) => {
          // Optimistic update for sidebar (list query)
          utils.chats.list.setData({}, (old) => {
            if (!old) return old
            return old.map((c) => (c.id === chatIdToUpdate ? { ...c, name } : c))
          })
          // Optimistic update for header (single chat query)
          utils.chats.get.setData({ id: chatIdToUpdate }, (old) => {
            if (!old) return old
            return { ...old, name }
          })
        },
      })
    },
    [
      chatId,
      agentSubChats,
      hubMode,
      generateSubChatNameMutation,
      renameSubChatInCache,
      renameChatMutation,
      utils,
    ],
  )

  // Get or create Chat instance for active sub-chat
  const activeChat = useMemo(() => {
    if (!activeSubChatId || !agentChat) {
      return null
    }
    return getOrCreateChat(activeSubChatId)
  }, [activeSubChatId, agentChat, getOrCreateChat, chatId, worktreePath])

  // Check if active sub-chat is the first one (for renaming parent chat)
  // Use agentSubChats directly to avoid race condition with store initialization
  const isFirstSubChatActive = useMemo(() => {
    if (!activeSubChatId) return false
    return getFirstSubChatId(agentSubChats) === activeSubChatId
  }, [activeSubChatId, agentSubChats])

  // Background items of this chat: the header chip, the «Фоновые» count and its dot (rule 9). The one polling
  // instance lives here, so they keep updating while the «Фоновые» body is not mounted (Hub renders this view too)
  const backgroundTasks = useBackgroundTasks(chatId, { enabled: chatViewVisible, primary: chatViewVisible })
  const runningTaskIds = useMemo(() => backgroundTasks.running.map((item) => item.id), [backgroundTasks.running])
  useDockActivityDots({
    dock,
    enabled: chatViewVisible,
    chatId,
    runningIds: runningTaskIds,
    subChatId: activeSubChatIdForPlan ?? null,
    planPath: currentPlanPath,
  })

  const { openPanel, togglePanel, toggleDock, setNarrowSide } = dock
  // Rule 10: a file link and ⌘P open «Файлы» with that file. Hub's dock has only «Фоновые» (rule 16), so there
  // a file link opens the file in the preferred editor instead of being dropped
  const preferredEditor = useAtomValue(preferredEditorAtom)
  const { mutate: openInApp } = trpc.external.openInApp.useMutation({
    onError: (error) => toast.error(translate("chat.active.openFileFailed", { error: error.message })),
  })
  const openFileInDock = useCallback(
    (filePath: string) => {
      if (hubMode) {
        const absolutePath = hubFileAbsolutePath(filePath, worktreePath)
        if (!absolutePath) return
        // A browser has no local editor: the file is downloaded instead.
        if (isWebBuild()) void downloadServerFile(absolutePath).catch((error: Error) => toast.error(translate("chat.active.openFileFailed", { error: error.message })))
        else openInApp({ path: absolutePath, app: preferredEditor })
        return
      }
      openPanel("files", { reveal: { kind: "file", path: filePath } })
    },
    [hubMode, worktreePath, openInApp, preferredEditor, openPanel],
  )

  const setSettingsOpen = useSetAtom(agentsSettingsDialogOpenAtom)
  const setSettingsTab = useSetAtom(agentsSettingsDialogActiveTabAtom)
  const handleOpenMcpSettings = useCallback(() => {
    setSettingsTab("mcp")
    setSettingsOpen(true)
  }, [setSettingsTab, setSettingsOpen])

  // «Изменения»: the diff and git data live here (they survive chat switches and feed the header chip)
  const changesTabData = useMemo<DockTabContext["changes"]>(
    () => ({
      currentBranch: branchData?.current,
      projectId: structureProjectId,
      repository,
      diffStats,
      setDiffStats,
      diffContent,
      setDiffContent,
      parsedFileDiffs,
      setParsedFileDiffs,
      prefetchedFileContents,
      setPrefetchedFileContents,
      fetchDiffStats,
      gitStatus,
      isGitStatusLoading,
      onRefresh: handleRefreshGitStatus,
      actions: {
        onReview: handleReview,
        isReviewing,
        onCreatePr: handleCreatePrDirect,
        onCreatePrWithAI: handleCreatePr,
        isCreatingPr,
        onMergePr: handleMergePr,
        isMergingPr: mergePrMutation.isPending,
        hasPrNumber,
        isPrOpen,
        hasMergeConflicts,
        onFixConflicts: handleFixConflicts,
      },
      subChats: subChatsWithFiles,
    }),
    [
      branchData?.current,
      structureProjectId,
      repository,
      diffStats,
      setDiffStats,
      diffContent,
      setDiffContent,
      parsedFileDiffs,
      setParsedFileDiffs,
      prefetchedFileContents,
      setPrefetchedFileContents,
      fetchDiffStats,
      gitStatus,
      isGitStatusLoading,
      handleRefreshGitStatus,
      handleReview,
      isReviewing,
      handleCreatePrDirect,
      handleCreatePr,
      isCreatingPr,
      handleMergePr,
      mergePrMutation.isPending,
      hasPrNumber,
      isPrOpen,
      hasMergeConflicts,
      handleFixConflicts,
      subChatsWithFiles,
    ],
  )

  const dockTabContext = useMemo<DockTabContext>(
    () => ({
      chatId,
      worktreePath: hubMode ? null : worktreePath,
      activeSubChatId: activeSubChatIdForPlan ?? null,
      planPath: currentPlanPath,
      planRefetchTrigger: planEditRefetchTrigger,
      mode: currentMode,
      onBuildPlan: handleApprovePlanFromSidebar,
      onOpenMcpSettings: handleOpenMcpSettings,
      changes: hubMode ? undefined : changesTabData,
      terminalScopeKey,
    }),
    [
      chatId,
      hubMode,
      worktreePath,
      activeSubChatIdForPlan,
      currentPlanPath,
      planEditRefetchTrigger,
      currentMode,
      handleApprovePlanFromSidebar,
      handleOpenMcpSettings,
      changesTabData,
      terminalScopeKey,
    ],
  )
  // «Файлы» and «Превью» root at the sub-chat's own folder when it has one (as the old details sidebar did)
  const dockFilesContext = useMemo<DockTabContext>(
    () =>
      !hubMode && detailsWorktreePath && detailsWorktreePath !== worktreePath
        ? { ...dockTabContext, worktreePath: detailsWorktreePath }
        : dockTabContext,
    [hubMode, detailsWorktreePath, worktreePath, dockTabContext],
  )
  const runningTaskCount = backgroundTasks.running.length
  const dockBadges = useMemo(
    () => ({ counts: { changes: diffStats.fileCount, tasks: runningTaskCount } as Partial<Record<TabId, number>> }),
    [diffStats.fileCount, runningTaskCount],
  )

  // chatMin counts every pane of the sub-chat split (spec, section 2)
  const isSplitView = splitPaneIds.length >= 2 && !!activeSubChatId && splitPaneIds.includes(activeSubChatId)
  const dockPanes = isSplitView ? splitPaneIds.length : 1

  // Rule 13: the permanent group on the right of the header
  const dockHotkeys = useDockHotkeys()
  const narrowLevel = chatDock.level === "C" && dock.view.right.open
  const taskCounts = useMemo(() => backgroundCounts(backgroundTasks), [backgroundTasks])
  const headerDock = {
    tasks: taskCounts,
    tasksOpen: dock.isShown("tasks"),
    rightOpen: dock.view.right.open && !(narrowLevel && dock.view.narrowSide === "chat"),
    // New terminal output or a new task while the dock is hidden: a dot on «Правая панель»
    rightAttention: !!(dock.dots.terminal || dock.dots.tasks),
    onToggleTasks: () => togglePanel("tasks"),
    onToggleRight: () => toggleDock("right"),
    hotkeys: {
      tasks: dockHotkeys.tabs.tasks || undefined,
      right: dockHotkeys.right || undefined,
    },
  }

  // Determine if chat header should be hidden
  const shouldHideChatHeader = hubModeProp || hideHeader

  // No early return - let the UI render with loading state handled by activeChat check below

  return (
    <FileOpenProvider onOpenFile={openFileInDock}>
    <TextSelectionProvider>
    {/* File Search Dialog (⌘P): the file opens in «Файлы» */}
    {worktreePath && chatViewVisible && (
      <FileSearchDialog
        open={fileSearchOpen}
        onOpenChange={setFileSearchOpen}
        projectPath={worktreePath}
        onSelectFile={openFileInDock}
      />
    )}
    <div className="flex h-full flex-col">
      {/* Work row: the chat column and the right dock («Терминал» is a section there). Nothing overlaps (rule 7) */}
      <ChatDocks
        chatDock={chatDock}
        visible={chatViewVisible}
        panes={dockPanes}
        tabContext={dockTabContext}
        filesContext={dockFilesContext}
        badges={dockBadges}
        chatSideSwitch={shouldHideChatHeader}
      >
          <ChatHeader
            hidden={shouldHideChatHeader}
            agentMode={agentMode}
            subChatsSidebarMode={subChatsSidebarMode}
            isSidebarOpen={isSidebarOpen}
            onToggleSidebar={onToggleSidebar}
            hasUnseenChanges={hasAnyUnseenChanges}
            chatId={chatId}
            dock={headerDock}
            narrow={narrowLevel ? { side: dock.view.narrowSide, onSide: setNarrowSide } : null}
            isArchived={isArchived}
            onRestoreWorkspace={handleRestoreWorkspace}
            isRestoring={restoreWorkspaceMutation.isPending}
          />

          {/* Chat Content - Keep-alive: render all open tabs, hide inactive with CSS */}
          {tabsToRender.length > 0 && agentChat ? (
            <div className="relative flex-1 min-h-0">
              {showRefreshDot && <RefreshDot />}
              {/* Loading gate: prevent getOrCreateChat() from caching empty messages before data is ready */}
              {isSplitView && isLoading ? (
                <ChatOpenSkeleton />
              ) : isSplitView && openError ? (
                <ChatOpenError onRetry={retryOpen} />
              ) : isSplitView ? (
                <SplitViewContainer
                  panes={splitPaneIds.flatMap((paneId) => {
                    const chat = getOrCreateChat(paneId)
                    const isFirstSubChat = getFirstSubChatId(agentSubChats) === paneId
                    const belongsToWorkspace = agentSubChats.some(sc => sc.id === paneId) ||
                                              (storeChatId === chatId && allSubChats.some(sc => sc.id === paneId))

                    if (!chat || !belongsToWorkspace) return []

                    return [{
                      id: paneId,
                      content: (
                        <div
                          className="h-full flex flex-col"
                          onMouseDownCapture={() => {
                            const store = useAgentSubChatStore.getState()
                            if (store.activeSubChatId !== paneId) {
                              // Mouse interaction already has an explicit target in this pane.
                              // Suppress auto-focus to avoid stealing focus from clicked controls
                              // (e.g. model selector popover trigger) on first click.
                              appStore.set(suppressInputFocusAtom, true)
                              store.setActiveSubChat(paneId)
                            }
                          }}
                        >
                          <ChatViewInner
                            chat={chat}
                            subChatId={paneId}
                            parentChatId={chatId}
                            provider={inferProviderFromMessages(paneId)}
                            isFirstSubChat={isFirstSubChat}
                            onAutoRename={handleAutoRename}
                            onCreateNewSubChat={handleCreateNewSubChat}
                            onProviderChange={handleProviderChange}
                            repository={repository}
                            streamId={agentChatStore.getStreamId(paneId)}
                            isSubChatsSidebarOpen={subChatsSidebarMode === "sidebar"}
                            projectPath={worktreePath || undefined}
                            projectId={(agentChat?.projectId ?? agentChat?.project?.id ?? null) as string | null}
                            isArchived={isArchived}
                            onRestoreWorkspace={handleRestoreWorkspace}
                            existingPrUrl={agentChat?.prUrl}
                            isActive={paneId === activeSubChatId}
                            isSplitPane={true}
                            workspaceName={hubMode ? null : agentChat?.name ?? null}
                            workspaceBranch={hubMode ? null : agentChat?.branch ?? null}
                            workspaceRepoName={hubMode ? null : ((agentChat as any)?.project?.gitRepo || (agentChat as any)?.project?.name || null)}
                            hubMode={hubModeProp}
                            agentMode={agentMode}
                          />
                        </div>
                      )
                    }]
                  })}
                  hiddenTabs={
                    <>
                      {tabsToRender
                        .filter(id => !splitPaneIds.includes(id))
                        .map(subChatId => {
                          const chat = getOrCreateChat(subChatId)
                          const isFirstSubChat = getFirstSubChatId(agentSubChats) === subChatId
                          const belongsToWorkspace = agentSubChats.some(sc => sc.id === subChatId) ||
                                                    allSubChats.some(sc => sc.id === subChatId)
                          if (!chat || !belongsToWorkspace) return null
                          return (
                            <div
                              key={subChatId}
                              className="absolute inset-0 flex flex-col"
                              style={{
                                opacity: 0,
                                // Mounted for its state, never drawn: no paint, no hit testing, no focus
                                visibility: "hidden",
                                pointerEvents: "none",
                                contain: "layout style paint",
                              }}
                              aria-hidden
                            >
                              <ChatViewInner
                                chat={chat}
                                subChatId={subChatId}
                                parentChatId={chatId}
                                provider={inferProviderFromMessages(subChatId)}
                                isFirstSubChat={isFirstSubChat}
                                onAutoRename={handleAutoRename}
                                onCreateNewSubChat={handleCreateNewSubChat}
                                onProviderChange={handleProviderChange}
                                repository={repository}
                                streamId={agentChatStore.getStreamId(subChatId)}
                                isSubChatsSidebarOpen={subChatsSidebarMode === "sidebar"}
                                projectPath={worktreePath || undefined}
                                projectId={(agentChat?.projectId ?? agentChat?.project?.id ?? null) as string | null}
                                isArchived={isArchived}
                                onRestoreWorkspace={handleRestoreWorkspace}
                                existingPrUrl={agentChat?.prUrl}
                                isActive={false}
                                isSplitPane={false}
                                workspaceName={hubMode ? null : agentChat?.name ?? null}
                                workspaceBranch={hubMode ? null : agentChat?.branch ?? null}
                                workspaceRepoName={hubMode ? null : ((agentChat as any)?.project?.gitRepo || (agentChat as any)?.project?.name || null)}
                                hubMode={hubModeProp}
                            agentMode={agentMode}
                              />
                            </div>
                          )
                        })}
                    </>
                  }
                />
              ) : (
                <>
                {/* Only the shown tab waits for its transcript: the other kept-alive tabs stay mounted */}
                {isLoading ? (
                  <div className="absolute inset-0 overflow-hidden"><ChatOpenSkeleton /></div>
                ) : openError ? (
                  <div className="absolute inset-0"><ChatOpenError onRetry={retryOpen} /></div>
                ) : null}
                {tabsToRender.map(subChatId => {
                const chat = getOrCreateChat(subChatId)
                const isActive = subChatId === activeSubChatId
                const isFirstSubChat = getFirstSubChatId(agentSubChats) === subChatId

                // Defense in depth: double-check workspace ownership
                // Use agentSubChats (server data) as primary source, fall back to allSubChats for optimistic updates
                // This covers the race where the chats.get cache has not caught up with a just-created tab
                // Optimistic entries only count while the store belongs to this chat.
                const belongsToWorkspace = agentSubChats.some(sc => sc.id === subChatId) ||
                                          (storeChatId === chatId && allSubChats.some(sc => sc.id === subChatId))

                if (!chat || !belongsToWorkspace) return null

                return (
                  <div
                    key={subChatId}
                    className="absolute inset-0 flex flex-col"
                    style={{
                      // Only the shown tab gets a compositor layer; a kept-alive hidden tab (state survives, it stays mounted and
                      // laid out) is visibility:hidden, so it costs no paint and no GPU layer
                      transform: isActive ? "translateZ(0)" : undefined,
                      opacity: isActive ? 1 : 0,
                      visibility: isActive ? "visible" : "hidden",
                      // Prevent pointer events on hidden tabs
                      pointerEvents: isActive ? "auto" : "none",
                      willChange: isActive ? "transform, opacity" : undefined,
                      // Изолируем layout - изменения внутри не влияют на другие табы
                      contain: "layout style paint",
                    }}
                    aria-hidden={!isActive}
                  >
                    <ChatViewInner
                      chat={chat}
                      subChatId={subChatId}
                      parentChatId={chatId}
                      provider={inferProviderFromMessages(subChatId)}
                      isFirstSubChat={isFirstSubChat}
                      onAutoRename={handleAutoRename}
                      onCreateNewSubChat={handleCreateNewSubChat}
                      onProviderChange={handleProviderChange}
                      repository={repository}
                      streamId={agentChatStore.getStreamId(subChatId)}
                      isSubChatsSidebarOpen={subChatsSidebarMode === "sidebar"}
                      projectPath={worktreePath || undefined}
                      projectId={(agentChat?.projectId ?? agentChat?.project?.id ?? null) as string | null}
                      isArchived={isArchived}
                      onRestoreWorkspace={handleRestoreWorkspace}
                      existingPrUrl={agentChat?.prUrl}
                      isActive={isActive}
                      isSplitPane={false}
                      workspaceName={hubMode ? null : agentChat?.name ?? null}
                      workspaceBranch={hubMode ? null : agentChat?.branch ?? null}
                      workspaceRepoName={hubMode ? null : ((agentChat as any)?.project?.gitRepo || (agentChat as any)?.project?.name || null)}
                      hubMode={hubModeProp}
                      agentMode={agentMode}
                    />
                  </div>
                )
              })}
                </>
              )}
            </div>
          ) : (
            <>
              {/* Nothing stored and the row not here yet: the chat's own skeleton, never a blank panel */}
              {openError ? (
                <ChatOpenError onRetry={retryOpen} />
              ) : isLoading || !agentChat ? (
                <div className="min-h-0 flex-1 overflow-hidden"><ChatOpenSkeleton /></div>
              ) : (
                <div className="flex-1" />
              )}

              {/* Disabled input while loading */}
              <div className="px-2 pb-2">
                <div className="w-full max-w-2xl mx-auto">
                  <div className="relative w-full">
                    <PromptInput
                      className="border bg-input-background relative z-10 p-2 rounded-lg pointer-events-none"
                      maxHeight={200}
                    >
                      <div className="p-1 text-muted-foreground text-body">
                        {t("chat.active.message")}
                      </div>
                      <PromptInputActions className="w-full">
                        <div className="flex items-center gap-1 flex-1 min-w-0">
                          {/* Mode selector placeholder (the Hub chat has no mode switch) */}
                          {!hubMode && (
                            <button
                              disabled
                              className="flex items-center gap-2 px-2 py-1 text-body text-muted-foreground rounded-md cursor-not-allowed"
                            >
                              <span>{t("chat.active.agentName")}</span>
                              <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                            </button>
                          )}

                          {/* Model selector placeholder: the chat's provider is not known yet */}
                          <span aria-hidden className="mx-1 my-1 h-4 w-16 rounded-sm bg-muted" />
                        </div>
                        <div className="flex items-center gap-1 ml-auto flex-shrink-0">
                          {/* Attach button placeholder */}
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled
                            className="h-7 w-7 rounded-sm cursor-not-allowed"
                          >
                            <AttachIcon className="h-4 w-4" />
                          </Button>

                          {/* Send button */}
                          <div className="ml-1">
                            <AgentSendButton
                              disabled={true}
                              onClick={() => {}}
                            />
                          </div>
                        </div>
                      </PromptInputActions>
                    </PromptInput>
                  </div>
                </div>
              </div>
            </>
          )}
      </ChatDocks>
    </div>
    </TextSelectionProvider>
    </FileOpenProvider>
  )
}
