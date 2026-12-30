import type {
  ShortcutAction,
  ShortcutActionId,
  ShortcutCategory,
  CustomHotkeysConfig,
  ShortcutConflict,
  DockShortcutTab,
  DockTabShortcutId,
} from "./types"
import { isWebBuild, shortcutLabel } from "../utils/platform"
import { translate } from "../i18n"

// ============================================
// DOCK KEYS (spec section 4)
// ============================================

/** The right-dock tabs with a key, the digit of each (⌘⌥<digit>) and its label. */
const DOCK_SHORTCUT_TABS: ReadonlyArray<{ tab: DockShortcutTab; digit: number }> = [
  { tab: "details", digit: 1 },
  { tab: "changes", digit: 2 },
  { tab: "files", digit: 3 },
  { tab: "tasks", digit: 4 },
  { tab: "preview", digit: 5 },
  { tab: "plan", digit: 6 },
]
const dockTabName = (tab: DockShortcutTab) => translate(`core.shortcuts.dockTabs.${tab}`)

/** The shortcut id of each dock tab: show it (⌘⌥<digit>), or hide it when it is on screen. */
export const DOCK_TAB_SHORTCUTS: Readonly<Record<DockShortcutTab, { readonly open: DockTabShortcutId }>> = {
  details: { open: "dock-details" },
  // «Изменения» keeps the id it had on ⌘D, so a custom binding of it carries over
  changes: { open: "open-diff" },
  files: { open: "dock-files" },
  tasks: { open: "dock-tasks" },
  preview: { open: "dock-preview" },
  plan: { open: "dock-plan" },
}

const DOCK_SHORTCUT_ACTIONS: ShortcutAction[] = [
  ...DOCK_SHORTCUT_TABS.map(({ tab, digit }): ShortcutAction => ({
    id: DOCK_TAB_SHORTCUTS[tab].open,
    get label() { return translate("core.shortcuts.dockPanel", { name: dockTabName(tab) }) },
    category: "agents",
    defaultKeys: ["cmd", "opt", String(digit)],
  })),
  {
    id: "dock-maximize",
    get label() { return translate("core.shortcuts.dockMaximize") },
    category: "agents",
    defaultKeys: ["cmd", "shift", "Enter"],
  },
  {
    // The letter key of «Превью», next to ⌘⌥5 (free in the registry and in the app menu)
    id: "dock-preview-quick",
    get label() { return translate("core.shortcuts.dockPreviewQuick") },
    category: "agents",
    defaultKeys: ["cmd", "opt", "P"],
  },
  {
    // Fold the focused group of the dock to an icon rail (⌘⌥\\ is free in the registry and in the app menu)
    id: "dock-collapse-group",
    get label() { return translate("core.shortcuts.dockCollapseGroup") },
    category: "agents",
    defaultKeys: ["cmd", "opt", "\\"],
  },
]

/**
 * Master registry of all configurable shortcut actions
 * This is the single source of truth for default shortcuts
 */
