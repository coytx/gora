"use client"

import { useCallback, useMemo, useState, useRef, useEffect } from "react"
import { useAtom, useAtomValue } from "jotai"
import { RotateCcw, Search } from "../../../icons/gora"
import { useT } from "../../../lib/i18n"
import type { Translate } from "../../../../shared/i18n"
import { cn } from "../../../lib/utils"
import { CmdIcon, OptionIcon, ShiftIcon, ControlIcon } from "../../ui/icons"
import { Button } from "../../ui/button"
import { IconAction } from "../../ui/icon-action"
import { CollectionEmpty } from "../../../features/settings/settings-collection"
import { SettingsGroup, SettingsRow, SettingsSection } from "../../../features/settings/settings-layout"
import {
  customHotkeysAtom,
  ctrlTabTargetAtom,
  betaKanbanEnabledAtom,
} from "../../../lib/atoms"
import {
  ALL_SHORTCUT_ACTIONS,
  getShortcutsByCategory,
  hotkeyStringToKeys,
  getResolvedHotkey,
  isCustomHotkey,
  isRemappable,
  normalizeHotkey,
  getShortcutAction,
  type ShortcutAction,
  type ShortcutActionId,
  type ShortcutCategory,
  type CustomHotkeysConfig,
} from "../../../lib/hotkeys"
import { usesCtrlAsPrimary } from "../../../lib/utils/platform"
import { useHotkeyRecorder } from "../../../lib/hotkeys/use-hotkey-recorder"

const categoryLabel = (t: Translate, category: ShortcutCategory): string => t(`settingsGeneral.keyboardTab.categories.${category}`)
const localizeShortcut = (t: Translate, action: ShortcutAction): ShortcutAction => ({
  ...action,
  dynamicDescription: action.isDynamic ? t("settingsGeneral.keyboardTab.ctrlTabDependent") : action.dynamicDescription,
})

/**
 * Display a single key in a keyboard shortcut
 */
function ShortcutKey({ keyName, size = "md", isSelected = false }: { keyName: string; size?: "sm" | "md" | "lg"; isSelected?: boolean }) {
  const sizeClasses = {
    sm: "h-5 min-w-5 text-meta px-1",
    md: "h-6 min-w-6 text-meta px-1",
    lg: "h-8 min-w-8 text-caption px-2",
  }

  const iconSizes = {
    sm: "h-3 w-3",
    md: "h-3 w-3",
    lg: "h-4 w-4",
  }

  const baseClasses = cn(
    "inline-flex items-center justify-center rounded-sm border font-[inherit] font-normal",
    sizeClasses[size],
    isSelected
      ? "bg-primary-foreground/20 text-primary-foreground border-primary-foreground/30"
      : "bg-secondary text-secondary-foreground border-muted"
  )

  const lower = keyName.toLowerCase()

  // Off the Mac the keycaps are words: Ctrl (also for the stored "cmd"), Alt, Shift
  if (usesCtrlAsPrimary()) {
    const word = { cmd: "Ctrl", meta: "Ctrl", ctrl: "Ctrl", opt: "Alt", alt: "Alt", shift: "Shift" }[lower]
    if (word) return <kbd className={baseClasses}>{word}</kbd>
  }

  // Modifier keys with icons
  if (lower === "cmd" || lower === "meta") {
    return (
      <kbd className={baseClasses}>
        <CmdIcon className={iconSizes[size]} />
      </kbd>
    )
  }

  if (lower === "opt" || lower === "alt") {
    return (
      <kbd className={baseClasses}>
        <OptionIcon className={iconSizes[size]} />
      </kbd>
    )
  }

  if (lower === "shift") {
    return (
      <kbd className={baseClasses}>
        <ShiftIcon className={iconSizes[size]} />
      </kbd>
    )
  }

  if (lower === "ctrl") {
    return (
      <kbd className={baseClasses}>
        <ControlIcon className={iconSizes[size]} />
      </kbd>
    )
  }

  // Text-based keys
  const displayMap: Record<string, string> = {
    enter: "↵",
    esc: "Esc",
    escape: "Esc",
    backspace: "⌫",
    delete: "⌦",
    tab: "Tab",
    space: "Space",
  }

  const display = displayMap[lower] || keyName.toUpperCase()

  return (
    <kbd className={baseClasses}>
      {display}
    </kbd>
  )
}

