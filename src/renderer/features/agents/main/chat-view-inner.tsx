"use client"

import { hasPrimaryModifier } from "../../../lib/utils/platform"
import { isEngineAnswer, isServiceJobNote } from "../../../../shared/service-jobs"
import { useContextTokenData } from "../lib/use-context-token-data"
import { usePublishSessionContext } from "../../session-panel/session-context"
import { useT, translate } from "../../../lib/i18n"
import { CONTINUE_TURN_EVENT } from "../ui/agent-message-usage"
import { startInitialChatTurn } from "../lib/initial-chat-turn"
import { confirmSend } from "../lib/send-guard"
import { stopKeepingHelpers } from "../lib/transports/chat-stop"
import { isChatEscapeTarget } from "../lib/agents-actions"

import {
  stripEmojis
} from "../../../components/chat-markdown-renderer"

import {
  ClaudeCodeIcon,
  CollapseIcon,
  CursorIcon,
  ExpandIcon,
} from "../../../components/ui/icons"
import { Kbd } from "../../../components/ui/kbd"

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../components/ui/tooltip"
// e2b API routes are used instead of useSandboxManager for agents
// import { clearSubChatSelectionAtom, isSubChatMultiSelectModeAtom, selectedSubChatIdsAtom } from "@/lib/atoms/agent-subchat-selection"

import { Chat, useChat } from "@ai-sdk/react"
import { useAtom, useAtomValue, useSetAtom } from "jotai"
import {
  ArrowDown,
  Boxes,
  ListTree,
  Sparkles,
} from "../../../icons/gora"
import { AnimatePresence, motion } from "motion/react"
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import { toast } from "sonner"

import { getQueryClient } from "../../../contexts/TRPCProvider"
import {
  isDesktopAtom,
  isFullscreenAtom,
} from "../../../lib/atoms"

import { appStore } from "../../../lib/jotai-store"
import { placeholderSubChatRow } from "../lib/chat-detail"
import { resolveComposerMode } from "../lib/hub-mode"
import {
  bumpSubChatTimestamp,
  insertSubChatRow,
  useSubChatMeta,
  useSubChatMode,
} from "../lib/sub-chat-state"
import { trpc, trpcClient } from "../../../lib/trpc"
import { useHeadlessRunSync } from "../../project-orchestrator/hooks"

import { ProjectTasksPanel } from "../../project-orchestrator/project-tasks-panel"
import { OwnerQuestionsDock } from "../../project-orchestrator/owner-question-card"
import { cn } from "../../../lib/utils"

import { SnakeAnim } from "../../../components/ui/snake"
import { HubWelcome } from "../../dashboard/hub-welcome"

import {
  compactingSubChatsAtom,
  expiredUserQuestionsAtom,
  isCreatingPrAtom,
  pendingAuthRetryMessageAtom,
  pendingBuildPlanSubChatIdAtom,
  pendingConflictResolutionMessageAtom,
  pendingChatHistoryAtom,
  pendingMentionAtom,
  pendingPlanApprovalsAtom,
  pendingPrMessageAtom,
  pendingReviewMessageAtom,
  pendingUserQuestionsAtom,
  planEditRefetchTriggerAtomFamily,
  QUESTIONS_SKIPPED_MESSAGE,
  subChatCodexModelIdAtomFamily,
  subChatCodexThinkingAtomFamily,
  subChatModelIdAtomFamily,
  suppressInputFocusAtom,
  type AgentMode,
} from "../atoms"
import { BUILTIN_SLASH_COMMANDS } from "../commands"

import type { TextSelectionSource } from "../context/text-selection-context"

import { useAgentsFileUpload, type UploadedImage } from "../hooks/use-agents-file-upload"
import { toDataFileParts } from "../lib/file-parts"
import { useChangedFilesTracking } from "../hooks/use-changed-files-tracking"

import { useFocusInputOnEnter } from "../hooks/use-focus-input-on-enter"
import { usePhoneHubPromptSend } from "../../mobile-shell/phone/areas/home-chats/hub-handoff"
import { usePastedTextFiles, type PastedTextFile } from "../hooks/use-pasted-text-files"
import { useTextContextSelection } from "../hooks/use-text-context-selection"
import { useRunResume } from "../hooks/use-run-resume"
import { useToggleFocusOnCmdEsc } from "../hooks/use-toggle-focus-on-cmd-esc"

import {
  clearSubChatDraft,
  getSubChatDraftFull
} from "../lib/drafts"
import { readStoredImageBase64, storedImageUrl } from "../lib/stored-image"
import { isOpenAICompatibleProviderId } from "../../../../shared/openai-compatible"
import { type ChatProviderId } from "../lib/chat-provider"

import {
  createQueueItem, createTextPreview, generateQueueId, toFileContentParts,
  toQueuedFile,
  toQueuedImage,
  toQueuedTextContext, toQueuedDiffTextContext, toQueuedPastedText, type DiffTextContext, type SelectedTextContext
} from "../lib/queue-utils"
import {
  MENTION_PREFIXES,
  type AgentsMentionsEditorHandle,
} from "../mentions"
import {
  ChatSearchBar,
  chatSearchCurrentMatchAtom,
  SearchHighlightProvider
} from "../search"
import { agentChatStore } from "../stores/agent-chat-store"
import { EMPTY_QUEUE, useMessageQueueStore } from "../stores/message-queue-store"
import {
  findRollbackTargetSdkUuidForUserIndex,
  isRollingBackAtom,
  syncMessagesWithStatusAtom
} from "../stores/message-store"
import { visibleGroupCountAtomFamily } from "../stores/message-windowing"
import { clearSubChatRuntimeCaches } from "../stores/sub-chat-runtime-cleanup"
import { isSubChatStreaming, waitForSubChatIdle } from "../stores/sub-chat-status"
import { useAgentSubChatStore } from "../stores/sub-chat-store"

import { AgentQueueIndicator } from "../ui/agent-queue-indicator"
import { OwnerQueueCard, useOwnerQueue } from "../ui/owner-queue-card"
import { AgentToolCall } from "../ui/agent-tool-call"
import { ChatFilesProvider } from "../ui/chat-file-card"
import { AgentToolRegistry } from "../ui/agent-tool-registry"
import { isPlanFile } from "../ui/agent-tool-utils"
import { AgentUserMessageBubble } from "../ui/agent-user-message-bubble"
import { PhoneMessageGestures } from "../../mobile-shell/phone/areas/chat/phone-message-gestures"
import { AgentUserQuestion, type AgentUserQuestionHandle } from "../ui/agent-user-question"

import { QuickCommentInput } from "../ui/quick-comment-input"

import { RunStatusNotice } from "../ui/run-status-notice"
import { SubChatStatusCard } from "../ui/sub-chat-status-card"

import { TextSelectionPopover } from "../ui/text-selection-popover"

import { ChatInputArea } from "./chat-input-area"
import { LIMITS_SWITCH_PROVIDER_EVENT, type LimitsSwitchProviderDetail } from "../../limits/limit-error"
import { ChatBackdrop, rippleChatBackdrop } from "../ui/chat-backdrop"
import { IsolatedMessagesSection } from "./isolated-messages-section"
import { HubChatContext } from "./hub-chat-context"
import { EarlierMessagesRow } from "./earlier-messages-row"
import { useTranscriptDownloading } from "../lib/chat-open"
import { noteFullTranscript, notePatchedTranscript, windowOffset } from "../lib/transcript-store"
import { applyHistoryPatch, onChatHistoryEvent } from "../lib/chat-history-client"
import { normalizeSubChatMessages } from "../lib/chat-detail"
import { utf8ToBase64, base64ToUtf8 } from "../utils/base64"

// import type { PlanType } from "@/lib/config/subscription-plans"
type PlanType = string

// Module-level scroll position cache (per subChatId, session-only)
// Stores { scrollTop, scrollHeight, wasAtBottom } so we can restore position on tab switch
const scrollPositionCache = new Map<
  string,
  { scrollTop: number; scrollHeight: number; wasAtBottom: boolean }
>()

const mountedChatViewInnerCounts = new Map<string, number>()

const pendingSubChatCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()

export function clearRuntimeCachesForSubChat(subChatId: string) {
  clearSubChatRuntimeCaches(subChatId)
  scrollPositionCache.delete(subChatId)
}

/** Wait for streaming to finish by subscribing to the status store.
 *  Includes a 30s safety timeout — if the store never transitions to "ready",
 *  the promise resolves anyway to prevent hanging the UI indefinitely. */
const STREAMING_READY_TIMEOUT_MS = 30_000

function waitForStreamingReady(subChatId: string): Promise<void> {
  return waitForSubChatIdle(subChatId, STREAMING_READY_TIMEOUT_MS)
}

// Exploring tools - these get grouped when 2+ consecutive
const EXPLORING_TOOLS = new Set([
  "tool-Read",
  "tool-Grep",
  "tool-Glob",
  "tool-WebSearch",
  "tool-WebFetch",
])

// Group consecutive exploring tools into exploring-group
function groupExploringTools(parts: any[], nestedToolIds: Set<string>): any[] {
  const result: any[] = []
  let currentGroup: any[] = []

  for (const part of parts) {
    // Skip nested tools - they shouldn't be grouped, they render inside parent
    const isNested = part.toolCallId && nestedToolIds.has(part.toolCallId)

    if (EXPLORING_TOOLS.has(part.type) && !isNested) {
      currentGroup.push(part)
    } else {
      // Flush group if 3+
      if (currentGroup.length >= 3) {
        result.push({ type: "exploring-group", parts: currentGroup })
      } else {
        result.push(...currentGroup)
      }
      currentGroup = []
      result.push(part)
    }
  }
  // Flush remaining
  if (currentGroup.length >= 3) {
    result.push({ type: "exploring-group", parts: currentGroup })
  } else {
    result.push(...currentGroup)
  }
  return result
}

// Codex icon (OpenAI style)
const CodexIcon = (props: React.SVGProps<SVGSVGElement>) => (
  <svg viewBox="0 0 24 24" fill="currentColor" {...props}>
    <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08-4.778 2.758a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
  </svg>
)

// Agent providers
const agents = [
  { id: "claude-code", name: "Claude Code", hasModels: true },
  { id: "codex", name: "OpenAI Codex", disabled: true },
  { id: "opencode", name: "OpenCode", hasModels: true },
  { id: "qwen", name: "Qwen Code", hasModels: true },
  { id: "cursor", name: "Cursor CLI", hasModels: true },
  { id: "kimi", name: "Kimi", hasModels: false },
]

// Helper function to get agent icon
const getAgentIcon = (agentId: string, className?: string) => {
  switch (agentId) {
    case "claude-code":
      return <ClaudeCodeIcon className={className} />
    case "cursor":
      return <CursorIcon className={className} />
    case "codex":
      return <CodexIcon className={className} />
    case "opencode":
      return <Boxes className={className} />
    case "qwen":
    case "kimi":
      return <Sparkles className={className} />
    default:
      return isOpenAICompatibleProviderId(agentId) ? <Boxes className={className} /> : null
  }
}

// Isolated scroll-to-bottom button - uses own scroll listener to avoid re-renders of parent
const ScrollToBottomButton = memo(function ScrollToBottomButton({
  containerRef,
  onScrollToBottom,
  hasStackedCards = false,
  subChatId,
  isActive = true,
  isSplitPane = false,
}: {
  containerRef: React.RefObject<HTMLElement | null>
  onScrollToBottom: () => void
  hasStackedCards?: boolean
  subChatId?: string
  isActive?: boolean
  isSplitPane?: boolean
}) {
  const t = useT()
  const [isVisible, setIsVisible] = useState(false)
  const shouldMonitor = isActive || isSplitPane

  // Keep current monitoring state in ref for scroll event handler
  const shouldMonitorRef = useRef(shouldMonitor)
  shouldMonitorRef.current = shouldMonitor

  useEffect(() => {
    // Skip scroll monitoring for tabs that are not visible (keep-alive)
    if (!shouldMonitor) return

    const container = containerRef.current
    if (!container) return

    // RAF throttle to avoid setState on every scroll event
    let rafId: number | null = null
    let lastAtBottom: boolean | null = null

    const checkVisibility = () => {
      // Skip if tab is not visible or RAF already pending
      if (!shouldMonitorRef.current || rafId !== null) return

      rafId = requestAnimationFrame(() => {
        rafId = null
        // Double-check current monitoring state in RAF callback
        if (!shouldMonitorRef.current) return

        const threshold = 50
        const atBottom =
          container.scrollHeight - container.scrollTop - container.clientHeight <=
          threshold

        // Only update state if value actually changed
        if (lastAtBottom !== atBottom) {
          lastAtBottom = atBottom
          setIsVisible(!atBottom)
        }
      })
    }

    // Check initial state after a short delay to allow scroll position to be set
    // This handles the case when entering a sub-chat that's scrolled to a specific position
    const timeoutId = setTimeout(() => {
      // Skip if tab is not visible
      if (!shouldMonitorRef.current) return

      // Direct check for initial state (no RAF needed)
      const threshold = 50
      const atBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight <=
        threshold
      lastAtBottom = atBottom
      setIsVisible(!atBottom)
    }, 50)

    container.addEventListener("scroll", checkVisibility, { passive: true })
    return () => {
      clearTimeout(timeoutId)
      if (rafId !== null) cancelAnimationFrame(rafId)
      container.removeEventListener("scroll", checkVisibility)
    }
  }, [containerRef, subChatId, shouldMonitor])

  return (
    <AnimatePresence>
      {isVisible && (
        <Tooltip delayDuration={300}>
          <TooltipTrigger asChild>
            <motion.button
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
              onClick={onScrollToBottom}
              className={cn(
                "absolute p-2 rounded-full bg-background border border-border shadow-md hover:bg-accent transition-[color,background-color,bottom] duration-200 z-20",
              )}
              style={{
                right: "0.75rem",
                // Wide screen (container > 48rem): button sits in bottom-right corner
                // Narrow screen (container <= 48rem): button lifts above the input
                bottom: "clamp(0.75rem, (48rem - var(--chat-container-width, 0px)) * 1000, calc(var(--chat-input-height, 4rem) + 1rem))",
              }}
              aria-label={t("chat.view.scrollDown")}
            >
              <ArrowDown className="h-4 w-4 text-muted-foreground" />
            </motion.button>
          </TooltipTrigger>
          <TooltipContent side="top">
            {t("chat.view.scrollDown")}
            <span className="inline-flex items-center gap-1">
              <Kbd>⌘</Kbd>
              <Kbd>
                <ArrowDown className="h-3 w-3" />
              </Kbd>
            </span>
          </TooltipContent>
        </Tooltip>
      )}
    </AnimatePresence>
  )
})