export const ALL_SHORTCUT_ACTIONS: ShortcutAction[] = [
  // ============================================
  // GENERAL
  // ============================================
  {
    id: "show-shortcuts",
    get label() { return translate("core.shortcuts.showShortcuts") },
    category: "general",
    defaultKeys: ["?"],
  },
  {
    id: "open-settings",
    get label() { return translate("core.shortcuts.openSettings") },
    category: "general",
    defaultKeys: ["cmd", ","],
  },
  {
    id: "toggle-sidebar",
    get label() { return translate("core.shortcuts.toggleSidebar") },
    category: "general",
    defaultKeys: ["cmd", "\\"],
  },
  {
    id: "undo-archive",
    get label() { return translate("core.shortcuts.undoArchive") },
    category: "general",
    defaultKeys: ["cmd", "Z"],
  },

  // ============================================
  // WORKSPACES
  // ============================================
  {
    id: "toggle-details",
    get label() { return translate("core.shortcuts.toggleDetails") },
    category: "workspaces",
    defaultKeys: ["cmd", "shift", "\\"],
  },
  {
    id: "new-workspace",
    get label() { return translate("core.shortcuts.newWorkspace") },
    category: "workspaces",
    defaultKeys: ["cmd", "N"],
    altKeys: ["C"],
  },
  {
    id: "search-workspaces",
    get label() { return translate("core.shortcuts.searchWorkspaces") },
    category: "workspaces",
    defaultKeys: ["cmd", "K"],
  },
  {
    id: "archive-workspace",
    get label() { return translate("core.shortcuts.archiveWorkspace") },
    category: "workspaces",
    defaultKeys: ["cmd", "E"],
  },
  {
    id: "quick-switch-workspaces",
    get label() { return translate("core.shortcuts.quickSwitchWorkspaces") },
    category: "workspaces",
    defaultKeys: ["ctrl", "Tab"],
    isDynamic: true,
    get dynamicDescription() { return translate("core.shortcuts.quickSwitchHint") },
  },
  {
    id: "open-kanban",
    get label() { return translate("core.shortcuts.openKanban") },
    category: "workspaces",
    defaultKeys: ["cmd", "shift", "K"],
  },

  // ============================================
  // AGENTS
  // ============================================
  {
    id: "new-agent",
    get label() { return translate("core.shortcuts.newAgent") },
    category: "agents",
    defaultKeys: ["cmd", "T"],
  },
  {
    id: "new-agent-split",
    get label() { return translate("core.shortcuts.newAgentSplit") },
    category: "agents",
    defaultKeys: ["cmd", "shift", "T"],
  },
  {
    id: "search-chats",
    get label() { return translate("core.shortcuts.searchChats") },
    category: "agents",
    defaultKeys: ["/"],
  },
  {
    id: "search-in-chat",
    get label() { return translate("core.shortcuts.searchInChat") },
    category: "agents",
    defaultKeys: ["cmd", "F"],
  },
  {
    id: "archive-agent",
    get label() { return translate("core.shortcuts.archiveAgent") },
    category: "agents",
    defaultKeys: ["cmd", "W"],
  },
  {
    id: "quick-switch-agents",
    get label() { return translate("core.shortcuts.quickSwitchAgents") },
    category: "agents",
    defaultKeys: ["opt", "ctrl", "Tab"],
    isDynamic: true,
    get dynamicDescription() { return translate("core.shortcuts.quickSwitchHint") },
  },
  {
    id: "prev-agent",
    get label() { return translate("core.shortcuts.prevAgent") },
    category: "agents",
    defaultKeys: ["cmd", "["],
  },
  {
    id: "next-agent",
    get label() { return translate("core.shortcuts.nextAgent") },
    category: "agents",
    defaultKeys: ["cmd", "]"],
  },
  {
    id: "focus-input",
    get label() { return translate("core.shortcuts.focusInput") },
    category: "agents",
    defaultKeys: ["Enter"],
  },
  {
    id: "toggle-focus",
    get label() { return translate("core.shortcuts.toggleFocus") },
    category: "agents",
    defaultKeys: ["cmd", "Esc"],
  },
  {
    id: "stop-generation",
    get label() { return translate("core.shortcuts.stopGeneration") },
    category: "agents",
    defaultKeys: ["Esc"],
    altKeys: ["ctrl", "C"],
  },
  {
    id: "switch-model",
    get label() { return translate("core.shortcuts.switchModel") },
    category: "agents",
    defaultKeys: ["cmd", "/"],
  },
  {
    id: "toggle-terminal",
    get label() { return translate("core.shortcuts.toggleTerminal") },
    category: "agents",
    defaultKeys: ["cmd", "J"],
  },
  // ⌘D belongs to the Hub (agents-layout); «Изменения» ("open-diff") is ⌘⌥2 among the dock keys
  ...DOCK_SHORTCUT_ACTIONS,
  {
    id: "create-pr",
    get label() { return translate("core.shortcuts.createPr") },
    category: "agents",
    defaultKeys: [],
  },
  {
    id: "file-search",
    get label() { return translate("core.shortcuts.fileSearch") },
    category: "agents",
    defaultKeys: ["cmd", "P"],
  },
  {
    id: "voice-input",
    get label() { return translate("core.shortcuts.voiceInput") },
    category: "agents",
    defaultKeys: ["ctrl", "opt"],
  },

  // ============================================
  // WORKSPACES (additional)
  // ============================================
  {
    id: "open-in-editor",
    get label() { return translate("core.shortcuts.openInEditor") },
    category: "workspaces",
    defaultKeys: ["cmd", "O"],
  },
  {
    id: "open-file-in-editor",
    get label() { return translate("core.shortcuts.openFileInEditor") },
    category: "agents",
    defaultKeys: ["cmd", "shift", "O"],
  },
]

