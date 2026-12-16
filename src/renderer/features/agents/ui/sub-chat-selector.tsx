"use client"

import { SnakeAnim } from "../../../components/ui/snake"
import { useT, translate } from "../../../lib/i18n"
import { useCallback, useMemo, useEffect, useRef, useState } from "react"
import { subChatDisplayName } from "../utils/sub-chat-name"
import { useAtom, useAtomValue, useSetAtom } from "jotai"
import {
  loadingSubChatsAtom,
  agentsSubChatUnseenChangesAtom,
  agentsSubChatsSidebarModeAtom,
  pendingUserQuestionsAtom,
} from "../atoms"
import { trpc } from "../../../lib/trpc"
import { X } from "../../../icons/gora"
import {
  PlanIcon,
  AgentIcon,
  PinFilledIcon,

} from "../../../components/ui/icons"
import { cn } from "../../../lib/utils"
import { useAgentSubChatStore } from "../stores/sub-chat-store"
import { useShallow } from "zustand/react/shallow"
import { getShortcutKey } from "../../../lib/utils/platform"
import { useResolvedHotkeyDisplay } from "../../../lib/hotkeys"
import {
  ContextMenu,
  ContextMenuTrigger,
} from "../../../components/ui/context-menu"
import { InlineEdit } from "./inline-edit"
import { useAllSubChats, useRenameSubChat, type SubChatMeta } from "../lib/sub-chat-state"
import { toast } from "sonner"
import { SubChatContextMenu } from "./sub-chat-context-menu"

interface SubChatSelectorProps {
  chatId?: string
}

/**
 * Tabs replace the title in the chat header only when the tab strip is the
 * layout in use and there is more than one open chat; otherwise the header
 * shows the chat title and this component renders just its action buttons.
 */
export function useHasSubChatTabs(): boolean {
  const mode = useAtomValue(agentsSubChatsSidebarModeAtom)
  const openCount = useAgentSubChatStore((state) => state.openSubChatIds.length)
  return mode === "tabs" && openCount > 1
}

/**
 * The sub-chat tab strip. The dock buttons live in the header's permanent group (rule 13), not here.
 */
