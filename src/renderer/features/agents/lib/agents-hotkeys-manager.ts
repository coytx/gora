/**
 * Hotkeys manager for Agents
 * Centralized keyboard shortcut handling
 */

import * as React from "react"
import { useCallback, useMemo } from "react"
import { useAtomValue } from "jotai"
import { rootViewAtom, desktopViewAtom } from "../atoms"
import {
  AgentActionContext,
  AGENT_ACTIONS,
  DOCK_ACTION_IDS,
  executeAgentAction,
  getAvailableAgentActions,
} from "./agents-actions"
import type { SettingsTab, CustomHotkeysConfig } from "../../../lib/atoms"
import { getResolvedHotkey, isCustomHotkey, type ShortcutActionId } from "../../../lib/hotkeys"
import { DOCK_TAB_SHORTCUTS } from "../../../lib/hotkeys/shortcut-registry"
import { appStore } from "../../../lib/jotai-store"
import { getPlatform } from "../../../lib/utils/platform"
import { usesCtrlAsCmd } from "../../../../shared/platform-keys"
import { dockDispatchAtom, dockScopeAtom, dockStateAtomFamily } from "../../dock/dock-atoms"
import { DOCK_ELEMENT_SELECTOR, resolveDock } from "../../dock/dock-model"
import { chatDockFitAtom, chatDockOnScreenAtom, dockEscapeAction, dockRowLayout } from "../main/chat-docks"

// ============================================================================
// ACTION ID MAPPING
// ============================================================================

/**
 * Maps shortcut registry IDs to agent action IDs
 * This allows the shortcut system to work with the existing action system
 */
const SHORTCUT_TO_ACTION_MAP: Record<ShortcutActionId, string> = {
  "show-shortcuts": "open-shortcuts",
  "open-settings": "open-settings",
  "toggle-sidebar": "toggle-sidebar",
  "toggle-details": "toggle-details",
  "undo-archive": "undo-archive",
  "new-workspace": "create-new-agent",
  "search-workspaces": "search-workspaces",
  "archive-workspace": "archive-workspace",
  "quick-switch-workspaces": "quick-switch-workspaces",
  "open-kanban": "open-kanban",
  "new-agent": "create-new-agent",
  "new-agent-split": "create-new-agent-split",
  "search-chats": "search-chats",
  "search-in-chat": "toggle-chat-search",
  "archive-agent": "archive-agent",
  "quick-switch-agents": "quick-switch-agents",
  "prev-agent": "prev-agent",
  "next-agent": "next-agent",
  "focus-input": "focus-input",
  "toggle-focus": "toggle-focus",
  "stop-generation": "stop-generation",
  "switch-model": "switch-model",
  "toggle-terminal": "toggle-terminal",
  "open-diff": "open-diff",
  "dock-details": "dock-details",
  "dock-files": "dock-files",
  "dock-tasks": "dock-tasks",
  "dock-preview": "dock-preview",
  "dock-plan": "dock-plan",
  "dock-maximize": "dock-maximize",
  "dock-preview-quick": "dock-preview-quick",
  "dock-collapse-group": "dock-collapse-group",
  "create-pr": "create-pr",
  "file-search": "file-search",
  "voice-input": "voice-input", // Handled directly in chat-input-area.tsx
  "open-in-editor": "open-in-editor",
  "open-file-in-editor": "open-file-in-editor",
}

// Reverse mapping: action ID -> shortcut ID
const ACTION_TO_SHORTCUT_MAP: Record<string, ShortcutActionId> = Object.fromEntries(
  Object.entries(SHORTCUT_TO_ACTION_MAP).map(([k, v]) => [v, k as ShortcutActionId])
) as Record<string, ShortcutActionId>

// ============================================================================
// HOTKEY MATCHING
// ============================================================================

/**
 * Parse a hotkey string and match against a keyboard event
 * Supports: "?", "shift+?", "cmd+k", "cmd+shift+i"
 */