// Message groups stay in the scroll flow, including long prompts and plans.
interface MessageGroupProps {
  children: React.ReactNode
  isLastGroup?: boolean
}

function MessageGroup({ children, isLastGroup }: MessageGroupProps) {
  return (
    <div
      className="relative min-w-0 max-w-full"
      style={{
        // content-visibility: auto - браузер пропускает layout/paint для элементов вне viewport
        // Это ОГРОМНАЯ оптимизация для длинных чатов - рендерится только видимое
        // НЕ применяем к последней группе: она всегда видна и активно стримится,
        // content-visibility на ней мешает корректному scrollHeight во время стриминга
        ...(!isLastGroup && {
          contentVisibility: "auto",
          containIntrinsicSize: "auto 200px",
        }),
        // Последняя группа имеет минимальную высоту контейнера чата (минус отступ)
        ...(isLastGroup && { minHeight: "calc(var(--chat-container-height) - 32px)" }),
      }}
      data-last-group={isLastGroup || undefined}
    >
      {children}
    </div>
  )
}

// Collapsible steps component for intermediate content before final response
interface CollapsibleStepsProps {
  stepsCount: number
  children: React.ReactNode
  defaultExpanded?: boolean
}

function CollapsibleSteps({
  stepsCount,
  children,
  defaultExpanded = false,
}: CollapsibleStepsProps) {
  const t = useT()
  const [isExpanded, setIsExpanded] = useState(defaultExpanded)

  if (stepsCount === 0) return null

  return (
    <div className="mb-2" data-collapsible-steps="true">
      {/* Header row - styled like AgentToolCall with expand icon on right */}
      <div
        className="flex items-center justify-between rounded-md py-1 px-2 cursor-pointer hover:bg-muted/50 transition-colors"
        onClick={() => setIsExpanded(!isExpanded)}
      >
        <div className="flex items-center gap-2 text-meta text-muted-foreground">
          <ListTree className="w-4 h-4 flex-shrink-0" />
          <span className="font-medium whitespace-nowrap">
            {t("chat.view.steps", { count: stepsCount })}
          </span>
        </div>
        <button
          className="p-1 rounded-md hover:bg-accent transition-colors duration-150 ease-out"
          onClick={(e) => {
            e.stopPropagation()
            setIsExpanded(!isExpanded)
          }}
        >
          <div className="relative w-4 h-4">
            <ExpandIcon
              className={cn(
                "absolute inset-0 w-4 h-4 text-muted-foreground transition-opacity duration-200 ease-out",
                isExpanded ? "opacity-0" : "opacity-100",
              )}
            />
            <CollapseIcon
              className={cn(
                "absolute inset-0 w-4 h-4 text-muted-foreground transition-opacity duration-200 ease-out",
                isExpanded ? "opacity-100" : "opacity-0",
              )}
            />
          </div>
        </button>
      </div>
      {isExpanded && <div className="mt-1 space-y-2">{children}</div>}
    </div>
  )
}