function resolveHotkey(action: ShortcutAction, config: CustomHotkeysConfig, ctrlTabTarget: "workspaces" | "agents"): string | null | undefined {
  const isCustom = isCustomHotkey(action.id, config)
  let hotkey = getResolvedHotkey(action.id, config)
  if (action.isDynamic && !isCustom) {
    if (action.id === "quick-switch-workspaces") hotkey = ctrlTabTarget === "workspaces" ? "ctrl+tab" : "opt+ctrl+tab"
    else if (action.id === "quick-switch-agents") hotkey = ctrlTabTarget === "workspaces" ? "opt+ctrl+tab" : "ctrl+tab"
  }
  return hotkey
}

/** One shortcut: its name and the keys. Click the keys to record a new combination in place. */
function ShortcutRow({ action, config, ctrlTabTarget, isRecording, currentKeys, conflictMessage, onStartRecording, onReset }: {
  action: ShortcutAction
  config: CustomHotkeysConfig
  ctrlTabTarget: "workspaces" | "agents"
  isRecording: boolean
  currentKeys: string[]
  conflictMessage: string | null
  onStartRecording: () => void
  onReset: () => void
}) {
  const t = useT()
  const isCustom = isCustomHotkey(action.id, config)
  const currentHotkey = resolveHotkey(action, config, ctrlTabTarget)
  const keys = currentHotkey ? hotkeyStringToKeys(currentHotkey) : []
  const content = isRecording
    ? currentKeys.length > 0
      ? <span className="settings-hotkey-keys">{currentKeys.map((key, index) => <ShortcutKey key={index} keyName={key} size="md" />)}</span>
      : <span>{t("settingsGeneral.keyboardTab.pressKeys")}</span>
    : keys.length > 0
      ? <span className="settings-hotkey-keys">{keys.map((key, index) => <ShortcutKey key={index} keyName={key} size="md" />)}</span>
      : <span>{t("settingsGeneral.keyboardTab.notSet")}</span>
  return (
    <SettingsRow label={action.label} description={conflictMessage ?? (isRecording ? t("settingsGeneral.keyboardTab.recordingHint") : (action.isDynamic && action.dynamicDescription) || undefined)} data-shortcut-id={action.id}>
      <span className="flex items-center gap-1">
        {isCustom && !isRecording && <IconAction label={t("settingsGeneral.keyboardTab.resetToDefault")} onClick={onReset}><RotateCcw aria-hidden="true" className="h-4 w-4" /></IconAction>}
        {!isRemappable(action.id) ? <span className="settings-hotkey-recorder" data-fixed="true" title={t("settingsGeneral.keyboardTab.fixed")}>{content}</span> : <button
          type="button"
          onClick={onStartRecording}
          className="settings-hotkey-recorder"
          data-recording={isRecording || undefined}
          data-conflict={!isRecording && conflictMessage ? true : undefined}
          aria-label={`${t("settingsGeneral.keyboardTab.recordAria")}: ${action.label}`}
        >
          {content}
        </button>}
      </span>
    </SettingsRow>
  )
}

/**
 * Main keyboard settings tab component
 */