/** How a default binding is written in a tooltip, e.g. "dock-files" -> "⌘⌥3". */
export function defaultHotkeyDisplay(actionId: ShortcutActionId): string | null {
  const action = getShortcutAction(actionId)
  if (!action || action.defaultKeys.length === 0) return null
  return keysToDisplay(action.defaultKeys)
}

/**
 * Get shortcuts grouped by category
 */
/** Opening a file in a local editor needs this Mac; the web build leaves these out of the list. */
const WEB_HIDDEN_SHORTCUTS: ReadonlySet<string> = new Set(["open-in-editor", "open-file-in-editor"])

export function getShortcutsByCategory(): Record<ShortcutCategory, ShortcutAction[]> {
  const shown = ALL_SHORTCUT_ACTIONS.filter((a) => !(isWebBuild() && WEB_HIDDEN_SHORTCUTS.has(a.id)))
  return {
    general: shown.filter((a) => a.category === "general"),
    workspaces: shown.filter((a) => a.category === "workspaces"),
    agents: shown.filter((a) => a.category === "agents"),
  }
}

/**
 * Get a shortcut action by ID
 */
export function getShortcutAction(id: ShortcutActionId): ShortcutAction | undefined {
  return ALL_SHORTCUT_ACTIONS.find((a) => a.id === id)
}

/**
 * Convert keys array to hotkey string
 * e.g., ["cmd", "shift", "N"] -> "cmd+shift+n"
 */
export function keysToHotkeyString(keys: string[]): string {
  return keys.map((k) => k.toLowerCase()).join("+")
}

/**
 * Convert hotkey string to keys array
 * e.g., "cmd+shift+n" -> ["cmd", "shift", "N"]
 */
export function hotkeyStringToKeys(hotkey: string): string[] {
  return hotkey.split("+").map((part) => {
    const lower = part.toLowerCase()
    // Capitalize non-modifier keys
    if (!["cmd", "ctrl", "opt", "alt", "shift", "meta"].includes(lower)) {
      return part.toUpperCase()
    }
    return lower
  })
}

/**
 * Shortcuts whose key is read from the user's settings. Every other one is listened to by its own fixed handler
 * (⌘Z, ⌘K, ⌃Tab, Esc…), so the settings page shows its keys without offering to change them. Teach the handler to read
 * `getResolvedHotkey` before adding an id here.
 */
const REMAPPABLE = new Set<ShortcutActionId>([
  "show-shortcuts", "open-settings", "toggle-sidebar", "toggle-details", "open-kanban", "search-in-chat", "file-search", "voice-input",
  "open-in-editor", "open-file-in-editor", "toggle-terminal", "open-diff",
  "dock-details", "dock-files", "dock-tasks", "dock-preview", "dock-plan", "dock-maximize", "dock-preview-quick", "dock-collapse-group",
])
export const isRemappable = (actionId: ShortcutActionId): boolean => REMAPPABLE.has(actionId)

/**
 * Get the resolved hotkey for an action considering custom overrides
 */
export function getResolvedHotkey(
  actionId: ShortcutActionId,
  config: CustomHotkeysConfig
): string | null {
  const customHotkey = isRemappable(actionId) ? config.bindings[actionId] : undefined

  // If explicitly set (including to a custom value), use it
  if (customHotkey !== undefined) {
    return customHotkey
  }

  // Otherwise use default
  const action = getShortcutAction(actionId)
  if (!action) return null

  return keysToHotkeyString(action.defaultKeys)
}

/**
 * Get the resolved keys array for an action
 */
export function getResolvedKeys(
  actionId: ShortcutActionId,
  config: CustomHotkeysConfig
): string[] | null {
  const hotkey = getResolvedHotkey(actionId, config)
  if (!hotkey) return null
  return hotkeyStringToKeys(hotkey)
}

/**
 * Check if an action has a custom (non-default) hotkey
 */
export function isCustomHotkey(
  actionId: ShortcutActionId,
  config: CustomHotkeysConfig
): boolean {
  return isRemappable(actionId) && config.bindings[actionId] !== undefined
}