// Inner chat component - only rendered when chat object is ready
// Memoized to prevent re-renders when parent state changes (e.g., selectedFilePath)
export const ChatViewInner = memo(function ChatViewInner({
  chat,
  subChatId,
  parentChatId,
  provider = "claude-code",
  isFirstSubChat,
  onAutoRename,
  onCreateNewSubChat,
  onProviderChange,
  refreshDiff,
  repository,
  streamId,
  isSubChatsSidebarOpen = false,
  projectPath,
  projectId,
  isArchived = false,
  onRestoreWorkspace,
  existingPrUrl,
  isActive = true,
  isSplitPane = false,
  workspaceName,
  workspaceBranch,
  workspaceRepoName,
  hubMode = false,
  agentMode = false,
}: {
  chat: Chat<any>
  subChatId: string
  parentChatId: string
  provider?: ChatProviderId
  isFirstSubChat: boolean
  onAutoRename: (userMessage: string, subChatId: string) => void
  onCreateNewSubChat?: () => void
  onProviderChange?: (
    subChatId: string,
    provider: ChatProviderId,
  ) => void
  refreshDiff?: () => void
  repository?: string
  streamId?: string | null
  isSubChatsSidebarOpen?: boolean
  projectPath?: string
  projectId?: string | null
  isArchived?: boolean
  onRestoreWorkspace?: () => void
  existingPrUrl?: string | null
  isActive?: boolean
  isSplitPane?: boolean
  workspaceName?: string | null
  workspaceBranch?: string | null
  workspaceRepoName?: string | null
  /** Hub chat: hide workspace title / repo•branch chrome */
  hubMode?: boolean
  /** A conversation with a system agent inside «Агенты»: no project task panel. */
  agentMode?: boolean
}) {
  const hasTriggeredRenameRef = useRef(false)
  const isVisiblePane = isActive || isSplitPane

  // Keep isActive in ref for use in callbacks (avoid stale closures)
  const isVisiblePaneRef = useRef(isVisiblePane)
  isVisiblePaneRef.current = isVisiblePane

  // Scroll management state (like canvas chat)
  // Using only ref to avoid re-renders on scroll
  const shouldAutoScrollRef = useRef(true)
  const isAutoScrollingRef = useRef(false) // Flag to ignore scroll events caused by auto-scroll
  const isInitializingScrollRef = useRef(false) // Flag to ignore scroll events during scroll initialization (content loading)
  const scrollInitializedRef = useRef(false) // Track whether initial scroll setup has run for this pane
  const hasUnapprovedPlanRef = useRef(false) // Track unapproved plan state for scroll initialization
  const chatContainerRef = useRef<HTMLElement | null>(null)

  // Cleanup isAutoScrollingRef on unmount to prevent stuck state
  useEffect(() => {
    return () => {
      isAutoScrollingRef.current = false
    }
  }, [])

  const saveScrollPosition = useCallback(() => {
    // Skip cache writes for panes that never completed initial scroll setup.
    // Hidden keep-alive panes can otherwise persist default top-position values.
    if (!scrollInitializedRef.current) return

    const container = chatContainerRef.current
    if (!container) return

    const threshold = 50
    const wasAtBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight <= threshold
    scrollPositionCache.set(subChatId, {
      scrollTop: container.scrollTop,
      scrollHeight: container.scrollHeight,
      wasAtBottom,
    })
  }, [subChatId])

  // Save scroll position when tab becomes inactive or on unmount
  useEffect(() => {
    if (!isVisiblePane) {
      saveScrollPosition()
    }
    return () => {
      saveScrollPosition()
    }
  }, [isVisiblePane, saveScrollPosition])

  // Track chat container height via CSS custom property (no re-renders)
  const chatContainerObserverRef = useRef<ResizeObserver | null>(null)

  // Ref for the inner content wrapper (for ResizeObserver-based scroll-to-bottom)
  const contentWrapperRef = useRef<HTMLDivElement | null>(null)

  const editorRef = useRef<AgentsMentionsEditorHandle>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const questionRef = useRef<AgentUserQuestionHandle>(null)
  const prevChatKeyRef = useRef<string | null>(null)
  const prevSubChatIdRef = useRef<string | null>(null)

  // Consume pending mentions from external components (e.g. MCP widget in sidebar)
  const [pendingMention, setPendingMention] = useAtom(pendingMentionAtom)
  useEffect(() => {
    // Only active pane should consume a global pending mention.
    // This prevents duplicate insertion across keep-alive/split panes.
    if (!isActive || !pendingMention) return
    editorRef.current?.insertMention(pendingMention)
    editorRef.current?.focus()
    setPendingMention(null)
  }, [isActive, pendingMention, setPendingMention])

  // PR creation loading state - from atom to allow resetting after message sent
  const setIsCreatingPr = useSetAtom(isCreatingPrAtom)

  // Rollback state
  const [isRollingBack, setIsRollingBack] = useState(false)

  // Check if user is at bottom of chat (like canvas)
  const isAtBottom = useCallback(() => {
    const container = chatContainerRef.current
    if (!container) return true
    const threshold = 50 // pixels from bottom
    return (
      container.scrollHeight - container.scrollTop - container.clientHeight <=
      threshold
    )
  }, [])

  // Track previous scroll position to detect scroll direction
  const prevScrollTopRef = useRef(0)
  // Until when a scroll counts as the reader's own (wheel, touch, keys, scrollbar drag). Scrolls outside this
  // window come from layout (blocks collapsing, reflow, anchoring) and must not stop following the answer.
  const userScrollUntilRef = useRef(0)
  const followFrameRef = useRef<number | null>(null)

  // Glides to the bottom while following: a fraction of the gap per frame, so a growing answer scrolls smoothly
  // instead of jumping by every chunk. A gap of more than ~1.5 screens is closed at once.
  const followBottom = useCallback(() => {
    if (followFrameRef.current !== null) return
    const step = () => {
      followFrameRef.current = null
      const container = chatContainerRef.current
      if (!container || !shouldAutoScrollRef.current || !isVisiblePaneRef.current) { isAutoScrollingRef.current = false; return }
      const target = container.scrollHeight - container.clientHeight
      const gap = target - container.scrollTop
      if (gap <= 1) { isAutoScrollingRef.current = false; return }
      isAutoScrollingRef.current = true
      container.scrollTop = gap > container.clientHeight * 1.5 ? target : container.scrollTop + Math.max(2, gap * 0.22)
      prevScrollTopRef.current = container.scrollTop
      followFrameRef.current = requestAnimationFrame(step)
    }
    followFrameRef.current = requestAnimationFrame(step)
  }, [])

  useEffect(() => () => { if (followFrameRef.current !== null) cancelAnimationFrame(followFrameRef.current) }, [])

  // Handle scroll events to detect user scrolling
  // Updates shouldAutoScrollRef based on scroll direction
  // Using refs only to avoid re-renders on scroll
  const handleScroll = useCallback(() => {
    // Skip scroll handling for inactive tabs (keep-alive)
    if (!isVisiblePaneRef.current) return

    const container = chatContainerRef.current
    if (!container) return

    const currentScrollTop = container.scrollTop
    const prevScrollTop = prevScrollTopRef.current
    prevScrollTopRef.current = currentScrollTop

    // Ignore scroll events during initialization (content loading)
    if (isInitializingScrollRef.current) return

    const readerUp = performance.now() < userScrollUntilRef.current && currentScrollTop < prevScrollTop

    // Reaching the bottom resumes following, unless the reader is on the way up from it
    if (!readerUp && isAtBottom()) { shouldAutoScrollRef.current = true; return }

    // Only the reader's own scroll up stops following (user intent beats the glide)
    if (readerUp) {
      shouldAutoScrollRef.current = false
      if (followFrameRef.current !== null) { cancelAnimationFrame(followFrameRef.current); followFrameRef.current = null }
      isAutoScrollingRef.current = false
      return
    }

    // A layout change moved us off the bottom while following: catch up
    if (shouldAutoScrollRef.current) followBottom()
  }, [isAtBottom, followBottom])

  // Scroll to bottom handler with ease-in-out animation
  const scrollToBottom = useCallback(() => {
    const container = chatContainerRef.current
    if (!container) return

    isAutoScrollingRef.current = true
    shouldAutoScrollRef.current = true

    const start = container.scrollTop
    const duration = 300 // ms
    const startTime = performance.now()

    // Ease-in-out cubic function
    const easeInOutCubic = (t: number) =>
      t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2

    const animateScroll = (currentTime: number) => {
      const elapsed = currentTime - startTime
      const progress = Math.min(elapsed / duration, 1)
      const easedProgress = easeInOutCubic(progress)

      // Calculate end on each frame to handle dynamic content
      const end = container.scrollHeight - container.clientHeight
      container.scrollTop = start + (end - start) * easedProgress

      if (progress < 1) {
        requestAnimationFrame(animateScroll)
      } else {
        // Ensure we're at the absolute bottom
        container.scrollTop = container.scrollHeight
        isAutoScrollingRef.current = false
      }
    }

    requestAnimationFrame(animateScroll)
  }, [])

  // tRPC utils for cache invalidation
  const utils = trpc.useUtils()

  // Sub-chat name and mode have one source: the chats.get cache
  // (lib/sub-chat-state), patched optimistically and reverted on error.
  const subChatName = useSubChatMeta(parentChatId, subChatId)?.name || ""
  // Fresh name for callbacks that must not re-create on every rename
  const subChatNameRef = useRef(subChatName)
  subChatNameRef.current = subChatName

  // Plan mode state (per-subChat, from the chats.get cache)
  const [subChatMode, setSubChatMode] = useSubChatMode(subChatId, parentChatId)

  // NOTE: We no longer clear caches on deactivation.
  // With proper subChatId isolation, each chat's caches are separate.
  // Caches are only cleared when no ChatViewInner instance is mounted for this sub-chat.
  useEffect(() => {
    const prevCount = mountedChatViewInnerCounts.get(subChatId) ?? 0
    const nextCount = prevCount + 1
    mountedChatViewInnerCounts.set(subChatId, nextCount)

    const pendingCleanup = pendingSubChatCleanupTimers.get(subChatId)
    if (pendingCleanup) {
      clearTimeout(pendingCleanup)
      pendingSubChatCleanupTimers.delete(subChatId)
    }

    return () => {
      const currentCount = mountedChatViewInnerCounts.get(subChatId) ?? 0
      const remainingCount = Math.max(0, currentCount - 1)
      if (remainingCount === 0) {
        mountedChatViewInnerCounts.delete(subChatId)
      } else {
        mountedChatViewInnerCounts.set(subChatId, remainingCount)
      }

      if (remainingCount > 0) {
        return
      }

      const existingTimeoutId = pendingSubChatCleanupTimers.get(subChatId)
      if (existingTimeoutId) {
        clearTimeout(existingTimeoutId)
      }

      const timeoutId = setTimeout(() => {
        pendingSubChatCleanupTimers.delete(subChatId)
        const mountedCountNow = mountedChatViewInnerCounts.get(subChatId) ?? 0

        if (mountedCountNow > 0) {
          return
        }

        const currentSubChatState = useAgentSubChatStore.getState()
        if (currentSubChatState.activeSubChatId === subChatId) return
        if (isSubChatStreaming(subChatId)) return
        if ((useMessageQueueStore.getState().queues[subChatId]?.length ?? 0) > 0) return

        clearRuntimeCachesForSubChat(subChatId)
      }, 100)

      pendingSubChatCleanupTimers.set(subChatId, timeoutId)
    }
  }, [subChatId])

  // Handle mode changes: one optimistic cache write + persist (lib/sub-chat-state)
  const handleModeChange = useCallback((newMode: AgentMode) => {
    setSubChatMode(newMode)
  }, [setSubChatMode])

  // File/image upload hook
  const {
    images,
    files,
    handleAddAttachments,
    removeImage,
    removeFile,
    clearAll,
    isUploading,
    setImagesFromDraft,
    setFilesFromDraft,
  } = useAgentsFileUpload()

  // Text context selection hook (for selecting text from assistant messages and diff)
  const {
    textContexts,
    diffTextContexts,
    addTextContext: addTextContextOriginal,
    addDiffTextContext,
    removeTextContext,
    removeDiffTextContext,
    clearTextContexts,
    clearDiffTextContexts,
    textContextsRef,
    diffTextContextsRef,
    setTextContextsFromDraft,
    setDiffTextContextsFromDraft,
  } = useTextContextSelection()

  // Pasted text files (large pasted text saved as files)
  const {
    pastedTexts,
    addPastedText,
    addChatHistoryFile,
    removePastedText,
    clearPastedTexts,
    pastedTextsRef,
    setPastedTextsFromDraft,
  } = usePastedTextFiles(subChatId)

  // Consume pending chat history file when this sub-chat is the target
  useEffect(() => {
    const pending = appStore.get(pendingChatHistoryAtom)
    if (pending && pending.subChatId === subChatId) {
      addChatHistoryFile(pending.file)
      appStore.set(pendingChatHistoryAtom, null)
    }
  }, [subChatId, addChatHistoryFile])

  // File contents cache - stores content for file mentions (keyed by mentionId)
  // This content gets added to the prompt when sending, without showing a separate card
  const fileContentsRef = useRef<Map<string, string>>(new Map())
  const cacheFileContent = useCallback((mentionId: string, content: string) => {
    fileContentsRef.current.set(mentionId, content)
  }, [])
  const clearFileContents = useCallback(() => {
    fileContentsRef.current.clear()
  }, [])

  // Clear file contents cache when switching subChats to prevent stale data
  useEffect(() => {
    fileContentsRef.current.clear()
  }, [subChatId])

  // Quick comment state
  const [quickCommentState, setQuickCommentState] = useState<{
    selectedText: string
    source: TextSelectionSource
    rect: DOMRect
  } | null>(null)

  // Message queue for sending messages while streaming
  const queue = useMessageQueueStore((s) => s.queues[subChatId] ?? EMPTY_QUEUE)
  const addToQueue = useMessageQueueStore((s) => s.addToQueue)
  const removeFromQueue = useMessageQueueStore((s) => s.removeFromQueue)
  const popItemFromQueue = useMessageQueueStore((s) => s.popItem)

  // Plan approval pending state (for tool approval loading)
  const [planApprovalPending, setPlanApprovalPending] = useState<
    Record<string, boolean>
  >({})

  // Track chat changes for rename trigger reset
  const chatRef = useRef<Chat<any> | null>(null)

  if (prevSubChatIdRef.current !== subChatId) {
    hasTriggeredRenameRef.current = false // Reset on sub-chat change
    prevSubChatIdRef.current = subChatId
  }
  chatRef.current = chat

  // Restore draft when subChatId changes (switching between sub-chats)
  const prevSubChatIdForDraftRef = useRef<string | null>(null)
  useEffect(() => {
    // Restore full draft (text + attachments + text contexts) for new sub-chat
    const savedDraft = parentChatId
      ? getSubChatDraftFull(parentChatId, subChatId)
      : null

    if (savedDraft) {
      // Restore text
      if (savedDraft.text) {
        editorRef.current?.setValue(savedDraft.text)
      } else {
        editorRef.current?.clear()
      }
      // Restore images
      if (savedDraft.images.length > 0) {
        setImagesFromDraft(savedDraft.images)
      } else {
        clearAll()
      }
      // Restore files
      if (savedDraft.files.length > 0) {
        setFilesFromDraft(savedDraft.files)
      }
      // Restore text contexts
      if (savedDraft.textContexts.length > 0) {
        setTextContextsFromDraft(savedDraft.textContexts)
      } else {
        clearTextContexts()
      }
    } else if (
      prevSubChatIdForDraftRef.current &&
      prevSubChatIdForDraftRef.current !== subChatId
    ) {
      // Clear everything when switching to a sub-chat with no draft
      editorRef.current?.clear()
      clearAll()
      clearTextContexts()
    }

    prevSubChatIdForDraftRef.current = subChatId
  }, [
    subChatId,
    parentChatId,
    setImagesFromDraft,
    setFilesFromDraft,
    setTextContextsFromDraft,
    clearAll,
    clearTextContexts,
  ])

  // Use subChatId as stable key to prevent HMR-induced duplicate resume requests
  // resume: !!streamId to reconnect to active streams (background streaming support)
  const { messages, sendMessage, status, stop, regenerate, setMessages, resumeStream } = useChat({
    id: subChatId,
    chat,
    resume: !!streamId,
    experimental_throttle: 50,  // Throttle updates to reduce re-renders during streaming
  })

  // Durable runs (S13): re-attach to a run that is still going after a server
  // reconnect / events resync, and surface a run the runtime recovered as
  // interrupted or uncertain. The transport's reconnectToStream does the work.
  const pendingLocalInitialTurn = messages.length === 1 &&
    agentChatStore.hasInitialMessageIntent(subChatId, messages[0]?.id)
  useRunResume({
    subChatId,
    status,
    streamId,
    // The explicit local first send owns its startup; other histories only resume.
    messagesCount: pendingLocalInitialTurn ? 0 : messages.length,
    // A background-job note after the owner's message is not an answer to it: the run still resumes
    lastMessageRole: pendingLocalInitialTurn ? undefined : messages.findLast((m) => !isServiceJobNote(m))?.role,
    resumeStream,
  })

  // Background turns run by the project orchestrator (task chats and
  // orchestrator auto-react) stream in the main process; mirror them here.
  useHeadlessRunSync({ subChatId, status, setMessages })

  // Refs for useChat functions to keep callbacks stable across renders
  const sendMessageRef = useRef(sendMessage)
  sendMessageRef.current = sendMessage
  const stopRef = useRef(stop)
  stopRef.current = stop

  const isStreaming = status === "streaming" || status === "submitted"

  // Ref for isStreaming to use in callbacks/effects that need fresh value
  // A newer transcript is downloading over the one shown: a reply now would be built on an outdated view.
  const transcriptDownloading = useTranscriptDownloading(subChatId)
  const transcriptDownloadingRef = useRef(transcriptDownloading)
  transcriptDownloadingRef.current = transcriptDownloading
  const isStreamingRef = useRef(isStreaming)
  isStreamingRef.current = isStreaming

  // Track compacting status from SDK
  const compactingSubChats = useAtomValue(compactingSubChatsAtom)
  const isCompacting = compactingSubChats.has(subChatId)

  // Desktop/fullscreen state for window drag region
  const isDesktop = useAtomValue(isDesktopAtom)
  const isFullscreen = useAtomValue(isFullscreenAtom)

  // Handler to trigger manual context compaction
  const handleCompact = useCallback(() => {
    if (isStreamingRef.current) return // Can't compact while streaming
    sendMessageRef.current({
      role: "user",
      parts: [{ type: "text", text: "/compact" }],
    })
  }, [])

  // «Продолжить» under an answer that stopped at the agent's step limit: the next message goes on with the work.
  useEffect(() => {
    const onContinue = (event: Event) => {
      const detail = (event as CustomEvent<{ subChatId?: string; handled?: boolean; resume?: boolean }>).detail
      // The same sub-chat can be open twice (the side dock next to the main chat): the first view that takes the click sends, the others stand down.
      if (!detail || detail.subChatId !== subChatId || detail.handled || isStreamingRef.current) return
      detail.handled = true
      sendMessageRef.current({
        role: "user",
        parts: [{ type: "text", text: translate(detail.resume ? "chatTools.usage.resumePrompt" : "chatTools.usage.stepLimitPrompt") }],
      })
    }
    window.addEventListener(CONTINUE_TURN_EVENT, onContinue)
    return () => window.removeEventListener(CONTINUE_TURN_EVENT, onContinue)
  }, [subChatId])

  // Handler to stop streaming - memoized to prevent ChatInputArea re-renders
  // `replacing`: a message takes the turn's place; without it this is the owner's Stop (the button calls it with its event).
  const stopTurn = useCallback(async (replacing: boolean) => {
    // Mark as manually aborted to prevent completion sound
    agentChatStore.setManuallyAborted(subChatId, true)
    await stopKeepingHelpers(subChatId, replacing, () => stopRef.current())
  }, [subChatId])
  const handleStop = useCallback(() => stopTurn(false), [stopTurn])

  // Wrapper for addTextContext that handles TextSelectionSource
  const addTextContext = useCallback((text: string, source: TextSelectionSource) => {
    if (source.type === "assistant-message") {
      addTextContextOriginal(text, source.messageId)
    } else if (source.type === "diff") {
      addDiffTextContext(text, source.filePath, source.lineNumber, source.lineType)
    } else if (source.type === "tool-edit") {
      // Tool edit selections are treated as code selections (similar to diff)
      addDiffTextContext(text, source.filePath)
    } else if (source.type === "plan") {
      // Plan selections are treated as code selections (similar to diff)
      addDiffTextContext(text, source.planPath)
    } else if (source.type === "file-viewer") {
      // File viewer selections are treated as code selections
      addDiffTextContext(text, source.filePath)
    }
  }, [addTextContextOriginal, addDiffTextContext])

  // Focus handler for text selection popover - focus chat input after adding to context
  const handleFocusInput = useCallback(() => {
    editorRef.current?.focus()
  }, [])

  // Listen for file-viewer "Add to Context" from the custom context menu
  useEffect(() => {
    if (!isActive) return

    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        text: string
        source: TextSelectionSource
      }
      if (detail.text && detail.source) {
        addTextContext(detail.text, detail.source)
        editorRef.current?.focus()
      }
    }
    window.addEventListener("file-viewer-add-to-context", handler)
    return () => window.removeEventListener("file-viewer-add-to-context", handler)
  }, [addTextContext, isActive])

  // Listen for file-tree "Add to Chat Context" — inserts file mention chip
  useEffect(() => {
    if (!isActive) return

    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        id: string
        label: string
        path: string
        repository: string
        type: string
      }
      if (detail.id && detail.label) {
        editorRef.current?.insertMention({
          id: detail.id,
          label: detail.label,
          path: detail.path,
          repository: detail.repository,
          type: detail.type as "file" | "folder",
        })
        editorRef.current?.focus()
      }
    }
    window.addEventListener("file-tree-mention", handler)
    return () => window.removeEventListener("file-tree-mention", handler)
  }, [isActive])

  // Handler for quick comment trigger from popover
  const handleQuickComment = useCallback((text: string, source: TextSelectionSource, rect: DOMRect) => {
    setQuickCommentState({ selectedText: text, source, rect })
  }, [])

  // Handler for quick comment submission
  const handleQuickCommentSubmit = useCallback((comment: string, selectedText: string, source: TextSelectionSource) => {
    // Format message with mention token + comment
    const preview = selectedText.slice(0, 50).replace(/[:\[\]]/g, "")
    const encodedText = utf8ToBase64(selectedText)

    let mentionToken: string
    if (source.type === "diff") {
      const lineNum = source.lineNumber || 0
      mentionToken = `@[${MENTION_PREFIXES.DIFF}${source.filePath}:${lineNum}:${preview}:${encodedText}]`
    } else if (source.type === "tool-edit") {
      // Tool edit is treated as code/diff context
      mentionToken = `@[${MENTION_PREFIXES.DIFF}${source.filePath}:0:${preview}:${encodedText}]`
    } else {
      mentionToken = `@[${MENTION_PREFIXES.QUOTE}${preview}:${encodedText}]`
    }

    const message = `${mentionToken} ${comment}`

    // If streaming, add to queue
    if (isStreamingRef.current) {
      const item = createQueueItem(generateQueueId(), message)
      addToQueue(subChatId, item)
      toast.success(translate("chat.view.replyQueued"), { description: translate("chat.view.replyQueuedHint") })
    } else {
      // Send directly
      sendMessageRef.current({
        role: "user",
        parts: [{ type: "text", text: message }],
      })
      toast.success(translate("chat.view.replySent"))
    }

    // Clear state and selection
    setQuickCommentState(null)
    window.getSelection()?.removeAllRanges()
  }, [addToQueue, subChatId])

  // Handler for quick comment cancel
  const handleQuickCommentCancel = useCallback(() => {
    setQuickCommentState(null)
  }, [])

  // Loading indicators (tabs, sidebar) derive from the Chat's status in
  // stores/sub-chat-status; unseen changes, sound notification, and sidebar
  // refresh are handled in the onFinish callback.

  // Watch for pending PR message and send it
  const [pendingPrMessage, setPendingPrMessage] = useAtom(pendingPrMessageAtom)

  useEffect(() => {
    if (pendingPrMessage?.subChatId === subChatId && !isStreaming) {
      // Clear the pending message immediately to prevent double-sending
      setPendingPrMessage(null)

      // Send the message to Claude
      sendMessage({
        role: "user",
        parts: [{ type: "text", text: pendingPrMessage.message }],
      })

      // Reset creating PR state after message is sent
      setIsCreatingPr(false)

      // Ensure the target sub-chat is focused after sending
      const store = useAgentSubChatStore.getState()
      store.addToOpenSubChats(subChatId)
      store.setActiveSubChat(subChatId)
    }
  }, [pendingPrMessage, isStreaming, sendMessage, setPendingPrMessage, setIsCreatingPr, subChatId])

  // Watch for pending Review message and send it
  const [pendingReviewMessage, setPendingReviewMessage] = useAtom(
    pendingReviewMessageAtom,
  )

  useEffect(() => {
    if (pendingReviewMessage?.subChatId === subChatId && !isStreaming) {
      // Clear the pending message immediately to prevent double-sending
      setPendingReviewMessage(null)

      // Send the message to Claude
      sendMessage({
        role: "user",
        parts: [{ type: "text", text: pendingReviewMessage.message }],
      })
    }
  }, [pendingReviewMessage, isStreaming, sendMessage, setPendingReviewMessage, subChatId])

  // Watch for pending conflict resolution message and send it
  const [pendingConflictMessage, setPendingConflictMessage] = useAtom(
    pendingConflictResolutionMessageAtom,
  )

  useEffect(() => {
    if (pendingConflictMessage?.subChatId === subChatId && !isStreaming) {
      // Clear the pending message immediately to prevent double-sending
      setPendingConflictMessage(null)

      // Send the message to Claude
      sendMessage({
        role: "user",
        parts: [{ type: "text", text: pendingConflictMessage.message }],
      })
    }
  }, [pendingConflictMessage, isStreaming, sendMessage, setPendingConflictMessage, subChatId])

  // Handle pending "Build plan" from sidebar (atom - effect is defined after handleApprovePlan)
  const [pendingBuildPlanSubChatId, setPendingBuildPlanSubChatId] = useAtom(
    pendingBuildPlanSubChatIdAtom,
  )

  // Pending user questions from AskUserQuestion tool
  const [pendingQuestionsMap, setPendingQuestionsMap] = useAtom(
    pendingUserQuestionsAtom,
  )
  // Get pending questions for this specific subChat
  const pendingQuestions = pendingQuestionsMap.get(subChatId) ?? null

  // Expired user questions (timed out but still answerable as normal messages)
  const [expiredQuestionsMap, setExpiredQuestionsMap] = useAtom(
    expiredUserQuestionsAtom,
  )
  const expiredQuestions = expiredQuestionsMap.get(subChatId) ?? null

  // Unified display questions: prefer pending (live), fall back to expired
  const displayQuestions = pendingQuestions ?? expiredQuestions
  const isQuestionExpired = !pendingQuestions && !!expiredQuestions

  // Track whether chat input has content (for custom text with questions)
  const [inputHasContent, setInputHasContent] = useState(false)

  // Memoize the last assistant message to avoid unnecessary recalculations
  const lastAssistantMessage = useMemo(
    () => messages.findLast(isEngineAnswer),
    [messages],
  )

  // Pre-compute token data for ChatInputArea to avoid passing unstable messages array.
  // Prefer the latest assistant metadata that actually includes token/context fields.
  // This keeps the indicator stable while a new assistant message is streaming.
  const messageTokenData = useContextTokenData(messages, provider, isStreaming)
  // The dock's «Сессия» shows the same numbers, and the engine's own breakdown when the last answer carried one
  usePublishSessionContext(subChatId, messages, provider, messageTokenData, isStreaming)

  // Track previous streaming state to detect stream stop
  const prevIsStreamingRef = useRef(isStreaming)
  // Track if we recently stopped streaming (to prevent sync effect from restoring)
  const recentlyStoppedStreamRef = useRef(false)

  // Clear pending questions when streaming is aborted
  // This effect runs when isStreaming transitions from true to false
  useEffect(() => {
    const wasStreaming = prevIsStreamingRef.current
    prevIsStreamingRef.current = isStreaming

    // Detect streaming stop transition
    if (wasStreaming && !isStreaming) {
      // Mark that we recently stopped streaming
      recentlyStoppedStreamRef.current = true
      // Clear the flag after a delay
      const flagTimeout = setTimeout(() => {
        recentlyStoppedStreamRef.current = false
      }, 500)

      // Streaming just stopped - if there's a pending question for this chat,
      // clear it after a brief delay (backend already handled the abort)
      if (pendingQuestions) {
        const timeout = setTimeout(() => {
          // Re-check if still showing the same question (might have been cleared by other means)
          setPendingQuestionsMap((current) => {
            if (current.has(subChatId)) {
              const newMap = new Map(current)
              newMap.delete(subChatId)
              return newMap
            }
            return current
          })
        }, 150) // Small delay to allow for race conditions with transport chunks
        return () => {
          clearTimeout(timeout)
          clearTimeout(flagTimeout)
        }
      }
      return () => clearTimeout(flagTimeout)
    }
  }, [isStreaming, subChatId, pendingQuestions, setPendingQuestionsMap])

  // Sync pending questions with messages state
  // This handles: 1) restoring on chat switch, 2) clearing when question is answered/timed out
  useEffect(() => {
    // Check if there's a pending AskUserQuestion in the last assistant message
    const pendingQuestionPart = lastAssistantMessage?.parts?.find(
      (part: any) =>
        part.type === "tool-AskUserQuestion" &&
        part.state !== "output-available" &&
        part.state !== "output-error" &&
        part.state !== "result" &&
        part.input?.questions,
    ) as any | undefined

    // Helper to clear pending question for this subChat
    const clearPendingQuestion = () => {
      setPendingQuestionsMap((current) => {
        if (current.has(subChatId)) {
          const newMap = new Map(current)
          newMap.delete(subChatId)
          return newMap
        }
        return current
      })
    }

    // If streaming and we already have a pending question for this chat, keep it
    // (transport will manage it via chunks)
    if (isStreaming && pendingQuestions) {
      // But if the question in messages is already answered, clear the atom
      if (!pendingQuestionPart) {
        // Check if the specific toolUseId is now answered
        const answeredPart = lastAssistantMessage?.parts?.find(
          (part: any) =>
            part.type === "tool-AskUserQuestion" &&
            part.toolCallId === pendingQuestions.toolUseId &&
            (part.state === "output-available" ||
              part.state === "output-error" ||
              part.state === "result"),
        )
        if (answeredPart) {
          clearPendingQuestion()
        }
      }
      return
    }

    // Not streaming - DON'T restore pending questions from messages
    // If stream is not active, the question is either:
    // 1. Already answered (state would be "output-available")
    // 2. Interrupted/aborted (should not show dialog)
    // 3. Timed out (should not show dialog)
    // We only show the question dialog during active streaming when
    // the backend is waiting for user response.
    if (pendingQuestionPart) {
      // Don't restore - if there's an existing pending question for this chat, clear it
      if (pendingQuestions) {
        clearPendingQuestion()
      }
    } else {
      // No pending question - clear if belongs to this sub-chat
      if (pendingQuestions) {
        clearPendingQuestion()
      }
    }
  }, [subChatId, lastAssistantMessage, isStreaming, pendingQuestions, setPendingQuestionsMap])

  // Helper to clear pending and expired questions for this subChat (used in callbacks)
  const clearPendingQuestionCallback = useCallback(() => {
    setPendingQuestionsMap((current) => {
      if (current.has(subChatId)) {
        const newMap = new Map(current)
        newMap.delete(subChatId)
        return newMap
      }
      return current
    })
    setExpiredQuestionsMap((current) => {
      if (current.has(subChatId)) {
        const newMap = new Map(current)
        newMap.delete(subChatId)
        return newMap
      }
      return current
    })
  }, [subChatId, setPendingQuestionsMap, setExpiredQuestionsMap])

  // Shared helpers for question answer handlers
  const formatAnswersAsText = useCallback(
    (answers: Record<string, string>): string =>
      Object.entries(answers)
        .map(([question, answer]) => `${question}: ${answer}`)
        .join("\n"),
    [],
  )

  const clearInputAndDraft = useCallback(() => {
    editorRef.current?.clear()
    if (parentChatId) {
      clearSubChatDraft(parentChatId, subChatId)
    }
  }, [parentChatId, subChatId])

  const sendUserMessage = useCallback(async (text: string) => {
    shouldAutoScrollRef.current = true
    await sendMessageRef.current({
      role: "user",
      parts: [{ type: "text", text }],
    })
  }, [])

  // Handle answering questions
  const handleQuestionsAnswer = useCallback(
    async (answers: Record<string, string>) => {
      if (!displayQuestions) return

      if (isQuestionExpired) {
        // Question timed out - send answers as a normal user message
        clearPendingQuestionCallback()
        await sendUserMessage(formatAnswersAsText(answers))
      } else {
        // Question is still live - use tool approval path
        await trpcClient.claude.respondToolApproval.mutate({
          toolUseId: displayQuestions.toolUseId,
          approved: true,
          updatedInput: { questions: displayQuestions.questions, answers },
        })
        clearPendingQuestionCallback()
      }
    },
    [displayQuestions, isQuestionExpired, clearPendingQuestionCallback, sendUserMessage, formatAnswersAsText],
  )

  // Handle skipping questions
  const handleQuestionsSkip = useCallback(async () => {
    if (!displayQuestions) return

    if (isQuestionExpired) {
      // Expired question - just clear the UI, no backend call needed
      clearPendingQuestionCallback()
      return
    }

    const toolUseId = displayQuestions.toolUseId

    // Clear UI immediately - don't wait for backend
    // This ensures dialog closes even if stream was already aborted
    clearPendingQuestionCallback()

    // Try to notify backend (may fail if already aborted - that's ok)
    try {
      await trpcClient.claude.respondToolApproval.mutate({
        toolUseId,
        approved: false,
        message: QUESTIONS_SKIPPED_MESSAGE,
      })
    } catch {
      // Stream likely already aborted - ignore
    }
  }, [displayQuestions, isQuestionExpired, clearPendingQuestionCallback])

  // Ref to prevent double submit of question answer
  const isSubmittingQuestionAnswerRef = useRef(false)

  // Handle answering questions with custom text from input (called on Enter in input)
  const handleSubmitWithQuestionAnswer = useCallback(
    async () => {
      if (!displayQuestions) return
      if (isSubmittingQuestionAnswerRef.current) return
      isSubmittingQuestionAnswerRef.current = true

      try {
        // 1. Get custom text from input
        const customText = editorRef.current?.getValue()?.trim() || ""
        if (!customText) {
          isSubmittingQuestionAnswerRef.current = false
          return
        }
        if (!(await confirmSend(editorRef.current, customText))) return

        // 2. Get already selected answers from question component
        const selectedAnswers = questionRef.current?.getAnswers() || {}
        const formattedAnswers: Record<string, string> = { ...selectedAnswers }

        // 3. Add custom text to the question on screen as "Other"
        const shownQuestion = questionRef.current?.getCurrentQuestion()
        const answeredQuestion =
          displayQuestions.questions.find((question) => question.question === shownQuestion) ??
          displayQuestions.questions[displayQuestions.questions.length - 1]
        if (answeredQuestion) {
          const existingAnswer = formattedAnswers[answeredQuestion.question]
          if (existingAnswer) {
            // Append to existing answer
            formattedAnswers[answeredQuestion.question] = `${existingAnswer}, Other: ${customText}`
          } else {
            formattedAnswers[answeredQuestion.question] = `Other: ${customText}`
          }
        }

        if (isQuestionExpired) {
          // Expired: send user's custom text as-is (don't format)
          clearPendingQuestionCallback()
          clearInputAndDraft()
          // await sendUserMessage(formatAnswersAsText(formattedAnswers))
          await sendUserMessage(customText)
        } else {
          // Live: use existing tool approval flow
          await trpcClient.claude.respondToolApproval.mutate({
            toolUseId: displayQuestions.toolUseId,
            approved: true,
            updatedInput: {
              questions: displayQuestions.questions,
              answers: formattedAnswers,
            },
          })
          clearPendingQuestionCallback()

          // Stop stream if currently streaming
          if (isStreamingRef.current) {
            agentChatStore.setManuallyAborted(subChatId, true)
            await stopKeepingHelpers(subChatId, true, () => stopRef.current())
            await new Promise((resolve) => setTimeout(resolve, 100))
          }

          clearInputAndDraft()
          await sendUserMessage(customText)
        }
      } finally {
        isSubmittingQuestionAnswerRef.current = false
      }
    },
    [displayQuestions, isQuestionExpired, clearPendingQuestionCallback, clearInputAndDraft, sendUserMessage, formatAnswersAsText, subChatId],
  )

  // Memoize the callback to prevent ChatInputArea re-renders
  // Only provide callback when there's a pending or expired question for this subChat
  const submitWithQuestionAnswerCallback = useMemo(
    () =>
      displayQuestions
        ? handleSubmitWithQuestionAnswer
        : undefined,
    [displayQuestions, handleSubmitWithQuestionAnswer],
  )

  // Watch for pending auth retry message (after successful OAuth flow)
  const [pendingAuthRetry, setPendingAuthRetry] = useAtom(
    pendingAuthRetryMessageAtom,
  )

  useEffect(() => {
    // Only retry when:
    // 1. There's a pending message
    // 2. readyToRetry is true (set by modal on OAuth success)
    // 3. We're in the correct chat
    // 4. Not currently streaming
    if (
      pendingAuthRetry &&
      pendingAuthRetry.readyToRetry &&
      pendingAuthRetry.subChatId === subChatId &&
      pendingAuthRetry.provider === provider &&
      !isStreaming
    ) {
      // Clear the pending message immediately to prevent double-sending
      setPendingAuthRetry(null)

      // Build message parts
      const parts: Array<
        { type: "text"; text: string } | { type: "data-image"; data: any }
      > = [{ type: "text", text: pendingAuthRetry.prompt }]

      // Add images if present
      if (pendingAuthRetry.images && pendingAuthRetry.images.length > 0) {
        for (const img of pendingAuthRetry.images) {
          parts.push({
            type: "data-image",
            data: {
              base64Data: img.base64Data,
              mediaType: img.mediaType,
              filename: img.filename,
            },
          })
        }
      }

      // Send the message to Claude
      sendMessage({
        role: "user",
        parts,
      })
    }
  }, [
    pendingAuthRetry,
    provider,
    isStreaming,
    sendMessage,
    setPendingAuthRetry,
    subChatId,
  ])

  const handlePlanApproval = useCallback(
    async (toolUseId: string, approved: boolean) => {
      if (!toolUseId) return
      setPlanApprovalPending((prev) => ({ ...prev, [toolUseId]: true }))
      try {
        await trpcClient.claude.respondToolApproval.mutate({
          toolUseId,
          approved,
        })
      } catch (error) {
        console.error("[plan-approval] Failed to respond:", error)
        toast.error(translate("chat.view.planApproveFailed"))
      } finally {
        setPlanApprovalPending((prev) => {
          const next = { ...prev }
          delete next[toolUseId]
          return next
        })
      }
    },
    [],
  )

  // Handle plan approval - sends "Build plan" message and switches to agent mode
  const handleApprovePlan = useCallback(() => {
    // Switch to agent mode BEFORE sending: the cache is patched synchronously
    // (the transport reads it) and persisted for the sidebar indicator.
    setSubChatMode("agent")

    // Enable auto-scroll and immediately scroll to bottom
    shouldAutoScrollRef.current = true
    scrollToBottom()

    // Send "Build plan" message (now in agent mode)
    sendMessageRef.current({
      role: "user",
      // i18n-ignore: prompt sent to the model
      parts: [{ type: "text", text: "Реализуй план" }],
    })
  }, [subChatId, setSubChatMode, scrollToBottom])

  // Handle pending "Build plan" from sidebar
  useEffect(() => {
    // Only trigger if this is the target sub-chat and we're active
    if (pendingBuildPlanSubChatId === subChatId && isActive) {
      setPendingBuildPlanSubChatId(null) // Clear immediately to prevent double-trigger
      handleApprovePlan()
    }
  }, [pendingBuildPlanSubChatId, subChatId, isActive, setPendingBuildPlanSubChatId, handleApprovePlan])

  // Detect PR URLs in assistant messages and store them
  // Initialize with existing PR URL to prevent duplicate toast on re-mount
  const detectedPrUrlRef = useRef<string | null>(existingPrUrl ?? null)

  useEffect(() => {
    // Only check after streaming ends
    if (isStreaming) return

    // Don't run until agentChat has loaded so we know the real existingPrUrl
    if (existingPrUrl === undefined) return

    // Sync ref when existingPrUrl loads (prevents re-detection on remount)
    if (existingPrUrl && !detectedPrUrlRef.current) {
      detectedPrUrlRef.current = existingPrUrl
    }

    // Look through messages for PR URLs
    for (const msg of messages) {
      if (msg.role !== "assistant") continue

      // Extract text content from message
      const textContent =
        msg.parts
          ?.filter((p: any) => p.type === "text")
          .map((p: any) => p.text)
          .join(" ") || ""

      // Match GitHub PR URL pattern
      const prUrlMatch = textContent.match(
        /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/,
      )

      if (prUrlMatch && prUrlMatch[0] !== detectedPrUrlRef.current) {
        const prUrl = prUrlMatch[0]
        const prNumber = parseInt(prUrlMatch[1], 10)

        // Store to prevent duplicate calls
        detectedPrUrlRef.current = prUrl

        // Update database
        trpcClient.chats.updatePrInfo
          .mutate({ chatId: parentChatId, prUrl, prNumber })
          .then(() => {
            // Invalidate the agentChat query to refetch with new PR info
            utils.chats.get.invalidate({ id: parentChatId })
          })

        break // Only process first PR URL found
      }
    }
  }, [messages, isStreaming, parentChatId, existingPrUrl])

  // Track plan Edit completions to trigger sidebar refetch
  const triggerPlanEditRefetch = useSetAtom(
    useMemo(() => planEditRefetchTriggerAtomFamily(subChatId), [subChatId])
  )
  const lastPlanEditCountRef = useRef(0)

  useEffect(() => {
    // Count completed plan Edits
    let completedPlanEdits = 0
    for (const msg of messages) {
      if (msg.role !== "assistant" || !(msg as any).parts) continue
      for (const part of (msg as any).parts as any[]) {
        if (
          part.type === "tool-Edit" &&
          part.state !== "input-streaming" &&
          part.state !== "pending" &&
          isPlanFile(part.input?.file_path || "")
        ) {
          completedPlanEdits++
        }
      }
    }

    // Trigger refetch if count increased (new Edit completed)
    if (completedPlanEdits > lastPlanEditCountRef.current) {
      lastPlanEditCountRef.current = completedPlanEdits
      triggerPlanEditRefetch()
    }
  }, [messages, triggerPlanEditRefetch])

  const { changedFiles: changedFilesForSubChat, recomputeChangedFiles } = useChangedFilesTracking(
    messages,
    subChatId,
    isStreaming,
    parentChatId,
    projectPath,
  )

  // Rollback handler - triggered from user message bubble
  // Finds the last assistant message BEFORE this user message, rolls back to it,
  // and inserts the user message text into the input for easy re-sending
  const handleRollback = useCallback(
    async (userMsg: (typeof messages)[0]) => {
      if (isRollingBack) {
        toast.error(translate("chat.view.rollbackBusy"))
        return
      }
      if (isStreaming) {
        toast.error(translate("chat.view.rollbackStreaming"))
        return
      }

      // Find the index of this user message
      const userMsgIndex = messages.findIndex((m) => m.id === userMsg.id)
      if (userMsgIndex === -1) {
        toast.error(translate("chat.view.rollbackNoMessage"))
        return
      }

      const sdkUuid = findRollbackTargetSdkUuidForUserIndex(
        userMsgIndex,
        messages.length,
        (index) => messages[index] as any,
      )

      if (!sdkUuid) {
        toast.error(translate("chat.view.rollbackNotAllowed"))
        return
      }

      // Extract raw text from user message (includes mention tokens)
      const rawText = userMsg.parts
        ?.filter((p: any) => p.type === "text")
        .map((p: any) => p.text)
        .join("\n") || ""

      // Parse mention tokens from text to restore text contexts, diff contexts, and pasted texts
      const restoredTextContexts: SelectedTextContext[] = []
      const restoredDiffTextContexts: DiffTextContext[] = []
      const restoredPastedTexts: PastedTextFile[] = []
      let cleanedText = rawText

      const mentionRegex = /@\[([^\]]+)\]/g
      let match: RegExpExecArray | null
      const mentionsToRemove: string[] = []

      while ((match = mentionRegex.exec(rawText)) !== null) {
        const id = match[1]

        if (id.startsWith("quote:")) {
          const content = id.slice("quote:".length)
          const sepIdx = content.indexOf(":")
          if (sepIdx !== -1) {
            const preview = content.slice(0, sepIdx)
            const encoded = content.slice(sepIdx + 1)
            let fullText = preview
            try { fullText = base64ToUtf8(encoded) } catch { /* use preview */ }
            restoredTextContexts.push({
              id: `tc_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
              text: fullText,
              sourceMessageId: "",
              preview: createTextPreview(fullText),
              createdAt: new Date(),
            })
          }
          mentionsToRemove.push(match[0])
        } else if (id.startsWith("diff:")) {
          const content = id.slice("diff:".length)
          const parts = content.split(":")
          if (parts.length >= 3) {
            const filePath = parts[0] || ""
            const lineNumber = parseInt(parts[1] || "0", 10) || undefined
            const preview = parts[2] || ""
            const encoded = parts.slice(3).join(":")
            let fullText = preview
            try { if (encoded) fullText = base64ToUtf8(encoded) } catch { /* use preview */ }
            restoredDiffTextContexts.push({
              id: `dtc_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
              text: fullText,
              filePath,
              lineNumber,
              preview: createTextPreview(fullText),
              createdAt: new Date(),
            })
          }
          mentionsToRemove.push(match[0])
        } else if (id.startsWith("pasted:")) {
          const content = id.slice("pasted:".length)
          const pipeIdx = content.lastIndexOf("|")
          if (pipeIdx !== -1) {
            const beforePipe = content.slice(0, pipeIdx)
            const filePath = content.slice(pipeIdx + 1)
            const colonIdx = beforePipe.indexOf(":")
            if (colonIdx !== -1) {
              const size = parseInt(beforePipe.slice(0, colonIdx) || "0", 10)
              const preview = beforePipe.slice(colonIdx + 1)
              restoredPastedTexts.push({
                id: `pasted_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
                filePath,
                filename: filePath.split("/").pop() || "pasted.txt",
                size,
                preview,
                createdAt: new Date(),
              })
            }
          }
          mentionsToRemove.push(match[0])
        }
      }

      // Remove mention tokens from text to get clean user text
      for (const mentionStr of mentionsToRemove) {
        cleanedText = cleanedText.replace(mentionStr, "")
      }
      cleanedText = cleanedText
        .split("\n")
        .map((line: string) => line.trim())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim()

      // Extract images from user message for restoring into input
      // A picture the server moved to the asset store has no inline payload: fetch it to re-send it.
      const userMsgImages: UploadedImage[] = await Promise.all(
        (userMsg.parts || [])
          .filter((p: any) => p.type === "data-image" && p.data)
          .map(async (p: any) => ({
            id: crypto.randomUUID(),
            filename: p.data.filename || "image",
            url: p.data.url || storedImageUrl(p.data),
            base64Data: (await readStoredImageBase64(p.data)) ?? undefined,
            mediaType: p.data.mediaType,
            isLoading: false,
          })),
      )

      setIsRollingBack(true)

      try {
        // Single call handles both message truncation and git rollback
        const result = await trpcClient.chats.rollbackToMessage.mutate({
          subChatId,
          sdkMessageUuid: sdkUuid,
        })

        if (!result.success) {
          toast.error(translate("chat.view.rollbackFailedWith", { error: result.error }))
          setIsRollingBack(false)
          return
        }

        // Update local state with truncated messages from server
        setMessages(result.messages)
        // The server's truncated transcript is the whole transcript now (a paged entry has no earlier page any more).
        noteFullTranscript({ subChatId, messages: result.messages })
        recomputeChangedFiles(result.messages)
        refreshDiff?.()

        // Restore all user message content into input
        if (cleanedText) {
          editorRef.current?.setValue(cleanedText)
        }
        if (userMsgImages.length > 0) {
          setImagesFromDraft(userMsgImages)
        }
        if (restoredTextContexts.length > 0) {
          setTextContextsFromDraft(restoredTextContexts)
        }
        if (restoredDiffTextContexts.length > 0) {
          setDiffTextContextsFromDraft(restoredDiffTextContexts)
        }
        if (restoredPastedTexts.length > 0) {
          setPastedTextsFromDraft(restoredPastedTexts)
        }
        editorRef.current?.focus()
      } catch (error) {
        console.error("[handleRollback] Error:", error)
        toast.error(translate("chat.view.rollbackFailed"))
      } finally {
        setIsRollingBack(false)
      }
    },
    [
      isRollingBack,
      isStreaming,
      messages,
      setMessages,
      subChatId,
      recomputeChangedFiles,
      refreshDiff,
      setImagesFromDraft,
      setTextContextsFromDraft,
      setDiffTextContextsFromDraft,
      setPastedTextsFromDraft,
    ],
  )

  // Fork handler - creates a new sub-chat with messages up to this point
  // Preserves SDK session context by copying .jsonl session files
  const isForkingRef = useRef(false)
  // Keep a ref to messages so the fork callback always has the latest
  // without adding `messages` to the dependency array (which would cause
  // frequent re-creations during streaming)
  const messagesForForkRef = useRef(messages)
  messagesForForkRef.current = messages
  // The owner deleted, hid or cleared messages (chat-history-client): the same change on this view's messages.
  useEffect(() => onChatHistoryEvent(subChatId, (event) => {
    if (event.kind === "patch") {
      const next = applyHistoryPatch(messagesForForkRef.current, event.patch)
      setMessages(next)
      notePatchedTranscript({ subChatId, messages: next, revision: event.patch.revision })
      recomputeChangedFiles(next)
      return
    }
    // An undo put messages back at their places: load the transcript again.
    void trpcClient.chats.getSubChatMessages.query({ subChatId }).then((row) => {
      if (!row?.messages) return
      const loaded = normalizeSubChatMessages(JSON.parse(row.messages), subChatId)
      setMessages(loaded as typeof messages)
      noteFullTranscript({ subChatId, messages: loaded, revision: row.revision })
      recomputeChangedFiles(loaded as typeof messages)
    }).catch(() => undefined)
  }), [subChatId, setMessages, recomputeChangedFiles])
  const handleForkFromMessage = useCallback(
    async (messageId: string) => {
      if (isStreaming || isForkingRef.current) return
      isForkingRef.current = true

      try {
        // Pass messageIndex as fallback: AI SDK generates its own message IDs
        // which differ from the server-generated IDs stored in the DB.
        // The index lets the server find the correct cutoff even when IDs don't match.
        // The index is read against the whole transcript: a paged view starts at `start`, not at 0.
        const windowIndex = messagesForForkRef.current.findIndex(m => m.id === messageId)
        const messageIndex = windowIndex === -1 ? -1 : windowIndex + windowOffset(subChatId, messagesForForkRef.current[0]?.id)
        const result = await trpcClient.chats.forkSubChat.mutate({
          subChatId,
          messageId,
          ...(messageIndex !== -1 && { messageIndex }),
        })

        const newSubChat = result.subChat
        const newMode = (newSubChat.mode as "plan" | "agent") || "agent"

        // Invalidate + await ensures agentSubChats has the fork before we switch tabs
        await utils.chats.get.invalidate({ id: parentChatId })

        // The refetch normally brings the fork; keep a row in the cache either way
        // so the new tab has its name and mode immediately.
        const store = useAgentSubChatStore.getState()
        insertSubChatRow(
          parentChatId,
          placeholderSubChatRow({ id: newSubChat.id, chatId: parentChatId, name: newSubChat.name || translate("chat.view.fork"), mode: newMode }),
        )
        // Inherit model preferences from source sub-chat for deterministic behavior.
        appStore.set(
          subChatModelIdAtomFamily(newSubChat.id),
          appStore.get(subChatModelIdAtomFamily(subChatId)),
        )
        appStore.set(
          subChatCodexModelIdAtomFamily(newSubChat.id),
          appStore.get(subChatCodexModelIdAtomFamily(subChatId)),
        )
        appStore.set(
          subChatCodexThinkingAtomFamily(newSubChat.id),
          appStore.get(subChatCodexThinkingAtomFamily(subChatId)),
        )

        // Open the forked sub-chat tab and switch to it
        store.addToOpenSubChats(newSubChat.id)
        store.setActiveSubChat(newSubChat.id)
      } catch (error) {
        console.error("[handleForkFromMessage] Error:", error)
        toast.error(translate("chat.view.forkFailed"))
      } finally {
        isForkingRef.current = false
      }
    },
    [isStreaming, subChatId, parentChatId, utils],
  )

  // Sync local isRollingBack state to global atom (prevents multiple rollbacks across chats)
  const setIsRollingBackAtom = useSetAtom(isRollingBackAtom)
  useEffect(() => {
    setIsRollingBackAtom(isRollingBack)
  }, [isRollingBack, setIsRollingBackAtom])

  // ESC, Ctrl+C and Cmd+Shift+Backspace handler for stopping stream
  useEffect(() => {
    // Skip keyboard handlers for inactive tabs (keep-alive)
    if (!isActive) return

    const handleKeyDown = async (e: KeyboardEvent) => {
      let shouldStop = false
      let shouldSkipQuestions = false

      // Check for Escape key without modifiers (works even from input fields, like terminal Ctrl+C)
      // Ignore if Cmd/Ctrl is pressed (reserved for Cmd+Esc to focus input)
      // Rule 12: only with the focus in the chat (or on the page); a dock, the projects list and the titlebar keep
      // their Esc, and an Esc already taken (a maximized dock coming back) never stops the stream
      if (
        e.key === "Escape" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !e.altKey &&
        isStreaming &&
        !e.defaultPrevented &&
        isChatEscapeTarget(e.target)
      ) {
        const target = e.target as HTMLElement

        // Allow ESC to propagate if it originated from a modal/dialog/dropdown
        const isInsideOverlay = target.closest(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [data-state="open"]',
        )

        // Also check if any dialog/modal is open anywhere in the document (not just at event target)
        // This prevents stopping stream when settings dialog is open but not focused
        const hasOpenDialog = document.querySelector(
          '[role="dialog"][aria-modal="true"], [data-modal="agents-settings"]',
        )

        if (!isInsideOverlay && !hasOpenDialog) {
          // If there are pending/expired questions for this chat, skip/dismiss them instead of stopping stream
          if (displayQuestions) {
            shouldSkipQuestions = true
          } else {
            shouldStop = true
          }
        }
      }

      // Check for Ctrl+C (only Ctrl, not Cmd on Mac)
      if (e.ctrlKey && !e.metaKey && e.code === "KeyC") {
        if (!isStreaming) return

        const selection = window.getSelection()
        const hasSelection = selection && selection.toString().length > 0

        // If there's a text selection, let browser handle copy
        if (hasSelection) return

        shouldStop = true
      }

      // Check for Cmd+Shift+Backspace (Mac) or Ctrl+Shift+Backspace (Windows/Linux)
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        e.key === "Backspace" &&
        isStreaming
      ) {
        shouldStop = true
      }

      if (shouldSkipQuestions) {
        e.preventDefault()
        await handleQuestionsSkip()
      } else if (shouldStop) {
        e.preventDefault()
        // Mark as manually aborted to prevent completion sound
        agentChatStore.setManuallyAborted(subChatId, true)
        await stopKeepingHelpers(subChatId, false, () => stop())
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [isActive, isStreaming, stop, subChatId, displayQuestions, handleQuestionsSkip])

  // Keyboard shortcut: Enter to focus input when not already focused
  useFocusInputOnEnter(editorRef, isActive)

  // Phone: a message typed on Главная is sent as soon as the Gora chat can take it. The atom is watched (the hub chat stays
  // mounted under the tab roots) and the text is consumed only once the editor handle exists.
  const handleSendRef = useRef<() => Promise<void>>(async () => {})
  usePhoneHubPromptSend({ enabled: hubMode && isActive, getEditor: () => editorRef.current, send: () => handleSendRef.current() })

  // Keyboard shortcut: Cmd+Esc to toggle focus/blur (without stopping generation)
  useToggleFocusOnCmdEsc(editorRef, isActive)

  // Only a successful new-chat ACK in this window authorizes the initial send.
  // Hydrated/reopened single-user histories are viewers, even without a pointer.
  useEffect(() => {
    if (startInitialChatTurn(subChatId, { messages, status, regenerate }, streamId)) {
      // Trigger rename for pre-populated initial message (from createAgentChat)
      if (!hasTriggeredRenameRef.current && isFirstSubChat) {
        const firstMsg = messages[0]
        if (firstMsg?.role === "user") {
          const textPart = firstMsg.parts?.find((p: any) => p.type === "text")
          if (textPart && "text" in textPart) {
            hasTriggeredRenameRef.current = true
            onAutoRename(textPart.text, subChatId)
          }
        }
      }
    }
  }, [
    status,
    messages,
    regenerate,
    isFirstSubChat,
    onAutoRename,
    streamId,
    subChatId,
  ])

  // Initialize scroll position on mount or tab re-activation.
  // Strategy: restore saved position if user was scrolled up, otherwise scroll to bottom.
  // Uses ResizeObserver on content wrapper to catch ALL height changes (markdown rendering,
  // syntax highlighting, image loading, content-visibility reflows) — not just childList mutations.
  useLayoutEffect(() => {
    // Skip if not active (keep-alive: hidden tabs don't need scroll init)
    if (!isVisiblePane) return

    const container = chatContainerRef.current
    if (!container) return

    scrollInitializedRef.current = false
    isInitializingScrollRef.current = true

    // Check for saved scroll position from tab switch
    const savedPosition = scrollPositionCache.get(subChatId)

    if (savedPosition && !savedPosition.wasAtBottom) {
      // User was scrolled up — restore their position relative to content bottom.
      // Content may have changed height since we saved, so we offset from the bottom:
      const savedOffset = savedPosition.scrollHeight - savedPosition.scrollTop
      container.scrollTop = Math.max(0, container.scrollHeight - savedOffset)
      shouldAutoScrollRef.current = false
    } else {
      // No saved position or user was at bottom — scroll to bottom
      container.scrollTop = container.scrollHeight
      shouldAutoScrollRef.current = true
    }

    // Mark as initialized IMMEDIATELY
    scrollInitializedRef.current = true
    isInitializingScrollRef.current = false

    // ResizeObserver on content wrapper to detect any height change
    // (markdown rendering, syntax highlighting, image loads, content-visibility reflows, etc.)
    // This is more reliable than MutationObserver which only catches childList changes.
    const contentWrapper = contentWrapperRef.current
    let lastContentHeight = contentWrapper?.getBoundingClientRect().height ?? 0
    // Track the previous scrollHeight so we can adjust restored positions proportionally
    let prevScrollHeight = container.scrollHeight

    const resizeObserver = new ResizeObserver(() => {
      // Skip if not active (keep-alive: don't scroll hidden tabs)
      if (!isVisiblePaneRef.current) return

      const newContentHeight = contentWrapper?.getBoundingClientRect().height ?? 0
      if (newContentHeight === lastContentHeight) return
      lastContentHeight = newContentHeight

      // Following: glide to the new bottom. Scrolled up: the browser's scroll anchoring keeps what the
      // reader looks at in place when content above changes.
      if (shouldAutoScrollRef.current) followBottom()
      prevScrollHeight = container.scrollHeight
    })

    if (contentWrapper) {
      resizeObserver.observe(contentWrapper)
    }

    return () => {
      resizeObserver.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subChatId, isVisiblePane])

  // Attach scroll listener (separate effect)
  useEffect(() => {
    const container = chatContainerRef.current
    if (!container) return

    const mark = () => { userScrollUntilRef.current = performance.now() + 400 }
    const onWheel = (event: WheelEvent) => {
      mark()
      // Scrolling up with the wheel stops following at once, even mid-glide
      if (event.deltaY < 0 && shouldAutoScrollRef.current) {
        shouldAutoScrollRef.current = false
        if (followFrameRef.current !== null) { cancelAnimationFrame(followFrameRef.current); followFrameRef.current = null }
      }
    }
    const onKey = (event: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) mark()
    }
    // The scrollbar: a press keeps counting as the reader's until release
    let dragging = false
    const onPointerDown = () => { dragging = true; mark() }
    const onPointerMove = () => { if (dragging) mark() }
    const onPointerUp = () => { if (dragging) { dragging = false; mark() } }
    container.addEventListener("scroll", handleScroll, { passive: true })
    container.addEventListener("wheel", onWheel, { passive: true })
    container.addEventListener("touchmove", mark, { passive: true })
    container.addEventListener("keydown", onKey)
    container.addEventListener("pointerdown", onPointerDown)
    window.addEventListener("pointermove", onPointerMove, { passive: true })
    window.addEventListener("pointerup", onPointerUp)
    return () => {
      container.removeEventListener("scroll", handleScroll)
      container.removeEventListener("wheel", onWheel)
      container.removeEventListener("touchmove", mark)
      container.removeEventListener("keydown", onKey)
      container.removeEventListener("pointerdown", onPointerDown)
      window.removeEventListener("pointermove", onPointerMove)
      window.removeEventListener("pointerup", onPointerUp)
    }
  }, [handleScroll])

  // Auto scroll to bottom when messages change during streaming
  // Only kicks in after content fills the viewport (overflow behavior)
  useEffect(() => {
    // Skip if not active (keep-alive: don't scroll hidden tabs)
    if (!isVisiblePane) return
    // Skip if scroll not yet initialized
    if (!scrollInitializedRef.current) return

    // Auto-scroll during streaming if user hasn't scrolled up
    if (shouldAutoScrollRef.current && status === "streaming") followBottom()
  }, [isVisiblePane, messages, status, subChatId, followBottom])

  // Scroll to bottom when QueueProcessor auto-sends a queued message.
  // QueueProcessor runs globally and can't access scroll refs, so it
  // signals via a store trigger that we subscribe to here.
  useEffect(() => {
    const unsub = useMessageQueueStore.subscribe(
      (state) => state.queueSentTriggers[subChatId] || 0,
      (trigger) => {
        if (trigger === 0) return
        if (!isVisiblePaneRef.current) return
        shouldAutoScrollRef.current = true
        scrollToBottom()
      },
    )
    return unsub
  }, [subChatId, scrollToBottom])

  // Auto-focus input when switching to this chat (any sub-chat change)
  useEffect(() => {
    // Skip if not active (keep-alive: don't focus hidden tabs)
    if (!isActive) return

    // Use requestAnimationFrame to ensure DOM is ready after render
    requestAnimationFrame(() => {
      // Skip if sidebar keyboard navigation is active (user is arrowing through sidebar items)
      if (appStore.get(suppressInputFocusAtom)) {
        appStore.set(suppressInputFocusAtom, false)
        return
      }
      editorRef.current?.focus()
    })
  }, [isActive, subChatId])

  // Refs for handleSend to avoid recreating callback on every messages change
  const messagesLengthRef = useRef(messages.length)
  messagesLengthRef.current = messages.length
  const imagesRef = useRef(images)
  imagesRef.current = images
  const filesRef = useRef(files)
  filesRef.current = files

  const handleSend = useCallback(async () => {
    // Clear any expired questions when user sends a new message
    setExpiredQuestionsMap((current) => {
      if (current.has(subChatId)) {
        const newMap = new Map(current)
        newMap.delete(subChatId)
        return newMap
      }
      return current
    })

    // Get value from uncontrolled editor
    const inputValue = editorRef.current?.getValue() || ""
    const hasText = inputValue.trim().length > 0
    const currentImages = imagesRef.current
    const currentFiles = filesRef.current
    const currentTextContexts = textContextsRef.current
    const currentDiffTextContexts = diffTextContextsRef.current
    const currentPastedTexts = pastedTextsRef.current
    const hasImages =
      currentImages.filter((img) => !img.isLoading && img.url).length > 0
    const hasTextContexts = currentTextContexts.length > 0
    const hasDiffTextContexts = currentDiffTextContexts.length > 0
    const hasPastedTexts = currentPastedTexts.length > 0

    if (!hasText && !hasImages && !hasTextContexts && !hasDiffTextContexts && !hasPastedTexts) return
    if (transcriptDownloadingRef.current) {
      toast.message(translate("chat.open.updatingBeforeSend"))
      return
    }
    // A file still uploading, or a pasted API key (lib/send-guard.ts): the message stays in the editor.
    if (!(await confirmSend(editorRef.current, inputValue))) return
    rippleChatBackdrop()

    const text = inputValue.trim()

    // Expand custom slash commands with arguments (e.g. "/Apex my argument")
    // This mirrors the logic in new-chat-form.tsx
    let finalText = text
    const slashMatch = text.match(/^\/(\S+)\s*(.*)$/s)
    if (slashMatch) {
      const [, commandName, args] = slashMatch
      const builtinNames = new Set(
        BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.name),
      )
      if (!builtinNames.has(commandName)) {
        try {
          const commands = await trpcClient.commands.list.query({
            projectPath,
          })
          const cmd = commands.find(
            (c) => c.name.toLowerCase() === commandName.toLowerCase(),
          )
          if (cmd) {
            const { content } = await trpcClient.commands.getContent.query({
              path: cmd.path,
            })
            finalText = content.replace(/\$ARGUMENTS/g, args.trim())
          }
        } catch (error) {
          console.error("Failed to expand custom slash command:", error)
        }
      }
    }

    // If streaming, add to queue instead of sending directly
    if (isStreamingRef.current) {
      const queuedImages = currentImages
        .filter((img) => !img.isLoading && img.url)
        .map(toQueuedImage)
      const queuedFiles = currentFiles
        .filter((f) => !f.isLoading && f.url)
        .map(toQueuedFile)
      const queuedTextContexts = currentTextContexts.map(toQueuedTextContext)
      const queuedDiffTextContexts = currentDiffTextContexts.map(toQueuedDiffTextContext)
      const queuedPastedTexts = currentPastedTexts.map(toQueuedPastedText)

      const queued = createQueueItem(
        generateQueueId(),
        inputValue.trim(),
        queuedImages.length > 0 ? queuedImages : undefined,
        queuedFiles.length > 0 ? queuedFiles : undefined,
        queuedTextContexts.length > 0 ? queuedTextContexts : undefined,
        queuedDiffTextContexts.length > 0 ? queuedDiffTextContexts : undefined,
        queuedPastedTexts.length > 0 ? queuedPastedTexts : undefined,
      )
      // The command and the dropped files go with the message: the composer forgets both once it is queued.
      addToQueue(subChatId, {
        ...queued,
        ...(finalText !== text ? { expandedText: finalText } : {}),
        ...(fileContentsRef.current.size > 0 ? { fileContents: toFileContentParts(fileContentsRef.current) } : {}),
      })
      clearFileContents()

      // Clear input and attachments
      editorRef.current?.clear()
      if (parentChatId) {
        clearSubChatDraft(parentChatId, subChatId)
      }
      clearAll()
      clearTextContexts()
      clearDiffTextContexts()
      clearPastedTexts()
      return
    }

    // Auto-restore archived workspace when sending a message
    if (isArchived && onRestoreWorkspace) {
      onRestoreWorkspace()
    }

    // Clear editor and draft from localStorage
    editorRef.current?.clear()
    if (parentChatId) {
      clearSubChatDraft(parentChatId, subChatId)
    }

    // Trigger auto-rename on first message in a new sub-chat
    if (messagesLengthRef.current === 0 && !hasTriggeredRenameRef.current) {
      hasTriggeredRenameRef.current = true
      onAutoRename(finalText || translate("chat.view.image"), subChatId)
    }

    // Build message parts: images first, then files, then text
    // Include base64Data for API transmission
    const parts: any[] = [
      ...currentImages
        .filter((img) => !img.isLoading && img.url)
        .map((img) => ({
          type: "data-image" as const,
          data: {
            url: img.url,
            mediaType: img.mediaType,
            filename: img.filename,
            base64Data: img.base64Data, // Include base64 data for Claude API
          },
        })),
      ...toDataFileParts(currentFiles),
    ]

    // Add text contexts as mention tokens
    let mentionPrefix = ""

    if (currentTextContexts.length > 0 || currentDiffTextContexts.length > 0 || currentPastedTexts.length > 0) {
      const quoteMentions = currentTextContexts.map((tc) => {
        const preview = tc.preview.replace(/[:\[\]]/g, "") // Sanitize preview
        const encodedText = utf8ToBase64(tc.text) // Base64 encode full text
        return `@[${MENTION_PREFIXES.QUOTE}${preview}:${encodedText}]`
      })

      const diffMentions = currentDiffTextContexts.map((dtc) => {
        const preview = dtc.preview.replace(/[:\[\]]/g, "") // Sanitize preview
        const encodedText = utf8ToBase64(dtc.text) // Base64 encode full text
        const lineNum = dtc.lineNumber || 0
        return `@[${MENTION_PREFIXES.DIFF}${dtc.filePath}:${lineNum}:${preview}:${encodedText}]`
      })

      // Add pasted text / chat history as mentions (format: prefix:size:preview|filepath)
      // Using | as separator since filepath can contain colons
      const pastedTextMentions = currentPastedTexts.map((pt) => {
        const sanitizedPreview = pt.preview.replace(/[:\[\]|]/g, "")
        const prefix = pt.kind === "chatHistory" ? MENTION_PREFIXES.CHAT_HISTORY : MENTION_PREFIXES.PASTED
        return `@[${prefix}${pt.size}:${sanitizedPreview}|${pt.filePath}]`
      })

      mentionPrefix = [...quoteMentions, ...diffMentions, ...pastedTextMentions].join(" ") + " "
    }

    if (finalText || mentionPrefix) {
      parts.push({ type: "text", text: mentionPrefix + (finalText || "") })
    }

    // Add cached file contents as hidden parts (sent to agent but not displayed in UI)
    // These are from dropped text files - content is embedded so agent sees it immediately
    parts.push(...toFileContentParts(fileContentsRef.current))

    clearAll()
    clearTextContexts()
    clearDiffTextContexts()
    clearPastedTexts()
    clearFileContents()

    // Optimistic update for chats.list to update sidebar immediately
    const queryClient = getQueryClient()
    if (queryClient) {
      const now = new Date()
      const queries = queryClient.getQueryCache().getAll()
      const chatsListQuery = queries.find(q =>
        Array.isArray(q.queryKey) &&
        Array.isArray(q.queryKey[0]) &&
        q.queryKey[0][0] === 'chats' &&
        q.queryKey[0][1] === 'list'
      )
      if (chatsListQuery) {
        queryClient.setQueryData(chatsListQuery.queryKey, (old: any[] | undefined) => {
          if (!old) return old
          // Update the timestamp and sort by updatedAt descending
          const updated = old.map((c: any) =>
            c.id === parentChatId ? { ...c, updatedAt: now } : c,
          )
          return updated.sort(
            (a: any, b: any) =>
              new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
          )
        })
      }
    }

    // Optimistically update sub-chat timestamp to move it to top
    bumpSubChatTimestamp(parentChatId, subChatId)

    // Enable auto-scroll and immediately scroll to bottom
    shouldAutoScrollRef.current = true
    scrollToBottom()

    await sendMessageRef.current({ role: "user", parts })
  }, [
    isArchived,
    onRestoreWorkspace,
    parentChatId,
    subChatId,
    onAutoRename,
    clearAll,
    clearTextContexts,
    clearPastedTexts,
    addToQueue,
    setExpiredQuestionsMap,
  ])
  handleSendRef.current = handleSend

  // Queue handlers for sending queued messages
  const handleSendFromQueue = useCallback(async (itemId: string) => {
    const item = popItemFromQueue(subChatId, itemId)
    if (!item) return

    try {
      // Stop current stream if streaming and wait for status to become ready.
      // The server-side save block preserves sessionId on abort, so the next
      // message can resume the session with full conversation context.
      if (isStreamingRef.current) {
        await stopTurn(true)
        await waitForStreamingReady(subChatId)
      }

      // Build message parts from queued item
      const parts: any[] = [
        ...(item.images || []).map((img) => ({
          type: "data-image" as const,
          data: {
            url: img.url,
            mediaType: img.mediaType,
            filename: img.filename,
            base64Data: img.base64Data,
          },
        })),
        ...toDataFileParts(item.files || []),
      ]

      // Add text contexts as mention tokens
      let mentionPrefix = ""
      if (item.textContexts && item.textContexts.length > 0) {
        const quoteMentions = item.textContexts.map((tc) => {
          const preview = tc.text.slice(0, 50).replace(/[:\[\]]/g, "") // Create and sanitize preview
          const encodedText = utf8ToBase64(tc.text) // Base64 encode full text
          return `@[${MENTION_PREFIXES.QUOTE}${preview}:${encodedText}]`
        })
        mentionPrefix = quoteMentions.join(" ") + " "
      }

      // Add diff text contexts as mention tokens
      if (item.diffTextContexts && item.diffTextContexts.length > 0) {
        const diffMentions = item.diffTextContexts.map((dtc) => {
          const preview = dtc.text.slice(0, 50).replace(/[:\[\]]/g, "") // Create and sanitize preview
          const encodedText = utf8ToBase64(dtc.text) // Base64 encode full text
          const lineNum = dtc.lineNumber || 0
          return `@[${MENTION_PREFIXES.DIFF}${dtc.filePath}:${lineNum}:${preview}:${encodedText}]`
        })
        mentionPrefix += diffMentions.join(" ") + " "
      }

      // Add pasted text / chat history as mentions
      if (item.pastedTexts && item.pastedTexts.length > 0) {
        const pastedMentions = item.pastedTexts.map((pt) => {
          const sanitizedPreview = pt.preview.replace(/[:\[\]|]/g, "")
          const prefix = pt.kind === "chatHistory" ? MENTION_PREFIXES.CHAT_HISTORY : MENTION_PREFIXES.PASTED
          return `@[${prefix}${pt.size}:${sanitizedPreview}|${pt.filePath}]`
        })
        mentionPrefix += pastedMentions.join(" ") + " "
      }

      if (item.message || mentionPrefix) {
        parts.push({ type: "text", text: mentionPrefix + (item.expandedText ?? item.message ?? "") })
      }
      parts.push(...(item.fileContents ?? []))

      // Update timestamps
      bumpSubChatTimestamp(parentChatId, subChatId)

      // Enable auto-scroll and immediately scroll to bottom
      shouldAutoScrollRef.current = true
      scrollToBottom()

      await sendMessageRef.current({ role: "user", parts })
    } catch (error) {
      console.error("[handleSendFromQueue] Error sending queued message:", error)
      // Requeue the item at the front so it isn't lost
      useMessageQueueStore.getState().prependItem(subChatId, item)
    }
  }, [subChatId, popItemFromQueue, stopTurn])

  const handleRemoveFromQueue = useCallback((itemId: string) => {
    removeFromQueue(subChatId, itemId)
  }, [subChatId, removeFromQueue])

  // Force send - stop stream and send immediately, bypassing queue (Opt+Enter)
  const handleForceSend = useCallback(async () => {
    // Get value from uncontrolled editor
    const inputValue = editorRef.current?.getValue() || ""
    const hasText = inputValue.trim().length > 0
    const currentImages = imagesRef.current
    const currentFiles = filesRef.current
    const hasImages =
      currentImages.filter((img) => !img.isLoading && img.url).length > 0

    if (!hasText && !hasImages) return
    if (!(await confirmSend(editorRef.current, inputValue))) return

    // Stop current stream if streaming and wait for status to become ready.
    // The server-side save block sets sessionId=null on abort, so the next
    // message starts fresh without needing an explicit cancel mutation.
    if (isStreamingRef.current) {
      await stopTurn(true)
      await waitForStreamingReady(subChatId)
    }

    // Auto-restore archived workspace when sending a message
    if (isArchived && onRestoreWorkspace) {
      onRestoreWorkspace()
    }

    const text = inputValue.trim()

    // Expand custom slash commands with arguments (e.g. "/Apex my argument")
    let finalText = text
    const slashMatch = text.match(/^\/(\S+)\s*(.*)$/s)
    if (slashMatch) {
      const [, commandName, args] = slashMatch
      const builtinNames = new Set(
        BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.name),
      )
      if (!builtinNames.has(commandName)) {
        try {
          const commands = await trpcClient.commands.list.query({
            projectPath,
          })
          const cmd = commands.find(
            (c) => c.name.toLowerCase() === commandName.toLowerCase(),
          )
          if (cmd) {
            const { content } = await trpcClient.commands.getContent.query({
              path: cmd.path,
            })
            finalText = content.replace(/\$ARGUMENTS/g, args.trim())
          }
        } catch (error) {
          console.error("Failed to expand custom slash command:", error)
        }
      }
    }

    // Clear editor and draft from localStorage
    editorRef.current?.clear()
    if (parentChatId) {
      clearSubChatDraft(parentChatId, subChatId)
    }

    // Build message parts
    const parts: any[] = [
      ...currentImages
        .filter((img) => !img.isLoading && img.url)
        .map((img) => ({
          type: "data-image" as const,
          data: {
            url: img.url,
            mediaType: img.mediaType,
            filename: img.filename,
            base64Data: img.base64Data,
          },
        })),
      ...toDataFileParts(currentFiles),
    ]

    if (finalText) {
      parts.push({ type: "text", text: finalText })
    }
    parts.push(...toFileContentParts(fileContentsRef.current))

    // Clear attachments
    clearAll()
    clearFileContents()

    // Update timestamps
    bumpSubChatTimestamp(parentChatId, subChatId)

    // Force scroll to bottom
    shouldAutoScrollRef.current = true
    scrollToBottom()

    try {
      await sendMessageRef.current({ role: "user", parts })
    } catch (error) {
      console.error("[handleForceSend] Error sending message:", error)
      // Restore editor content so the user can retry
      editorRef.current?.setValue(finalText)
    }
  }, [
    isArchived,
    onRestoreWorkspace,
    parentChatId,
    subChatId,
    stopTurn,
    clearAll,
  ])

  // NOTE: Auto-processing of queue is now handled globally by QueueProcessor
  // component in agents-layout.tsx. This ensures queues continue processing
  // even when user navigates to different sub-chats or workspaces.

  // Helper to get message text content
  const getMessageTextContent = (msg: any): string => {
    return (
      msg.parts
        ?.filter((p: any) => p.type === "text")
        .map((p: any) => p.text)
        .join("\n") || ""
    )
  }

  // Helper to copy message content
  const copyMessageContent = (msg: any) => {
    const textContent = getMessageTextContent(msg)
    if (textContent) {
      navigator.clipboard.writeText(stripEmojis(textContent))
    }
  }

  // Check if there's an unapproved plan (in plan mode with completed ExitPlanMode)
  const hasUnapprovedPlan = useMemo(() => {
    // If already in agent mode, plan is approved (mode is the source of truth);
    // the Hub has no Plan mode, so a persisted "plan" never counts there
    if (resolveComposerMode(hubMode, subChatMode) !== "plan") return false

    // Look for completed ExitPlanMode in messages
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]

      // If assistant message with completed ExitPlanMode, we found an unapproved plan
      if (msg.role === "assistant" && msg.parts) {
        const exitPlanPart = msg.parts.find(
          (p: any) => p.type === "tool-ExitPlanMode"
        )
        // Check if ExitPlanMode is completed (has output, even if empty)
        if (exitPlanPart && exitPlanPart.output !== undefined) {
          return true
        }
      }
    }
    return false
  }, [messages, subChatMode, hubMode])

  // Keep ref in sync for use in initializeScroll (which runs in useLayoutEffect)
  hasUnapprovedPlanRef.current = hasUnapprovedPlan

  // Update pending plan approvals atom for sidebar indicators
  const setPendingPlanApprovals = useSetAtom(pendingPlanApprovalsAtom)
  useEffect(() => {
    setPendingPlanApprovals((prev: Map<string, string>) => {
      const newMap = new Map(prev)
      if (hasUnapprovedPlan) {
        newMap.set(subChatId, parentChatId)
      } else {
        newMap.delete(subChatId)
      }
      // Only return new map if it changed
      if (newMap.size !== prev.size || ![...newMap.keys()].every((id) => prev.has(id))) {
        return newMap
      }
      return prev
    })
  }, [hasUnapprovedPlan, subChatId, parentChatId, setPendingPlanApprovals])

  // Keyboard shortcut: Cmd+Enter to approve plan
  useEffect(() => {
    if (!isActive) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Enter" &&
        hasPrimaryModifier(e) &&
        !e.shiftKey &&
        hasUnapprovedPlan &&
        !isStreaming
      ) {
        e.preventDefault()
        handleApprovePlan()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [isActive, hasUnapprovedPlan, isStreaming, handleApprovePlan])

  // Cmd/Ctrl + Arrow Down to scroll to bottom (works even when focused in input)
  // But don't intercept if input has content - let native cursor navigation work
  useEffect(() => {
    if (!isActive) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "ArrowDown" &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey
      ) {
        // Don't intercept if input has content - let native cursor navigation work
        const inputValue = editorRef.current?.getValue() || ""
        if (inputValue.trim().length > 0) {
          return
        }

        e.preventDefault()
        scrollToBottom()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [isActive, scrollToBottom])

  // Clean up pending plan approval when unmounting
  useEffect(() => {
    return () => {
      setPendingPlanApprovals((prev: Map<string, string>) => {
        if (prev.has(subChatId)) {
          const newMap = new Map(prev)
          newMap.delete(subChatId)
          return newMap
        }
        return prev
      })
    }
  }, [subChatId, setPendingPlanApprovals])

  // Sync messages to Jotai store for isolated rendering.
  // Each ChatViewInner writes to its own per-chat bucket.
  // Only active pane updates legacy global atoms to avoid cross-pane races/churn.
  const syncMessages = useSetAtom(syncMessagesWithStatusAtom)

  useLayoutEffect(() => {
    syncMessages({ messages, status, subChatId, updateGlobal: isActive })
  }, [messages, status, subChatId, isActive, isSplitPane, syncMessages])

  // Chat search - scroll to current match
  // Use ref to track scroll lock and prevent race conditions
  const searchScrollLockRef = useRef<number>(0)
  const currentSearchMatch = useAtomValue(chatSearchCurrentMatchAtom)
  const setVisibleGroupCount = useSetAtom(visibleGroupCountAtomFamily(subChatId))
  // Read the latest messages without re-running the scroll effect on every
  // streaming update (we only want to react to search-match navigation).
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  useEffect(() => {
    if (!currentSearchMatch) return

    const container = chatContainerRef.current
    if (!container) return

    // Increment lock to cancel any pending scroll operations
    const currentLock = ++searchScrollLockRef.current

    const selector = `[data-message-id="${currentSearchMatch.messageId}"][data-part-index="${currentSearchMatch.partIndex}"]`

    const scrollToTarget = (targetElement: Element) => {
      targetElement.scrollIntoView({ behavior: "smooth", block: "center" })
    }

    // The match may live in a group that's currently windowed out. Reveal it
    // (by raising the visible-group count) and retry until it's rendered.
    const ensureVisibleThenScroll = (attemptsLeft: number) => {
      if (searchScrollLockRef.current !== currentLock) return

      const target =
        container.querySelector(".search-highlight-current") ||
        container.querySelector(selector)

      if (target) {
        scrollToTarget(target)
        return
      }

      if (attemptsLeft <= 0) return

      const msgs = messagesRef.current
      const idx = msgs.findIndex((m) => m.id === currentSearchMatch.messageId)
      if (idx >= 0) {
        // Walk back to the user message that starts this group, then count how
        // many groups from the end must be visible to include it.
        let groupStart = idx
        while (groupStart > 0 && msgs[groupStart]?.role !== "user") groupStart--
        let groupsFromEnd = 0
        for (let i = groupStart; i < msgs.length; i++) {
          if (msgs[i]?.role === "user") groupsFromEnd++
        }
        setVisibleGroupCount((prev) => Math.max(prev, groupsFromEnd + 1))
      }

      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          setTimeout(() => ensureVisibleThenScroll(attemptsLeft - 1), 50)
        }),
      )
    }

    // Use double requestAnimationFrame + small delay to ensure DOM has updated with new highlights
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setTimeout(() => ensureVisibleThenScroll(3), 50)
      })
    })
  }, [currentSearchMatch, setVisibleGroupCount])

  const ownerQueue = useOwnerQueue(subChatId, isStreaming)
  const shouldShowStatusCard = changedFilesForSubChat.length > 0
  const shouldShowStackedCards =
    !displayQuestions && (queue.length > 0 || ownerQueue.length > 0 || shouldShowStatusCard)
  const handleInputProviderChange = useCallback(
    (nextProvider: ChatProviderId) => {
      onProviderChange?.(subChatId, nextProvider)
    },
    [onProviderChange, subChatId],
  )

  // Continue the conversation in the same chat with a different provider. Nothing is attached here: the
  // server hands the new engine the conversation its session did not see (main/lib/engines/handoff.ts).
  const handleContinueWithProvider = useCallback(
    (targetProvider: ChatProviderId) => {
      if (isStreaming) return
      onProviderChange?.(subChatId, targetProvider)
    },
    [isStreaming, subChatId, onProviderChange],
  )

  // «Переключить на …» from a limit-reached toast (features/limits/limit-error.ts).
  useEffect(() => {
    const onSwitch = (event: Event) => {
      const detail = (event as CustomEvent<LimitsSwitchProviderDetail>).detail
      if (!detail || detail.subChatId !== subChatId) return
      if (messages && messages.length > 0) void handleContinueWithProvider(detail.provider)
      else handleInputProviderChange(detail.provider)
    }
    window.addEventListener(LIMITS_SWITCH_PROVIDER_EVENT, onSwitch)
    return () => window.removeEventListener(LIMITS_SWITCH_PROVIDER_EVENT, onSwitch)
  }, [subChatId, messages, handleContinueWithProvider, handleInputProviderChange])

  return (
    <SearchHighlightProvider>
      <ChatFilesProvider chatId={parentChatId}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col relative isolate">
        {/* Text selection popover for adding text to context - only render for active tab to avoid keep-alive portal collision */}
        {isActive && (
          <TextSelectionPopover
            onAddToContext={addTextContext}
            onQuickComment={handleQuickComment}
            onFocusInput={handleFocusInput}
          />
        )}

        {/* Quick comment input */}
        {quickCommentState && (
          <QuickCommentInput
            selectedText={quickCommentState.selectedText}
            source={quickCommentState.source}
            rect={quickCommentState.rect}
            onSubmit={handleQuickCommentSubmit}
            onCancel={handleQuickCommentCancel}
          />
        )}

        {/* Chat search bar */}
        <ChatSearchBar messages={messages} />

      {!hubMode && !agentMode && <ProjectTasksPanel chatId={parentChatId} />}

      {/* The pattern behind the whole chat column: messages, gutters and the composer */}
      <ChatBackdrop target={chatContainerRef} streaming={isStreaming} active={isVisiblePane} fill />
      {/* Messages */}
      <div
        ref={(el) => {
          // Cleanup previous observer
          if (chatContainerObserverRef.current) {
            chatContainerObserverRef.current.disconnect()
            chatContainerObserverRef.current = null
          }

          chatContainerRef.current = el

          // Setup ResizeObserver for --chat-container-height/width CSS variables
          // Variables are set on both the element itself and the parent (relative wrapper)
          // so siblings like ScrollToBottomButton can also access them
          if (el) {
            const parent = el.parentElement
            const observer = new ResizeObserver((entries) => {
              const { height, width } = entries[0]?.contentRect ?? {
                height: 0,
                width: 0,
              }
              el.style.setProperty("--chat-container-height", `${height}px`)
              el.style.setProperty("--chat-container-width", `${width}px`)
              parent?.style.setProperty("--chat-container-height", `${height}px`)
              parent?.style.setProperty("--chat-container-width", `${width}px`)
            })
            observer.observe(el)
            chatContainerObserverRef.current = observer
          }
        }}
        className={cn(
          "min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden w-full relative allow-text-selection outline-none",
          // The top of the feed fades out under the header instead of being cut
          hubMode
            ? "[mask-image:linear-gradient(to_bottom,transparent_0,black_24px)]"
            : "[mask-image:linear-gradient(to_bottom,transparent_0,black_16px)]",
        )}
        tabIndex={-1}
        data-chat-container
      >
        <div
          ref={contentWrapperRef}
          className={cn(
            "w-full min-w-0 px-2 max-w-2xl mx-auto -mb-4",
            hubMode && messages.length === 0
              ? "flex min-h-full flex-col justify-center"
              : "space-y-4",
          )}
          style={{
            paddingTop: hubMode ? 24 : 16,
            paddingBottom: "32px",
          }}
        >
          {messages.length === 0 ? (
            hubMode ? (
              <HubWelcome
                onSuggestion={(prompt) => {
                  editorRef.current?.setValue(prompt)
                  editorRef.current?.focus()
                }}
              />
            ) : (
              // Same layout as a filled feed (no flex swap); a run in flight is not an empty chat
              !isStreaming && (
                <div className="flex h-24 items-center justify-center" aria-hidden="true"><SnakeAnim kind="idle" size={48} /></div>
              )
            )
          ) : (
            <div>
              {/* A long transcript opens as its last page; older pages load when the reader scrolls up to this row */}
              <EarlierMessagesRow subChatId={subChatId} chat={chat} isStreaming={isStreaming} containerRef={chatContainerRef} />
              {/* ISOLATED: Messages rendered via Jotai atom subscription
                  Each component subscribes to specific atoms and only re-renders when those change
                  KEY: Force remount on subChatId change to ensure fresh atom reads after syncMessages */}
              <HubChatContext.Provider value={hubMode}>
                <IsolatedMessagesSection
                  key={subChatId}
                  subChatId={subChatId}
                  chatId={parentChatId}
                  UserBubbleComponent={AgentUserMessageBubble}
                  ToolCallComponent={AgentToolCall}
                  MessageGroupWrapper={MessageGroup}
                  toolRegistry={AgentToolRegistry}
                  onRollback={handleRollback}
                  onFork={handleForkFromMessage}
                />
              </HubChatContext.Provider>
            </div>
          )}
        </div>
      </div>
      {/* Phone: long-press on a message opens its actions sheet (renders nothing elsewhere) */}
      <PhoneMessageGestures containerRef={chatContainerRef} onFork={handleForkFromMessage} />

      {/* Last run ended abnormally (runtime restart): say so, with the reason */}
      <RunStatusNotice subChatId={subChatId} />

      {/* The owner's questions put by the main agent: answerable cards in the project's main chat */}
      <OwnerQuestionsDock chatId={parentChatId} />

      {/* User questions panel - shows for both live (pending) and expired (timed out) questions */}
      {displayQuestions && (
        <div className="px-4 relative z-20">
          <div className="w-full px-2 max-w-2xl mx-auto">
            <AgentUserQuestion
              ref={questionRef}
              pendingQuestions={displayQuestions}
              onAnswer={handleQuestionsAnswer}
              onSkip={handleQuestionsSkip}
              hasCustomText={inputHasContent}
              expired={isQuestionExpired}
            />
          </div>
        </div>
      )}

      {/* Stacked cards container - queue + status */}
      {shouldShowStackedCards && (
          <div className="px-2 mb-1.5 relative z-10">
            <div className="w-full max-w-2xl mx-auto px-2">
              {/* One framed block: the cards share a single border and radius, rows split by hairlines */}
              <div data-testid="composer-card-stack" className="overflow-hidden rounded-lg border border-border bg-muted/30 [&>*+*]:border-t [&>*+*]:border-border">
              {/* Owner messages waiting behind the main agent's turn (server-side queue) */}
              {ownerQueue.length > 0 && (
                <OwnerQueueCard
                  subChatId={subChatId}
                  entries={ownerQueue}
                  hasCardBelow={queue.length > 0 || shouldShowStatusCard}
                />
              )}
              {/* Queue indicator card - top card */}
              {queue.length > 0 && (
                <AgentQueueIndicator
                  queue={queue}
                  onRemoveItem={handleRemoveFromQueue}
                  onSendNow={handleSendFromQueue}
                  isStreaming={isStreaming}
                  hasStatusCardBelow={shouldShowStatusCard}
                />
              )}
              {/* Status card - bottom card */}
              {shouldShowStatusCard && (
                <SubChatStatusCard
                  chatId={parentChatId}
                  subChatId={subChatId}
                  isStreaming={isStreaming}
                  isCompacting={isCompacting}
                  changedFiles={changedFilesForSubChat}
                  worktreePath={projectPath}
                  hasQueueCardAbove={queue.length > 0}
                />
              )}
              </div>
            </div>
          </div>
        )}

      {/* Input - isolated component to prevent re-renders */}
      <ChatInputArea
        editorRef={editorRef}
        fileInputRef={fileInputRef}
        onSend={handleSend}
        onForceSend={handleForceSend}
        onStop={handleStop}
        onCompact={handleCompact}
        onCreateNewSubChat={onCreateNewSubChat}
        onModeChange={handleModeChange}
        isStreaming={isStreaming}
        isCompacting={isCompacting}
        images={images}
        files={files}
        onAddAttachments={handleAddAttachments}
        onRemoveImage={removeImage}
        onRemoveFile={removeFile}
        isUploading={isUploading}
        textContexts={textContexts}
        onRemoveTextContext={removeTextContext}
        diffTextContexts={diffTextContexts}
        onRemoveDiffTextContext={removeDiffTextContext}
        pastedTexts={pastedTexts}
        onAddPastedText={addPastedText}
        onRemovePastedText={removePastedText}
        onCacheFileContent={cacheFileContent}
        messageTokenData={messageTokenData}
        subChatId={subChatId}
        parentChatId={parentChatId}
        provider={provider}
        repository={repository}
        projectPath={projectPath}
        projectId={projectId}
        changedFiles={changedFilesForSubChat}
        queueLength={queue.length}
        onSendFromQueue={handleSendFromQueue}
        firstQueueItemId={queue[0]?.id}
        onInputContentChange={setInputHasContent}
        onSubmitWithQuestionAnswer={submitWithQuestionAnswerCallback}
        onProviderChange={handleInputProviderChange}
        onContinueWithProvider={handleContinueWithProvider}
        isActive={isActive}
        hubMode={hubMode}
      />

        {/* Scroll to bottom button - isolated component to avoid re-renders during streaming */}
        <ScrollToBottomButton
          containerRef={chatContainerRef}
          onScrollToBottom={scrollToBottom}
          hasStackedCards={shouldShowStackedCards}
          subChatId={subChatId}
          isActive={isActive}
          isSplitPane={isSplitPane}
        />
      </div>
      </ChatFilesProvider>
    </SearchHighlightProvider>
  )
})