export function matchesHotkey(e: KeyboardEvent, hotkey: string, platform: string | undefined = getPlatform()): boolean {
  const parts = hotkey.toLowerCase().split("+")
  const key = parts[parts.length - 1]
  const modifiers = parts.slice(0, -1)

  // Hotkeys are written for the Mac ("cmd+k"); off the Mac the same chord is Ctrl+K.
  const cmd = modifiers.includes("cmd") || modifiers.includes("meta")
  const ctrlAsCmd = usesCtrlAsCmd(platform)
  const needsMeta = cmd && !ctrlAsCmd
  const needsAlt = modifiers.includes("opt") || modifiers.includes("alt")
  const needsCtrl = modifiers.includes("ctrl") || (cmd && ctrlAsCmd)
  let needsShift = modifiers.includes("shift")

  // "?" requires shift implicitly
  if (key === "?" && !modifiers.includes("shift")) {
    needsShift = true
  }

  if (needsMeta !== e.metaKey) return false
  if (needsAlt !== e.altKey) return false
  if (needsCtrl !== e.ctrlKey) return false
  if (needsShift !== e.shiftKey) return false

  const eventKey = e.key.toLowerCase()
  const eventCode = e.code.toLowerCase()

  if (eventKey === key) return true
  if (key === "?" && eventKey === "?") return true
  if (key === "/" && (eventKey === "/" || eventCode === "slash")) return true
  if (key === "\\" && (eventKey === "\\" || eventCode === "backslash")) return true
  if (key === "," && (eventKey === "," || eventCode === "comma")) return true
  if (key.length === 1 && eventCode === `key${key}`) return true
  // ⌥ turns a digit into another character (⌥1 = "¡"): match the physical key
  if (/^[0-9]$/.test(key) && (eventCode === `digit${key}` || eventCode === `numpad${key}`)) return true
  if (key === "enter" && eventCode === "numpadenter") return true

  return false
}

// ============================================================================
// TYPES
// ============================================================================

export interface AgentsHotkeysManagerConfig {
  setSelectedChatId?: (id: string | null) => void
  setSelectedDraftId?: (id: string | null) => void
  setShowNewChatForm?: (show: boolean) => void
  setDesktopView?: (view: import("../atoms").DesktopView) => void
  setSidebarOpen?: (open: boolean | ((prev: boolean) => boolean)) => void
  setSettingsActiveTab?: (tab: SettingsTab) => void
  setFileSearchDialogOpen?: (open: boolean) => void
  toggleChatSearch?: () => void
  selectedChatId?: string | null
  customHotkeysConfig?: CustomHotkeysConfig
  // Feature flags
  betaKanbanEnabled?: boolean
}

export interface UseAgentsHotkeysOptions {
  enabled?: boolean
  preventDefault?: boolean
}

// Hotkeys that work even in inputs
const GLOBAL_HOTKEYS = new Set(["open-shortcuts"])

// ============================================================================
// DOCK KEYS (spec section 4)
// ============================================================================

/** Registry ids of the dock keys, in the order they are checked. */
export const DOCK_SHORTCUT_IDS: readonly ShortcutActionId[] = [
  "toggle-terminal",
  "toggle-details",
  "dock-maximize",
  "dock-preview-quick",
  "dock-collapse-group",
  ...Object.values(DOCK_TAB_SHORTCUTS).map((ids) => ids.open),
]

/**
 * Whether a dock key may act on this event. The dock keys work in inputs, in the terminal and in Monaco; inside
 * CodeMirror they never do (its own bindings win).
 */
export function dockKeyAllowed(_shortcutId: ShortcutActionId, target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null
  return !el?.closest(".cm-editor")
}

/** The dock key an event presses (custom bindings respected), or null. */
export function matchDockShortcut(
  e: KeyboardEvent,
  resolve: (id: ShortcutActionId) => string | null,
): ShortcutActionId | null {
  for (const id of DOCK_SHORTCUT_IDS) {
    const hotkey = resolve(id)
    if (hotkey && matchesHotkey(e, hotkey)) return id
  }
  return null
}

/** Overlays keep their own Esc. */
const ESC_OVERLAY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]'