/**
 * Normalize a hotkey string for comparison
 * Handles modifier order and case
 */
export function normalizeHotkey(hotkey: string): string {
  const parts = hotkey.toLowerCase().split("+")

  // Define modifier order
  const modifierOrder = ["cmd", "meta", "ctrl", "opt", "alt", "shift"]

  const modifiers = parts.filter((p) =>
    ["cmd", "meta", "ctrl", "opt", "alt", "shift"].includes(p)
  )
  const key = parts.filter(
    (p) => !["cmd", "meta", "ctrl", "opt", "alt", "shift"].includes(p)
  )[0]

  // Sort modifiers
  modifiers.sort(
    (a, b) => modifierOrder.indexOf(a) - modifierOrder.indexOf(b)
  )

  // Normalize alt/opt
  const normalizedMods = modifiers.map((m) => (m === "alt" ? "opt" : m))
  // Normalize meta to cmd
  const finalMods = normalizedMods.map((m) => (m === "meta" ? "cmd" : m))

  return [...finalMods, key].join("+")
}

/**
 * Detect conflicts in hotkey configuration
 * Returns a map of actionId to array of conflicting actionIds
 */
export function detectConflicts(
  config: CustomHotkeysConfig
): Map<ShortcutActionId, ShortcutConflict> {
  const conflicts = new Map<ShortcutActionId, ShortcutConflict>()
  const hotkeyToActions = new Map<string, ShortcutActionId[]>()

  // Build map of normalized hotkey -> action IDs
  for (const action of ALL_SHORTCUT_ACTIONS) {
    const hotkey = getResolvedHotkey(action.id, config)
    if (!hotkey) continue

    const normalized = normalizeHotkey(hotkey)
    const existing = hotkeyToActions.get(normalized) || []
    existing.push(action.id)
    hotkeyToActions.set(normalized, existing)

    // Also check altKeys if they exist and not customized
    if (action.altKeys && !isCustomHotkey(action.id, config)) {
      const altNormalized = normalizeHotkey(keysToHotkeyString(action.altKeys))
      const altExisting = hotkeyToActions.get(altNormalized) || []
      altExisting.push(action.id)
      hotkeyToActions.set(altNormalized, altExisting)
    }
  }

  // Find conflicts (hotkeys with multiple actions)
  for (const [hotkey, actionIds] of hotkeyToActions) {
    if (actionIds.length > 1) {
      for (const actionId of actionIds) {
        conflicts.set(actionId, {
          actionId,
          conflictingActionIds: actionIds.filter((id) => id !== actionId),
          hotkey,
        })
      }
    }
  }

  return conflicts
}

/**
 * Display mapping for special keys
 */
const KEY_DISPLAY_MAP: Record<string, string> = {
  cmd: "⌘",
  meta: "⌘",
  ctrl: "⌃",
  opt: "⌥",
  alt: "⌥",
  shift: "⇧",
  enter: "↵",
  backspace: "⌫",
  delete: "⌦",
  escape: "Esc",
  esc: "Esc",
  tab: "Tab",
  space: "Space",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
}

/**
 * Convert a key to its display format
 */
export function keyToDisplay(key: string): string {
  const lower = key.toLowerCase()
  return KEY_DISPLAY_MAP[lower] || key.toUpperCase()
}

/**
 * Convert a hotkey string to display format
 * e.g., "cmd+shift+n" -> "⌘⇧N"
 */
export function hotkeyToDisplay(hotkey: string): string {
  return shortcutLabel(hotkey
    .split("+")
    .map((part) => keyToDisplay(part))
    .join(""))
}

/**
 * Convert keys array to display format
 * e.g., ["cmd", "shift", "N"] -> "⌘⇧N"
 */
export function keysToDisplay(keys: string[]): string {
  return shortcutLabel(keys.map((k) => keyToDisplay(k)).join(""))
}

/**
 * Category labels for UI
 */
export const CATEGORY_LABELS: Record<ShortcutCategory, string> = {
  get general() { return translate("core.shortcuts.categories.general") },
  get workspaces() { return translate("core.shortcuts.categories.workspaces") },
  get agents() { return translate("core.shortcuts.categories.agents") },
}