export function AgentsKeyboardTab({ embedded = false, active = true, initialSelection }: {
  embedded?: boolean
  active?: boolean
  initialSelection?: { itemId?: string }
} = {}) {
  void embedded
  const t = useT()
  const [customHotkeys, setCustomHotkeys] = useAtom(customHotkeysAtom)
  const [ctrlTabTarget] = useAtom(ctrlTabTargetAtom)
  const betaKanbanEnabled = useAtomValue(betaKanbanEnabledAtom)
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [conflict, setConflict] = useState<{ id: ShortcutActionId; message: string } | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  // A link to one shortcut scrolls to its row.
  useEffect(() => {
    const id = initialSelection?.itemId
    if (!id) return
    rootRef.current?.querySelector<HTMLElement>(`[data-shortcut-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" })
  }, [initialSelection?.itemId])

  // Focus search on "/" hotkey
  useEffect(() => {
    if (!active) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const tag = (e.target as HTMLElement)?.tagName
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
        e.preventDefault()
        searchInputRef.current?.focus()
      }
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [active])

  // Get shortcuts by category, filtering out disabled features
  const shortcutsByCategory = useMemo(() => {
    const source = getShortcutsByCategory()
    const all = Object.fromEntries(Object.entries(source).map(([category, actions]) => [category, actions.map((action) => localizeShortcut(t, action))])) as Record<ShortcutCategory, ShortcutAction[]>
    if (!betaKanbanEnabled) {
      return { ...all, workspaces: all.workspaces.filter(action => action.id !== "open-kanban") }
    }
    return all
  }, [betaKanbanEnabled, t])

  // Filter shortcuts by search query
  const filteredShortcuts = useMemo(() => {
    if (!searchQuery.trim()) return shortcutsByCategory
    const query = searchQuery.toLowerCase()
    const result: Record<ShortcutCategory, ShortcutAction[]> = { general: [], workspaces: [], agents: [] }
    for (const category of Object.keys(shortcutsByCategory) as ShortcutCategory[]) {
      result[category] = shortcutsByCategory[category].filter(action =>
        action.label.toLowerCase().includes(query) || getShortcutAction(action.id)?.label.toLowerCase().includes(query)
      )
    }
    return result
  }, [shortcutsByCategory, searchQuery])

  const hasCustomHotkeys = useMemo(() => Object.keys(customHotkeys.bindings).length > 0, [customHotkeys])

  const handleCancel = useCallback(() => { setRecordingId(null) }, [])

  // Check if a hotkey would conflict with another action
  const checkConflict = useCallback((hotkey: string, currentActionId: ShortcutActionId): ShortcutAction | null => {
    const normalizedNew = normalizeHotkey(hotkey)
    for (const action of ALL_SHORTCUT_ACTIONS) {
      if (action.id === currentActionId) continue
      const existingHotkey = getResolvedHotkey(action.id, customHotkeys)
      if (existingHotkey && normalizeHotkey(existingHotkey) === normalizedNew) return action
    }
    return null
  }, [customHotkeys])

  // Record a hotkey for the row being edited
  const handleRecord = useCallback((hotkey: string) => {
    if (!recordingId) return
    const conflictingAction = checkConflict(hotkey, recordingId)
    if (conflictingAction) {
      const id = recordingId
      setConflict({ id, message: t("settingsGeneral.keyboardTab.conflict", { name: localizeShortcut(t, conflictingAction).label }) })
      setRecordingId(null)
      setTimeout(() => { setConflict((current) => (current?.id === id ? null : current)) }, 2500)
      return
    }
    setCustomHotkeys((prev) => ({ ...prev, bindings: { ...prev.bindings, [recordingId]: hotkey } }))
    setConflict(null)
    // Delay to let atom update propagate before exiting recording mode
    setTimeout(() => { setRecordingId(null) }, 50)
  }, [recordingId, setCustomHotkeys, checkConflict, t])

  const { currentKeys } = useHotkeyRecorder({ onRecord: handleRecord, onCancel: handleCancel, isRecording: Boolean(recordingId) && active })

  // Click outside the recording row cancels
  useEffect(() => {
    if (!recordingId) return
    const handleClickOutside = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.(".settings-hotkey-recorder[data-recording]")) setRecordingId(null)
    }
    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [recordingId])

  const handleReset = useCallback((id: ShortcutActionId) => {
    setCustomHotkeys((prev) => {
      const { [id]: _, ...rest } = prev.bindings
      return { ...prev, bindings: rest }
    })
  }, [setCustomHotkeys])

  const handleResetAll = useCallback(() => { setCustomHotkeys({ version: 1, bindings: {} }) }, [setCustomHotkeys])

  const totalShortcuts = useMemo(() => Object.values(filteredShortcuts).reduce((sum, arr) => sum + arr.length, 0), [filteredShortcuts])

  return (
    <div ref={rootRef} className="settings-form space-y-6">
      <label className="settings-collection-search">
        <Search aria-hidden="true" />
        <input ref={searchInputRef} type="text" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder={t("settingsGeneral.keyboardTab.searchPlaceholder")} aria-label={t("settingsGeneral.keyboardTab.searchLabel")} />
      </label>
      {totalShortcuts === 0 ? (
        <CollectionEmpty title={t("settingsGeneral.keyboardTab.noResults")} description={t("settingsGeneral.keyboardTab.noResultsHint")} />
      ) : (["general", "workspaces", "agents"] as ShortcutCategory[]).map((category) => {
        const actions = filteredShortcuts[category]
        if (actions.length === 0) return null
        return (
          <SettingsSection key={category} title={categoryLabel(t, category)}>
            <SettingsGroup>
              {actions.map((action) => (
                <ShortcutRow
                  key={action.id}
                  action={action}
                  config={customHotkeys}
                  ctrlTabTarget={ctrlTabTarget}
                  isRecording={recordingId === action.id}
                  currentKeys={currentKeys}
                  conflictMessage={conflict?.id === action.id ? conflict.message : null}
                  onStartRecording={() => { setConflict(null); setRecordingId(action.id) }}
                  onReset={() => handleReset(action.id)}
                />
              ))}
            </SettingsGroup>
          </SettingsSection>
        )
      })}
      {hasCustomHotkeys && <div><Button variant="ghost" size="sm" className="text-muted-foreground" onClick={handleResetAll}><RotateCcw aria-hidden="true" className="h-4 w-4 mr-2" />{t("settingsGeneral.keyboardTab.resetAll")}</Button></div>}
    </div>
  )
}