/** Focus on the page itself or in a header: no chat, no dock claims the Esc. */
export function isScreenLevelTarget(target: EventTarget | null, doc: Document = document): boolean {
  if (target === doc.body || target === doc.documentElement || target === doc || target === window) return true
  return target instanceof Element && !!target.closest("header, [data-dock-header-group]") && !target.closest(DOCK_ELEMENT_SELECTOR)
}

/**
 * Rule 12 for Esc pressed on the page or in a header (the docks handle their own Esc, chat-docks): a maximized dock
 * comes back first, then a level-C row shows the chat. Anything else is left to the chat. Pure.
 */
export function screenEscapeAction(row: { rightMaximized: boolean; columnHidden: boolean }) {
  const action = dockEscapeAction({
    inDock: true,
    inOwnEscape: false,
    maximized: row.rightMaximized,
    chatOutOfSight: row.columnHidden,
  })
  return action === "focusInput" ? null : action
}

function focusChatInput() {
  document.querySelector<HTMLElement>('[data-dock-chat] [contenteditable="true"]')?.focus()
}

// ============================================================================
// HOTKEYS MANAGER HOOK
// ============================================================================

export function useAgentsHotkeys(
  config: AgentsHotkeysManagerConfig,
  options: UseAgentsHotkeysOptions = {},
) {
  const { enabled = true, preventDefault = true } = options
  const rootView = useAtomValue(rootViewAtom)
  const desktopView = useAtomValue(desktopViewAtom)
  const workspaceActive = rootView === "workspace" && desktopView === null
  // The dock keys act on the chat on screen (a project chat or the Hub chat), never on a hidden one. Only whether a
  // chat is on screen: the fit itself changes on every resize frame and is read when Esc is pressed
  const chatDockOnScreen = useAtomValue(chatDockOnScreenAtom)
  const dockKeysActive = desktopView === null && chatDockOnScreen

  const createActionContext = useCallback(
    (): AgentActionContext => ({
      setSelectedChatId: config.setSelectedChatId,
      setSelectedDraftId: config.setSelectedDraftId,
      setShowNewChatForm: config.setShowNewChatForm,
      setDesktopView: config.setDesktopView,
      setSidebarOpen: config.setSidebarOpen,
      setSettingsActiveTab: config.setSettingsActiveTab,
      setFileSearchDialogOpen: config.setFileSearchDialogOpen,
      toggleChatSearch: config.toggleChatSearch,
      selectedChatId: config.selectedChatId,
    }),
    [
      config.setSelectedChatId,
      config.setSelectedDraftId,
      config.setShowNewChatForm,
      config.setDesktopView,
      config.setSidebarOpen,
      config.setSettingsActiveTab,
      config.setFileSearchDialogOpen,
      config.toggleChatSearch,
      config.selectedChatId,
    ],
  )

  const handleHotkeyAction = useCallback(
    async (actionId: string) => {
      const allowed =
        workspaceActive ||
        actionId === "open-settings" ||
        actionId === "open-shortcuts" ||
        (dockKeysActive && DOCK_ACTION_IDS.has(actionId))
      if (!allowed) return
      const context = createActionContext()
      const availableActions = getAvailableAgentActions(context)
      const action = availableActions.find((a) => a.id === actionId)

      if (!action) return

      await executeAgentAction(actionId, context, "hotkey")
    },
    [createActionContext, workspaceActive, dockKeysActive],
  )

  // Listen for Cmd+N via IPC from main process (menu accelerator)
  React.useEffect(() => {
    if (!enabled) return
    if (!window.desktopApi?.onShortcutNewAgent) return

    const cleanup = window.desktopApi.onShortcutNewAgent(() => {
      console.log("[Hotkey] Cmd+N received via IPC, executing create-new-agent")
      handleHotkeyAction("create-new-agent")
    })

    return cleanup
  }, [enabled, handleHotkeyAction])

  // Listen for Cmd+, via IPC from main process (menu accelerator)
  React.useEffect(() => {
    if (!enabled) return
    if (!window.desktopApi?.onShortcutOpenSettings) return

    const cleanup = window.desktopApi.onShortcutOpenSettings(() => {
      console.log("[Hotkey] Cmd+, received via IPC, executing open-settings")
      handleHotkeyAction("open-settings")
    })

    return cleanup
  }, [enabled, handleHotkeyAction])

  // Get the resolved hotkey for a shortcut, respecting custom bindings
  const getHotkeyForAction = useCallback(
    (shortcutId: ShortcutActionId): string | null => {
      const customConfig = config.customHotkeysConfig || { version: 1, bindings: {} }
      return getResolvedHotkey(shortcutId, customConfig)
    },
    [config.customHotkeysConfig]
  )

  // Unified hotkey listener that respects custom configurations
  React.useEffect(() => {
    if (!enabled) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.target instanceof Element && e.target.closest('[role="dialog"], [role="alertdialog"]'))) return
      const activeElement = document.activeElement
      const isInputFocused =
        activeElement instanceof HTMLInputElement ||
        activeElement instanceof HTMLTextAreaElement ||
        activeElement?.getAttribute("contenteditable") === "true" ||
        activeElement?.closest('[contenteditable="true"]')

      // Check toggle-sidebar hotkey
      const toggleSidebarHotkey = getHotkeyForAction("toggle-sidebar")
      if (workspaceActive && toggleSidebarHotkey && matchesHotkey(e, toggleSidebarHotkey)) {
        e.preventDefault()
        e.stopPropagation()
        handleHotkeyAction("toggle-sidebar")
        return
      }

      // Check show-shortcuts hotkey (only when not in input)
      if (!isInputFocused) {
        const showShortcutsHotkey = getHotkeyForAction("show-shortcuts")
        if (showShortcutsHotkey && matchesHotkey(e, showShortcutsHotkey)) {
          e.preventDefault()
          e.stopPropagation()
          handleHotkeyAction("open-shortcuts")
          return
        }
      }

      // Check open-settings hotkey
      const openSettingsHotkey = getHotkeyForAction("open-settings")
      if (openSettingsHotkey && matchesHotkey(e, openSettingsHotkey)) {
        e.preventDefault()
        e.stopPropagation()
        handleHotkeyAction("open-settings")
        return
      }

      // Dock keys (⌘J, ⌘⇧\, ⌘⌥1…6, ⌥1…6, ⌘⇧↩): in inputs, the terminal and Monaco too, never in CodeMirror
      if (dockKeysActive) {
        const dockShortcut = matchDockShortcut(e, getHotkeyForAction)
        if (dockShortcut && dockKeyAllowed(dockShortcut, e.target)) {
          e.preventDefault()
          e.stopPropagation()
          handleHotkeyAction(SHORTCUT_TO_ACTION_MAP[dockShortcut])
          return
        }
      }

      // Project commands must not consume keys belonging to dashboard tools.
      if (!workspaceActive) return

      // Check search-in-chat hotkey
      // Skip if focus is inside a file viewer Monaco editor so Cmd+F triggers editor find
      const searchInChatHotkey = getHotkeyForAction("search-in-chat")
      if (searchInChatHotkey && matchesHotkey(e, searchInChatHotkey)) {
        const active = document.activeElement
        const isInFileViewer = active?.closest?.("[data-file-viewer-path]")
        if (!isInFileViewer) {
          e.preventDefault()
          e.stopPropagation()
          handleHotkeyAction("toggle-chat-search")
          return
        }
      }

      // Check file-search hotkey (Cmd+P)
      const fileSearchHotkey = getHotkeyForAction("file-search")
      if (fileSearchHotkey && matchesHotkey(e, fileSearchHotkey)) {
        e.preventDefault()
        e.stopPropagation()
        handleHotkeyAction("file-search")
        return
      }

      // Check open-kanban hotkey (only if feature is enabled)
      if (config.betaKanbanEnabled) {
        const openKanbanHotkey = getHotkeyForAction("open-kanban")
        if (openKanbanHotkey && matchesHotkey(e, openKanbanHotkey)) {
          e.preventDefault()
          e.stopPropagation()
          handleHotkeyAction("open-kanban")
          return
        }
      }

      // Check new-workspace alt hotkey ("C") — only when not in input
      if (!isInputFocused && matchesHotkey(e, "c")) {
        e.preventDefault()
        e.stopPropagation()
        handleHotkeyAction("create-new-agent")
        return
      }
    }

    window.addEventListener("keydown", handleKeyDown, true)
    return () => window.removeEventListener("keydown", handleKeyDown, true)
  }, [enabled, handleHotkeyAction, getHotkeyForAction, config.betaKanbanEnabled, workspaceActive, dockKeysActive])

  // Rule 12: Esc on the page or in a header while a dock is maximized (or level C shows the dock) brings the chat
  // back. Capture phase, so it comes before the chat's stream stop; the docks' own Esc stays with chat-docks.
  React.useEffect(() => {
    if (!enabled || !dockKeysActive) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return
      if (!isScreenLevelTarget(e.target)) return
      if (e.target instanceof Element && e.target.closest(ESC_OVERLAY)) return
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) return
      const fit = appStore.get(chatDockFitAtom)
      if (!fit) return
      const scope = appStore.get(dockScopeAtom)
      const view = resolveDock(appStore.get(dockStateAtomFamily(scope.projectKey)), scope.ctx)
      const action = screenEscapeAction(dockRowLayout(view, fit))
      if (!action) return
      e.preventDefault()
      e.stopPropagation()
      if (action === "unmaximize") appStore.set(dockDispatchAtom, { type: "maximize", dock: null })
      else {
        appStore.set(dockDispatchAtom, { type: "setNarrowSide", side: "chat" })
        requestAnimationFrame(focusChatInput)
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [enabled, dockKeysActive])

  // General hotkey handler for remaining actions
  const actionsWithHotkeys = useMemo(
    () =>
      Object.values(AGENT_ACTIONS).filter(
        (action) =>
          action.hotkey !== undefined &&
          action.id !== "create-new-agent" &&
          action.id !== "toggle-sidebar" &&
          action.id !== "open-shortcuts" &&
          action.id !== "open-settings" &&
          action.id !== "toggle-chat-search" &&
          // Through the registry above (remappable, in inputs too)
          !DOCK_ACTION_IDS.has(action.id),
      ),
    [],
  )

  const hotkeyMappings = useMemo(() => {
    const mappings: Array<{
      actionId: string
      hotkeys: string[]
      isGlobal: boolean
    }> = []

    for (const action of actionsWithHotkeys) {
      if (!action.hotkey) continue
      const shortcutId = ACTION_TO_SHORTCUT_MAP[action.id]
      const custom = shortcutId && config.customHotkeysConfig && isCustomHotkey(shortcutId, config.customHotkeysConfig)
        ? getResolvedHotkey(shortcutId, config.customHotkeysConfig)
        : undefined
      // The user's own keys replace the built-in ones; an empty binding switches the shortcut off.
      const hotkeys = custom !== undefined ? [custom ?? ""] : Array.isArray(action.hotkey) ? action.hotkey : [action.hotkey]
      const isGlobal = GLOBAL_HOTKEYS.has(action.id)
      mappings.push({
        actionId: action.id,
        hotkeys: hotkeys.filter(Boolean) as string[],
        isGlobal,
      })
    }

    return mappings
  }, [actionsWithHotkeys, config.customHotkeysConfig])

  React.useEffect(() => {
    if (!enabled || !workspaceActive) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.target instanceof Element && e.target.closest('[role="dialog"], [role="alertdialog"]'))) return
      const target = e.target as HTMLElement
      const isInInput =
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable

      for (const mapping of hotkeyMappings) {
        if (isInInput && !mapping.isGlobal) continue

        for (const hotkey of mapping.hotkeys) {
          if (matchesHotkey(e, hotkey)) {
            if (preventDefault) {
              e.preventDefault()
              e.stopPropagation()
            }
            handleHotkeyAction(mapping.actionId)
            return
          }
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown, true)
    return () => window.removeEventListener("keydown", handleKeyDown, true)
  }, [enabled, preventDefault, hotkeyMappings, handleHotkeyAction, workspaceActive])

  return {
    executeAction: handleHotkeyAction,
    getAvailableActions: () => getAvailableAgentActions(createActionContext()),
    createActionContext,
  }
}