export function SubChatSelector({ chatId: _chatId }: SubChatSelectorProps) {
  const t = useT()
  // Use shallow comparison to prevent re-renders when arrays have same content
  const {
    activeSubChatId,
    openSubChatIds,
    pinnedSubChatIds,
    parentChatId,
    togglePinSubChat,
    splitPaneIds,
    addToSplit,
    removeFromSplit,
    closeSplit,
  } = useAgentSubChatStore(
    useShallow((state) => ({
      activeSubChatId: state.activeSubChatId,
      openSubChatIds: state.openSubChatIds,
      pinnedSubChatIds: state.pinnedSubChatIds,
      parentChatId: state.chatId,
      togglePinSubChat: state.togglePinSubChat,
      splitPaneIds: state.splitPaneIds,
      addToSplit: state.addToSplit,
      removeFromSplit: state.removeFromSplit,
      closeSplit: state.closeSplit,
    }))
  )
  // Sub-chat names/modes: the chats.get cache is the single source
  const allSubChats = useAllSubChats(parentChatId)
  const [loadingSubChats] = useAtom(loadingSubChatsAtom)
  const subChatUnseenChanges = useAtomValue(agentsSubChatUnseenChangesAtom)
  const setSubChatUnseenChanges = useSetAtom(agentsSubChatUnseenChangesAtom)
  const [subChatsSidebarMode] = useAtom(
    agentsSubChatsSidebarModeAtom,
  )
  const pendingQuestionsMap = useAtomValue(pendingUserQuestionsAtom)

  // Resolved hotkeys for tooltips
  const archiveAgentHotkey = useResolvedHotkeyDisplay("archive-agent")

  // Pending plan approvals from DB - only for open sub-chats
  const { data: pendingPlanApprovalsData } = trpc.chats.getPendingPlanApprovals.useQuery(
    { openSubChatIds },
    { enabled: openSubChatIds.length > 0, placeholderData: (prev) => prev }
  )
  const pendingPlanApprovals = useMemo(() => {
    const set = new Set<string>()
    if (pendingPlanApprovalsData) {
      for (const { subChatId } of pendingPlanApprovalsData) {
        set.add(subChatId)
      }
    }
    return set
  }, [pendingPlanApprovalsData])

  const tabsContainerRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const textRefs = useRef<Map<string, HTMLSpanElement>>(new Map())
  // Using refs instead of state for gradients and truncation to avoid re-renders
  const leftGradientRef = useRef<HTMLDivElement>(null)
  const rightGradientRef = useRef<HTMLDivElement>(null)
  const truncatedTabsRef = useRef<Set<string>>(new Set())

  const allSubChatsById = useMemo(() => {
    const map = new Map<string, SubChatMeta>()
    for (const chat of allSubChats) {
      map.set(chat.id, chat)
    }
    return map
  }, [allSubChats])

  // Map open IDs to metadata and sort: pinned first, then preserve user's tab order
  const openSubChats = useMemo(() => {
    const pinnedChats: SubChatMeta[] = []
    const unpinnedChats: SubChatMeta[] = []

    // Separate pinned and unpinned while preserving order
    openSubChatIds.forEach((id) => {
      const chat = allSubChatsById.get(id)
      if (!chat) return

      if (pinnedSubChatIds.includes(id)) {
        pinnedChats.push(chat)
      } else {
        unpinnedChats.push(chat)
      }
    })

    // Sort pinned by recency (most recent first)
    pinnedChats.sort((a, b) => {
      const aT = new Date(a.updated_at || a.created_at || "0").getTime()
      const bT = new Date(b.updated_at || b.created_at || "0").getTime()
      return bT - aT
    })

    // Unpinned maintain their order from openSubChatIds (user's tab order)
    const result = [...pinnedChats, ...unpinnedChats]

    // Keep split tabs adjacent when split is active.
    if (splitPaneIds.length >= 2) {
      const splitIdsSet = new Set(splitPaneIds)
      const firstSplitIdx = result.findIndex((chat) => splitIdsSet.has(chat.id))
      if (firstSplitIdx >= 0) {
        const splitChats = result
          .filter((chat) => splitIdsSet.has(chat.id))
          .sort((a, b) => splitPaneIds.indexOf(a.id) - splitPaneIds.indexOf(b.id))
        const nonSplitChats = result.filter((chat) => !splitIdsSet.has(chat.id))
        const insertAt = Math.min(firstSplitIdx, nonSplitChats.length)
        return [
          ...nonSplitChats.slice(0, insertAt),
          ...splitChats,
          ...nonSplitChats.slice(insertAt),
        ]
      }
    }

    return result
  }, [openSubChatIds, allSubChatsById, pinnedSubChatIds, splitPaneIds])
  const splitPaneIdSet = useMemo(() => new Set(splitPaneIds), [splitPaneIds])

  const onSwitch = useCallback(
    (subChatId: string) => {
      const store = useAgentSubChatStore.getState()
      store.setActiveSubChat(subChatId)

      // Clear unseen indicator for this sub-chat
      setSubChatUnseenChanges((prev: Set<string>) => {
        if (prev.has(subChatId)) {
          const next = new Set(prev)
          next.delete(subChatId)
          return next
        }
        return prev
      })
    },
    [setSubChatUnseenChanges],
  )

  const onCloseTab = useCallback((subChatId: string) => {
    useAgentSubChatStore.getState().removeFromOpenSubChats(subChatId)
  }, [])

  const onCloseOtherTabs = useCallback((subChatId: string) => {
    const state = useAgentSubChatStore.getState()
    const idsToClose = state.openSubChatIds.filter((id) => id !== subChatId)
    idsToClose.forEach((id) => state.removeFromOpenSubChats(id))
    state.setActiveSubChat(subChatId)
  }, [])

  const onCloseTabsToRight = useCallback(
    (subChatId: string, visualIndex: number) => {
      const state = useAgentSubChatStore.getState()

      // Use visual order from sorted openSubChats, not storage order
      const idsToClose = openSubChats.slice(visualIndex + 1).map((sc) => sc.id)
      idsToClose.forEach((id) => state.removeFromOpenSubChats(id))
    },
    [openSubChats],
  )

  const [editingSubChatId, setEditingSubChatId] = useState<string | null>(null)
  const [editName, setEditName] = useState("")
  const [editLoading, setEditLoading] = useState(false)

  // Optimistic rename against the chats.get cache, reverted on error (lib/sub-chat-state)
  const { rename: renameSubChat } = useRenameSubChat(parentChatId)

  const handleRenameClick = useCallback((subChat: SubChatMeta) => {
    // Allow rename attempt, will show toast if not in DB yet (like Canvas)
    setEditingSubChatId(subChat.id)
    setEditName(subChat.name || "")
  }, [])

  const handleEditSave = useCallback(
    async (subChat: SubChatMeta) => {
      const trimmedName = editName.trim()

      // If name hasn't changed, just exit editing mode
      if (trimmedName === subChat.name) {
        setEditingSubChatId(null)
        return
      }

      if (!trimmedName) {
        // Reset to original name if empty
        setEditName(subChat.name || "")
        setEditingSubChatId(null)
        return
      }

      setEditLoading(true)
      setEditingSubChatId(null)
      setEditName("")

      try {
        // Optimistic cache update, reverted on error (like Canvas)
        await renameSubChat(subChat.id, trimmedName)
      } catch (error) {
        // Show helpful error message (like Canvas)
        if ((error as { data?: { code?: string } })?.data?.code === "NOT_FOUND") {
          toast.error(translate("chat.header.sendFirst"))
        } else {
          toast.error(translate("chat.header.renameFailed"))
        }
      } finally {
        setEditLoading(false)
      }
    },
    [editName, renameSubChat],
  )

  const handleEditCancel = useCallback((subChat: SubChatMeta) => {
    setEditName(subChat.name || "")
    setEditingSubChatId(null)
  }, [])

  // Keyboard shortcut: Cmd+Shift+T / Ctrl+Shift+T for new sub-chat
  // Scroll to active tab when it changes
  useEffect(() => {
    if (!activeSubChatId || !tabsContainerRef.current) return

    const container = tabsContainerRef.current
    const activeTabElement = tabRefs.current.get(activeSubChatId)

    if (activeTabElement) {
      setTimeout(() => {
        const containerRect = container.getBoundingClientRect()
        const tabRect = activeTabElement.getBoundingClientRect()

        const isTabLeftOfView = tabRect.left < containerRect.left
        const isTabRightOfView = tabRect.right > containerRect.right

        if (isTabLeftOfView || isTabRightOfView) {
          const tabCenter =
            activeTabElement.offsetLeft + activeTabElement.offsetWidth / 2
          const containerCenter = container.offsetWidth / 2
          const targetScroll = tabCenter - containerCenter
          const maxScroll = container.scrollWidth - container.offsetWidth
          const clampedScroll = Math.max(0, Math.min(targetScroll, maxScroll))

          container.scrollTo({
            left: clampedScroll,
            behavior: "smooth",
          })
        }
      }, 0)
    }
  }, [activeSubChatId, openSubChats])

  // Check if text is truncated for each tab - updates ref and DOM directly
  useEffect(() => {
    const checkTruncation = () => {
      const newTruncated = new Set<string>()
      textRefs.current.forEach((el, subChatId) => {
        if (el && el.scrollWidth > el.clientWidth) {
          newTruncated.add(subChatId)
        }
      })
      truncatedTabsRef.current = newTruncated

      // Update gradient visibility for each tab via DOM
      tabRefs.current.forEach((tabEl, subChatId) => {
        const gradientEl = tabEl.querySelector('[data-truncate-gradient]') as HTMLElement
        if (gradientEl) {
          gradientEl.style.display = newTruncated.has(subChatId) ? 'block' : 'none'
        }
      })
    }

    checkTruncation()

    const resizeObserver = new ResizeObserver(() => checkTruncation())
    textRefs.current.forEach((el) => el && resizeObserver.observe(el))

    return () => resizeObserver.disconnect()
  }, [openSubChats, activeSubChatId])

  const hasNoChats = openSubChats.length === 0
  const showTabs = subChatsSidebarMode === "tabs" && openSubChats.length > 1

  // Check scroll position for gradients - uses direct DOM manipulation
  const checkScrollPosition = useCallback(() => {
    const container = tabsContainerRef.current
    if (!container) return

    const { scrollLeft, scrollWidth, clientWidth } = container
    const isScrollable = scrollWidth > clientWidth

    const showLeft = isScrollable && scrollLeft > 0
    const showRight = isScrollable && scrollLeft < scrollWidth - clientWidth - 1

    if (leftGradientRef.current) {
      leftGradientRef.current.style.display = showLeft ? "block" : "none"
    }
    if (rightGradientRef.current) {
      rightGradientRef.current.style.display = showRight ? "block" : "none"
    }
  }, [])

  // Update gradients on scroll
  useEffect(() => {
    const container = tabsContainerRef.current
    if (!container) return

    checkScrollPosition()

    container.addEventListener("scroll", checkScrollPosition, { passive: true })
    return () => container.removeEventListener("scroll", checkScrollPosition)
  }, [checkScrollPosition])

  // Update gradients when tabs change
  useEffect(() => {
    checkScrollPosition()
  }, [openSubChats, checkScrollPosition])

  // Update gradients on window resize
  useEffect(() => {
    const handleResize = () => checkScrollPosition()
    window.addEventListener("resize", handleResize)
    return () => window.removeEventListener("resize", handleResize)
  }, [checkScrollPosition])

  // Cleanup refs for closed tabs to prevent memory leaks
  useEffect(() => {
    const openIds = new Set(openSubChatIds)

    // Remove refs for tabs that are no longer open
    tabRefs.current.forEach((_, id) => {
      if (!openIds.has(id)) {
        tabRefs.current.delete(id)
        textRefs.current.delete(id)
      }
    })
  }, [openSubChatIds])

  return (
    <div
      className={cn("flex items-center gap-1 h-7 min-w-0", showTabs ? "flex-1" : "shrink-0")}
      style={{
        // @ts-expect-error - WebKit-specific property for Electron window dragging
        WebkitAppRegion: "drag",
      }}
    >
      {/* Tab strip: only with several open chats in tabs mode; the header title covers the rest */}
      <div
        className={cn("relative flex-1 min-w-0 flex items-center", !showTabs && "hidden")}
        style={{
          // @ts-expect-error - WebKit-specific property
          WebkitAppRegion: "no-drag",
        }}
      >
        {/* Left gradient - visibility controlled via ref */}
        <div
          ref={leftGradientRef}
          className="absolute left-0 top-0 bottom-0 w-8 bg-gradient-to-r from-background to-transparent pointer-events-none z-30"
          style={{ display: "none" }}
        />

        {/* Scrollable tabs container - with padding-right for plus button */}
        <div
          ref={tabsContainerRef}
          className={cn(
            "flex items-center px-1 py-1 -my-1 gap-1 flex-1 min-w-0 overflow-x-auto scrollbar-hide pr-12",
          )}
        >
          {hasNoChats
            ? null
            : openSubChats.map((subChat, index) => {
                const isActive = activeSubChatId === subChat.id
                const isInSplitPair = splitPaneIdSet.has(subChat.id)
                const hasSplitPrev = index > 0 && splitPaneIdSet.has(openSubChats[index - 1]?.id)
                const hasSplitNext = index < openSubChats.length - 1 && splitPaneIdSet.has(openSubChats[index + 1]?.id)
                const isLoading = loadingSubChats.has(subChat.id)
                const hasUnseen = subChatUnseenChanges.has(subChat.id)
                const hasTabsToRight = index < openSubChats.length - 1
                const isPinned = pinnedSubChatIds.includes(subChat.id)
                // Get mode from sub-chat itself (defaults to "agent")
                const mode = subChat.mode || "agent"
                // Check if this chat is waiting for user answer
                const hasPendingQuestion = pendingQuestionsMap.has(subChat.id)
                // Check if this chat has a pending plan approval
                const hasPendingPlan = pendingPlanApprovals.has(subChat.id)

                return (
                  <ContextMenu key={subChat.id}>
                    <ContextMenuTrigger asChild>
                      <button
                        ref={(el) => {
                          if (el) {
                            tabRefs.current.set(subChat.id, el)
                          } else {
                            tabRefs.current.delete(subChat.id)
                          }
                        }}
                        onClick={(e) => {
                          e.stopPropagation()
                          e.preventDefault()
                          if (editingSubChatId !== subChat.id) {
                            onSwitch(subChat.id)
                          }
                        }}
                        onMouseDown={(e) => {
                          // Middle-click to close tab (like Chrome)
                          if (e.button === 1 && openSubChats.length > 1) {
                            e.preventDefault()
                            e.stopPropagation()
                            onCloseTab(subChat.id)
                          }
                        }}
                        onAuxClick={(e) => {
                          // Prevent context menu on middle-click
                          if (e.button === 1) {
                            e.preventDefault()
                            e.stopPropagation()
                          }
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation()
                          e.preventDefault()
                          if (editingSubChatId !== subChat.id) {
                            handleRenameClick(subChat)
                          }
                        }}
                        className={cn(
                          "group relative flex items-center text-body rounded-md transition-colors cursor-pointer h-6 flex-shrink-0",
                          editingSubChatId === subChat.id
                            ? "overflow-visible px-0"
                            : "overflow-hidden px-1 whitespace-nowrap min-w-[48px] gap-2",
                          isActive
                            ? "bg-muted text-foreground max-w-[180px]"
                            : "hover:bg-muted/80 max-w-[152px]",
                          isInSplitPair && "border border-hairline-strong",
                          isInSplitPair && !isActive && "bg-muted/40 hover:bg-muted/60",
                          isInSplitPair && hasSplitPrev && "-ml-1 rounded-l-none",
                          isInSplitPair && hasSplitNext && "rounded-r-none",
                        )}
                      >
                        {/* Icon: question icon (priority) OR loading spinner OR mode icon with badge (hide when editing) */}
                        {editingSubChatId !== subChat.id && (
                          <div className="flex-shrink-0 w-4 h-4 flex items-center justify-center relative">
                            {hasPendingQuestion ? (
                              // Waiting for user answer: show question icon (highest priority)
                              <SnakeAnim kind="question" size={16} />
                            ) : isLoading ? (
                              // Loading: show spinner
                              <SnakeAnim kind="working" size={16} />
                            ) : (
                              <>
                                {/* Main mode icon */}
                                {mode === "plan" ? (
                                  <PlanIcon className="w-4 h-4 text-muted-foreground" />
                                ) : (
                                  <AgentIcon className="w-4 h-4 text-muted-foreground" />
                                )}
                                {/* Badge in bottom-right corner: amber dot (plan) > unseen dot > pin icon */}
                                {(hasPendingPlan || hasUnseen || isPinned) && (
                                  <div
                                    className={cn(
                                      "absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full flex items-center justify-center",
                                      isActive ? "bg-muted" : "bg-background",
                                    )}
                                  >
                                    {hasPendingPlan ? (
                                      <div className="w-2 h-2 rounded-full bg-warning" />
                                    ) : hasUnseen ? (
                                      <div className="w-2 h-2 rounded-full bg-primary" />
                                    ) : isPinned ? (
                                      <PinFilledIcon className="w-2 h-2 text-muted-foreground" />
                                    ) : null}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        )}

                        {editingSubChatId === subChat.id ? (
                          <InlineEdit
                            value={editName}
                            onChange={setEditName}
                            onSave={() => handleEditSave(subChat)}
                            onCancel={() => handleEditCancel(subChat)}
                            isEditing={true}
                            disabled={editLoading}
                            className="text-body !px-1 !py-0 !h-6 min-w-[100px] border border-input rounded-sm !ring-0 !shadow-none focus-visible:!ring-0 focus-visible:!ring-offset-0 focus-visible:!border-input"
                          />
                        ) : (
                          <span
                            ref={(el) => {
                              if (el) {
                                textRefs.current.set(subChat.id, el)
                              } else {
                                textRefs.current.delete(subChat.id)
                              }
                            }}
                            className="relative z-0 text-left flex-1 min-w-0 pr-1 overflow-hidden block whitespace-nowrap"
                          >
                            {subChatDisplayName(subChat.name)}
                          </span>
                        )}

                        {/* Gradient fade on the right when text is truncated and not editing - visibility controlled via DOM */}
                        {editingSubChatId !== subChat.id && (
                          <div
                            data-truncate-gradient
                            className={cn(
                              "absolute right-0 top-0 bottom-0 w-6 pointer-events-none z-[1] rounded-r-md opacity-100 group-hover:opacity-0 transition-opacity duration-200",
                              isActive
                                ? "bg-gradient-to-l from-muted to-transparent"
                                : "bg-gradient-to-l from-background to-transparent",
                            )}
                            style={{ display: truncatedTabsRef.current.has(subChat.id) ? "block" : "none" }}
                          />
                        )}

                        {/* Close button - only show when hovered and multiple tabs and not editing */}
                        {openSubChats.length > 1 &&
                          editingSubChatId !== subChat.id && (
                            <div className="absolute right-0 top-0 bottom-0 flex items-center justify-end pr-1 opacity-0 group-hover:opacity-100 transition-opacity duration-200 z-10">
                              <div
                                className={cn(
                                  "absolute right-0 top-0 bottom-0 w-9 flex items-center justify-center rounded-r-md",
                                  isActive
                                    ? "bg-[linear-gradient(to_left,hsl(var(--muted))_0%,hsl(var(--muted))_60%,transparent_100%)]"
                                    : "bg-[linear-gradient(to_left,color-mix(in_srgb,hsl(var(--muted))_80%,hsl(var(--background)))_0%,color-mix(in_srgb,hsl(var(--muted))_80%,hsl(var(--background)))_60%,transparent_100%)]",
                                )}
                              />
                              <span
                                role="button"
                                tabIndex={-1}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  onCloseTab(subChat.id)
                                }}
                                className="relative z-20 hover:text-foreground rounded-sm transition-colors cursor-pointer"
                                title={
                                  isActive && archiveAgentHotkey
                                    ? t("chat.tabs.closeTabWith", { hotkey: archiveAgentHotkey })
                                    : t("chat.tabs.closeTab")
                                }
                              >
                                <X className="h-4 w-4" />
                              </span>
                            </div>
                          )}
                      </button>
                    </ContextMenuTrigger>
                    <SubChatContextMenu
                      subChat={subChat}
                      isPinned={isPinned}
                      onTogglePin={togglePinSubChat}
                      onRename={handleRenameClick}
                      onArchive={onCloseTab}
                      onArchiveOthers={onCloseOtherTabs}
                      isOnlyChat={openSubChats.length === 1}
                      showCloseTabOptions={true}
                      onCloseTab={onCloseTab}
                      onCloseOtherTabs={onCloseOtherTabs}
                      onCloseTabsToRight={onCloseTabsToRight}
                      visualIndex={index}
                      hasTabsToRight={hasTabsToRight}
                      canCloseOtherTabs={openSubChats.length > 2}
                      chatId={parentChatId}
                      onOpenInSplit={addToSplit}
                      onCloseSplit={closeSplit}
                      onRemoveFromSplit={removeFromSplit}
                      splitPaneCount={splitPaneIds.length}
                      isActiveTab={isActive}
                      isSplitTab={isInSplitPair}
                    />
                  </ContextMenu>
                )
              })}
        </div>
      </div>
    </div>
  )
}
