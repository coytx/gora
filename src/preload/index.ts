import type { Locale } from "../shared/i18n"
import { createIosSimulatorPreloadBridge } from "./ios-simulator"
import { contextBridge, ipcRenderer, webUtils } from "electron"
import { createSecretStoragePreloadApi } from "./secret-storage"
import { exposeElectronTRPC } from "trpc-electron/main"
import { createMacExecutorPreloadBridge } from "./mac-executor"
import { createVaultPreloadApi } from "./vault"
import { createFilesPreloadApi } from "./files"
import { createChatFilesPreloadApi } from "./chat-files"
import { createPerfPreloadApi } from "./perf"
import { createFigmaImportPreloadApi } from "./figma-import"
import type { UpdateChannel } from "../shared/updates"
import type { LocalCheckResult, OnboardingPatch, OnboardingState } from "../shared/onboarding"
import type { UpdaterStatus } from "../main/updater/updater"
import { forcedUiLang, isDemoMode } from "../shared/demo-mode"
import { RUN_STATUS_CHANGED_CHANNEL, type RunStatusChangedPayload } from "../shared/run-status-events"
import { CHAT_MESSAGES_CHANGED_CHANNEL, type ChatMessagesChangedPayload } from "../shared/chat-events"
import { LIMITS_ALERT_CHANNEL, LIMITS_CHANGED_CHANNEL, type LimitAlert, type LimitsOverview } from "../shared/usage-limits"
import { DOCUMENT_CLOSE_PREPARE, DOCUMENT_CLOSE_ACK, DOCUMENT_CLOSE_CANCEL, type DocumentCloseApi } from "../shared/document-close"
import {
  BOARD_CHANGED_CHANNEL,
  BOARD_NETWORK_STATE_CHANNEL,
  type BoardChangedPayload,
} from "../shared/board-sync-events"

// Expose tRPC IPC bridge for type-safe communication
exposeElectronTRPC()
// The Mac executor exists on the Mac only: elsewhere the window has no `macExecutor`, so it never asks for it
if (process.platform === "darwin") contextBridge.exposeInMainWorld("macExecutor", createMacExecutorPreloadBridge(ipcRenderer))
// The iOS Simulator only runs on macOS; the Preview panel's iPhone mode asks for it there
if (process.platform === "darwin") contextBridge.exposeInMainWorld("iosSimulator", createIosSimulatorPreloadBridge(ipcRenderer))
contextBridge.exposeInMainWorld("goraSecrets", createSecretStoragePreloadApi(ipcRenderer))
contextBridge.exposeInMainWorld("vaultOwner", createVaultPreloadApi(ipcRenderer))
contextBridge.exposeInMainWorld("goraFiles", createFilesPreloadApi(ipcRenderer))
contextBridge.exposeInMainWorld("goraChatFiles", createChatFilesPreloadApi(ipcRenderer))
contextBridge.exposeInMainWorld("goraPerf", createPerfPreloadApi(ipcRenderer))
contextBridge.exposeInMainWorld("goraFigmaImport", createFigmaImportPreloadApi(ipcRenderer))

const reportBoardNetworkState = () => {
  ipcRenderer.send(BOARD_NETWORK_STATE_CHANNEL, navigator.onLine)
}
window.addEventListener("online", reportBoardNetworkState)
window.addEventListener("offline", reportBoardNetworkState)
queueMicrotask(reportBoardNetworkState)

// Expose webUtils for file path access in drag and drop
contextBridge.exposeInMainWorld("webUtils", {
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
})

// Demo mode (GORA_DEMO=1, an isolated instance for landing recordings): the
// renderer can tell from `window.goraDemo`. The preload runs unsandboxed, so it
// sees the environment the app was launched with.
if (isDemoMode()) {
  contextBridge.exposeInMainWorld("goraDemo", { enabled: true })
}

// Expose analytics force flag for testing
if (process.env.FORCE_ANALYTICS === "true") {
  contextBridge.exposeInMainWorld("__FORCE_ANALYTICS__", true)
}

// Expose desktop-specific APIs
contextBridge.exposeInMainWorld("desktopApi", {
  // Platform info
  platform: process.platform,
  arch: process.arch,
  // The interface language, for the Mac-side process's own texts (menus, dialogs, notifications).
  setUiLocale: (locale: Locale) => ipcRenderer.invoke("i18n:set-locale", locale),
  // Interface language forced for this run (GORA_UI_LANG=en|ru); a demo instance (GORA_DEMO=1) is English unless GORA_UI_LANG says otherwise.
  uiLang: forcedUiLang(process.env),
  /** GORA_ISSUES_URL: where «Сообщить об ошибке» opens the new-issue form (default: the public repository). */
  issuesUrl: process.env.GORA_ISSUES_URL || undefined,
  getVersion: () => ipcRenderer.invoke("app:version"),
  // Auto-update (main/updater): status, actions and a live feed of status changes.
  updater: {
    status: () => ipcRenderer.invoke("updater:status"),
    check: () => ipcRenderer.invoke("updater:check"),
    install: () => ipcRenderer.invoke("updater:install"),
    rollback: () => ipcRenderer.invoke("updater:rollback"),
    setChannel: (channel: "stable" | "beta" | "server") => ipcRenderer.invoke("updater:set-channel", channel),
    setSource: (source: "auto" | "server" | "github") => ipcRenderer.invoke("updater:set-source", source),
    setInstallOnQuit: (value: boolean) => ipcRenderer.invoke("updater:set-install-on-quit", value),
    onChanged: (callback: (status: UpdaterStatus) => void) => {
      const handler = (_event: unknown, status: UpdaterStatus) => callback(status)
      ipcRenderer.on("updater:status-changed", handler)
      return () => { ipcRenderer.removeListener("updater:status-changed", handler) }
    },
  },
  isPackaged: () => ipcRenderer.invoke("app:isPackaged"),

  // Window controls
  windowMinimize: () => ipcRenderer.invoke("window:minimize"),
  windowMaximize: () => ipcRenderer.invoke("window:maximize"),
  windowClose: () => ipcRenderer.invoke("window:close"),
  documentClose: {
    onPrepare: callback => {
      const handler = (_event: unknown, id: string) => callback(id)
      ipcRenderer.on(DOCUMENT_CLOSE_PREPARE, handler)
      return () => { ipcRenderer.removeListener(DOCUMENT_CLOSE_PREPARE, handler) }
    },
    onCancel: callback => {
      const handler = (_event: unknown, id: string) => callback(id)
      ipcRenderer.on(DOCUMENT_CLOSE_CANCEL, handler)
      return () => { ipcRenderer.removeListener(DOCUMENT_CLOSE_CANCEL, handler) }
    },
    acknowledge: result => ipcRenderer.send(DOCUMENT_CLOSE_ACK, result),
  } satisfies DocumentCloseApi,
  windowIsMaximized: () => ipcRenderer.invoke("window:is-maximized"),
  windowToggleFullscreen: () => ipcRenderer.invoke("window:toggle-fullscreen"),
  windowIsFullscreen: () => ipcRenderer.invoke("window:is-fullscreen"),
  setTrafficLightVisibility: (visible: boolean) =>
    ipcRenderer.invoke("window:set-traffic-light-visibility", visible),

  // Windows-specific: Frame preference (native vs frameless)
  setWindowFramePreference: (useNativeFrame: boolean) =>
    ipcRenderer.invoke("window:set-frame-preference", useNativeFrame),
  getWindowFrameState: () => ipcRenderer.invoke("window:get-frame-state"),

  // Window events
  onFullscreenChange: (callback: (isFullscreen: boolean) => void) => {
    const handler = (_event: unknown, isFullscreen: boolean) => callback(isFullscreen)
    ipcRenderer.on("window:fullscreen-change", handler)
    return () => ipcRenderer.removeListener("window:fullscreen-change", handler)
  },
  onFocusChange: (callback: (isFocused: boolean) => void) => {
    const handler = (_event: unknown, isFocused: boolean) => callback(isFocused)
    ipcRenderer.on("window:focus-change", handler)
    return () => ipcRenderer.removeListener("window:focus-change", handler)
  },

  // Zoom controls
  zoomIn: () => ipcRenderer.invoke("window:zoom-in"),
  zoomOut: () => ipcRenderer.invoke("window:zoom-out"),
  zoomReset: () => ipcRenderer.invoke("window:zoom-reset"),
  getZoom: () => ipcRenderer.invoke("window:get-zoom"),

  // Multi-window
  newWindow: (options?: { chatId?: string; subChatId?: string }) =>
    ipcRenderer.invoke("window:new", options) as Promise<{ blocked: boolean } | void>,
  setWindowTitle: (title: string) => ipcRenderer.invoke("window:set-title", title),
  // Dark «liquid glass»: the macOS window material (hud = dark frosted, under-window = the default)
  setGlass: (on: boolean) => ipcRenderer.invoke("window:set-glass", on),

  // Chat ownership — prevent same chat open in multiple windows
  claimChat: (chatId: string) =>
    ipcRenderer.invoke("chat:claim", chatId) as Promise<{ ok: true } | { ok: false; ownerStableId: string }>,
  releaseChat: (chatId: string) => ipcRenderer.invoke("chat:release", chatId) as Promise<void>,
  focusChatOwner: (chatId: string) =>
    ipcRenderer.invoke("chat:focus-owner", chatId) as Promise<boolean>,

  // DevTools
  toggleDevTools: () => ipcRenderer.invoke("window:toggle-devtools"),
  unlockDevTools: () => ipcRenderer.invoke("window:unlock-devtools"),

  // Analytics
  // Native features
  setBadge: (count: number | null) => ipcRenderer.invoke("app:set-badge", count),
  setBadgeIcon: (imageData: string | null) => ipcRenderer.invoke("app:set-badge-icon", imageData),
  showNotification: (options: { title: string; body: string }) =>
    ipcRenderer.invoke("app:show-notification", options),
  showActionNotification: (options: { tag: string; title: string; body: string; actions: Array<{ id: string; label: string }> }) =>
    ipcRenderer.invoke("app:show-action-notification", options),
  onNotificationAction: (callback: (event: { tag: string; actionId: string }) => void) => {
    const handler = (_event: unknown, payload: { tag: string; actionId: string }) => callback(payload)
    ipcRenderer.on("app:notification-action", handler)
    return () => { ipcRenderer.removeListener("app:notification-action", handler) }
  },
  openExternal: (url: string) => ipcRenderer.invoke("shell:open-external", url),

  // API base URL (for fetch requests to server)
  getApiBaseUrl: () => ipcRenderer.invoke("app:get-api-base-url"),

  // Clipboard
  clipboardWrite: (text: string) => ipcRenderer.invoke("clipboard:write", text),
  clipboardRead: () => ipcRenderer.invoke("clipboard:read"),

  // Save file with native dialog
  saveFile: (options: { base64Data: string; filename: string; filters?: { name: string; extensions: string[] }[] }) =>
    ipcRenderer.invoke("dialog:save-file", options) as Promise<{ success: boolean; filePath?: string }>,

  // Local profile methods
  getUser: () => ipcRenderer.invoke("auth:get-user"),
  isAuthenticated: () => ipcRenderer.invoke("auth:is-authenticated"),
  updateUser: (updates: { name?: string }) => ipcRenderer.invoke("auth:update-user", updates),

  // First-run wizard and tour state of this Mac (userData/onboarding.json)
  getOnboarding: () => ipcRenderer.invoke("onboarding:get"),
  updateOnboarding: (patch: OnboardingPatch) => ipcRenderer.invoke("onboarding:update", patch),
  restartOnboardingWizard: () => ipcRenderer.invoke("onboarding:restart-wizard"),
  restartOnboardingTour: () => ipcRenderer.invoke("onboarding:restart-tour"),
  onboardingLocalCheck: () => ipcRenderer.invoke("onboarding:local-check"),

  // Signed fetch - proxies through main process (no CORS issues)
  signedFetch: (
    url: string,
    options?: { method?: string; body?: string; headers?: Record<string, string> },
  ) =>
    ipcRenderer.invoke("api:signed-fetch", url, options) as Promise<{
      ok: boolean
      status: number
      data: unknown
      error: string | null
    }>,

  // Streaming fetch - for SSE responses (chat streaming)
  streamFetch: (
    streamId: string,
    url: string,
    options?: { method?: string; body?: string; headers?: Record<string, string> },
  ) =>
    ipcRenderer.invoke("api:stream-fetch", streamId, url, options) as Promise<{
      ok: boolean
      status: number
      error?: string
    }>,

  // Stream event listeners
  onStreamChunk: (streamId: string, callback: (chunk: Uint8Array) => void) => {
    const handler = (_event: unknown, chunk: Uint8Array) => callback(chunk)
    ipcRenderer.on(`stream:${streamId}:chunk`, handler)
    return () => ipcRenderer.removeListener(`stream:${streamId}:chunk`, handler)
  },
  onStreamDone: (streamId: string, callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on(`stream:${streamId}:done`, handler)
    return () => ipcRenderer.removeListener(`stream:${streamId}:done`, handler)
  },
  onStreamError: (streamId: string, callback: (error: string) => void) => {
    const handler = (_event: unknown, error: string) => callback(error)
    ipcRenderer.on(`stream:${streamId}:error`, handler)
    return () => ipcRenderer.removeListener(`stream:${streamId}:error`, handler)
  },

  // Shortcut events (from main process menu accelerators)
  onShortcutNewAgent: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on("shortcut:new-agent", handler)
    return () => ipcRenderer.removeListener("shortcut:new-agent", handler)
  },
  onShortcutReportBug: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on("shortcut:report-bug", handler)
    return () => ipcRenderer.removeListener("shortcut:report-bug", handler)
  },
  onShortcutOpenSettings: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on("shortcut:open-settings", handler)
    return () => ipcRenderer.removeListener("shortcut:open-settings", handler)
  },

  // File change events (from Claude Write/Edit tools)
  onFileChanged: (callback: (data: { filePath: string; type: string; subChatId: string }) => void) => {
    const handler = (_event: unknown, data: { filePath: string; type: string; subChatId: string }) => callback(data)
    ipcRenderer.on("file-changed", handler)
    return () => ipcRenderer.removeListener("file-changed", handler)
  },

  // Git status change events (from file watcher)
  onGitStatusChanged: (callback: (data: { worktreePath: string; changes: Array<{ path: string; type: "add" | "change" | "unlink" }> }) => void) => {
    const handler = (_event: unknown, data: { worktreePath: string; changes: Array<{ path: string; type: "add" | "change" | "unlink" }> }) => callback(data)
    ipcRenderer.on("git:status-changed", handler)
    return () => ipcRenderer.removeListener("git:status-changed", handler)
  },

  // Worktree setup failure events
  onWorktreeSetupFailed: (callback: (data: { kind: "create-failed" | "setup-failed" | "git-missing"; message: string; projectId: string }) => void) => {
    const handler = (_event: unknown, data: { kind: "create-failed" | "setup-failed" | "git-missing"; message: string; projectId: string }) => callback(data)
    ipcRenderer.on("worktree:setup-failed", handler)
    return () => ipcRenderer.removeListener("worktree:setup-failed", handler)
  },

  // Life CRM mutations (Hub tools / other windows)
  onLifeChanged: (callback: (data: { domain: "diary" | "habits"; action?: string; at?: number }) => void) => {
    const handler = (
      _event: unknown,
      data: { domain: "diary" | "habits"; action?: string; at?: number },
    ) => callback(data)
    ipcRenderer.on("life:changed", handler)
    return () => ipcRenderer.removeListener("life:changed", handler)
  },

  // Workspace mutations can originate in any main-process agent session/window.
  onWorkspacesChanged: (callback: (data: { action: "created"; workspaceId: string; projectId: string; at: number }) => void) => {
    const handler = (
      _event: unknown,
      data: { action: "created"; workspaceId: string; projectId: string; at: number },
    ) => callback(data)
    ipcRenderer.on("workspace:changed", handler)
    return () => ipcRenderer.removeListener("workspace:changed", handler)
  },

  // CAPTURE Board mutations and main-process remote sync updates.
  onBoardsChanged: (callback: (data: BoardChangedPayload) => void) => {
    const handler = (_event: unknown, data: BoardChangedPayload) => callback(data)
    ipcRenderer.on(BOARD_CHANGED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(BOARD_CHANGED_CHANNEL, handler)
  },

  // The owner's modules or section rail changed (this window, another device or the agent).
  onModulesChanged: (callback: (data: { revision: number; at: number }) => void) => {
    const handler = (_event: unknown, data: { revision: number; at: number }) => callback(data)
    ipcRenderer.on("modules:changed", handler)
    return () => ipcRenderer.removeListener("modules:changed", handler)
  },

  // Server runtime: the main-process events bridge missed server events (gap
  // or server restart) — channel EVENTS_RESYNC_CHANNEL in
  // src/main/server-connection/events-bridge.ts. The renderer refetches.
  onRuntimeEventsResync: (callback: (data: { reason: "gap" | "server-restarted"; at: number }) => void) => {
    const handler = (_event: unknown, data: { reason: "gap" | "server-restarted"; at: number }) => callback(data)
    ipcRenderer.on("runtime:events-resync", handler)
    return () => ipcRenderer.removeListener("runtime:events-resync", handler)
  },
  onRunStatusChanged: (callback: (data: RunStatusChangedPayload) => void) => {
    const handler = (_event: unknown, data: RunStatusChangedPayload) => callback(data)
    ipcRenderer.on(RUN_STATUS_CHANGED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(RUN_STATUS_CHANGED_CHANNEL, handler)
  },
  // A transcript changed, written by any client or channel (Telegram, phone, CLI, task notes).
  onChatMessagesChanged: (callback: (data: ChatMessagesChangedPayload) => void) => {
    const handler = (_event: unknown, data: ChatMessagesChangedPayload) => callback(data)
    ipcRenderer.on(CHAT_MESSAGES_CHANGED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(CHAT_MESSAGES_CHANGED_CHANNEL, handler)
  },
  // Usage limits (src/main/lib/usage-limits): the overview changed / a window crossed 80 % or 95 %.
  onLimitsChanged: (callback: (data: LimitsOverview) => void) => {
    const handler = (_event: unknown, data: LimitsOverview) => callback(data)
    ipcRenderer.on(LIMITS_CHANGED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(LIMITS_CHANGED_CHANNEL, handler)
  },
  onLimitsAlert: (callback: (data: LimitAlert) => void) => {
    const handler = (_event: unknown, data: LimitAlert) => callback(data)
    ipcRenderer.on(LIMITS_ALERT_CHANNEL, handler)
    return () => ipcRenderer.removeListener(LIMITS_ALERT_CHANNEL, handler)
  },

  // Subscribe to git watcher for a worktree (from renderer)
  subscribeToGitWatcher: (worktreePath: string) => ipcRenderer.invoke("git:subscribe-watcher", worktreePath),
  unsubscribeFromGitWatcher: (worktreePath: string) => ipcRenderer.invoke("git:unsubscribe-watcher", worktreePath),

  // VS Code theme scanning
  scanVSCodeThemes: () => ipcRenderer.invoke("vscode:scan-themes"),
  loadVSCodeTheme: (themePath: string) => ipcRenderer.invoke("vscode:load-theme", themePath),
})

// Type definitions
export type EditorSource = "vscode" | "vscode-insiders" | "cursor" | "windsurf"

export interface DiscoveredTheme {
  id: string
  name: string
  type: "light" | "dark"
  extensionId: string
  extensionName: string
  path: string
  source: EditorSource
}

export interface VSCodeThemeData {
  id: string
  name: string
  type: "light" | "dark"
  colors: Record<string, string>
  tokenColors?: any[]
  semanticHighlighting?: boolean
  semanticTokenColors?: Record<string, any>
  source: "imported"
  path: string
}

export interface DesktopApi {
  platform: NodeJS.Platform
  arch: string
  /** GORA_UI_LANG of this run: overrides the language setting. */
  uiLang?: Locale
  issuesUrl?: string
  /** The interface language, for the Mac-side process's own texts (menus, dialogs, notifications). */
  setUiLocale?: (locale: Locale) => Promise<void>
  getVersion: () => Promise<string>
  /** Auto-update of the desktop app (src/main/updater). */
  updater?: {
    status: () => Promise<UpdaterStatus | null>
    check: () => Promise<UpdaterStatus | null>
    install: () => Promise<boolean>
    rollback: () => Promise<boolean>
    setChannel: (channel: UpdateChannel | "server") => Promise<void>
    setSource: (source: "auto" | "server" | "github") => Promise<void>
    setInstallOnQuit: (value: boolean) => Promise<void>
    onChanged: (callback: (status: UpdaterStatus) => void) => () => void
  }
  isPackaged: () => Promise<boolean>
  // Window controls
  windowMinimize: () => Promise<void>
  windowMaximize: () => Promise<void>
  windowClose: () => Promise<void>
  documentClose: DocumentCloseApi
  windowIsMaximized: () => Promise<boolean>
  windowToggleFullscreen: () => Promise<void>
  windowIsFullscreen: () => Promise<boolean>
  setTrafficLightVisibility: (visible: boolean) => Promise<void>
  // Windows-specific frame preference
  setWindowFramePreference: (useNativeFrame: boolean) => Promise<boolean>
  getWindowFrameState: () => Promise<boolean>
  onFullscreenChange: (callback: (isFullscreen: boolean) => void) => () => void
  onFocusChange: (callback: (isFocused: boolean) => void) => () => void
  zoomIn: () => Promise<void>
  zoomOut: () => Promise<void>
  zoomReset: () => Promise<void>
  getZoom: () => Promise<number>
  // Multi-window
  newWindow: (options?: { chatId?: string; subChatId?: string }) => Promise<{ blocked: boolean } | void>
  setWindowTitle: (title: string) => Promise<void>
  setGlass: (on: boolean) => Promise<void>
  // Chat ownership — prevent same chat open in multiple windows
  claimChat: (chatId: string) => Promise<{ ok: true } | { ok: false; ownerStableId: string }>
  releaseChat: (chatId: string) => Promise<void>
  focusChatOwner: (chatId: string) => Promise<boolean>
  toggleDevTools: () => Promise<void>
  unlockDevTools: () => Promise<void>
  setBadge: (count: number | null) => Promise<void>
  setBadgeIcon: (imageData: string | null) => Promise<void>
  showNotification: (options: { title: string; body: string }) => Promise<void>
  showActionNotification: (options: { tag: string; title: string; body: string; actions: Array<{ id: string; label: string }> }) => Promise<{ shown: boolean }>
  onNotificationAction: (callback: (event: { tag: string; actionId: string }) => void) => () => void
  openExternal: (url: string) => Promise<void>
  getApiBaseUrl: () => Promise<string>
  clipboardWrite: (text: string) => Promise<void>
  clipboardRead: () => Promise<string>
  saveFile: (options: { base64Data: string; filename: string; filters?: { name: string; extensions: string[] }[] }) => Promise<{ success: boolean; filePath?: string }>
  // Local profile
  getUser: () => Promise<{
    id: string
    email: string
    name: string | null
    imageUrl: string | null
    username: string | null
  } | null>
  isAuthenticated: () => Promise<boolean>
  getOnboarding: () => Promise<OnboardingState | null>
  updateOnboarding: (patch: OnboardingPatch) => Promise<OnboardingState | null>
  restartOnboardingWizard: () => Promise<OnboardingState | null>
  restartOnboardingTour: () => Promise<OnboardingState | null>
  onboardingLocalCheck: () => Promise<LocalCheckResult | null>
  updateUser: (updates: { name?: string }) => Promise<{
    id: string
    email: string
    name: string | null
    imageUrl: string | null
    username: string | null
  } | null>
  signedFetch: (
    url: string,
    options?: { method?: string; body?: string; headers?: Record<string, string> },
  ) => Promise<{ ok: boolean; status: number; data: unknown; error: string | null }>
  // Streaming fetch
  streamFetch: (
    streamId: string,
    url: string,
    options?: { method?: string; body?: string; headers?: Record<string, string> },
  ) => Promise<{ ok: boolean; status: number; error?: string }>
  onStreamChunk: (streamId: string, callback: (chunk: Uint8Array) => void) => () => void
  onStreamDone: (streamId: string, callback: () => void) => () => void
  onStreamError: (streamId: string, callback: (error: string) => void) => () => void
  // Shortcuts
  onShortcutNewAgent: (callback: () => void) => () => void
  onShortcutOpenSettings: (callback: () => void) => () => void
  onShortcutReportBug: (callback: () => void) => () => void
  // File changes
  onFileChanged: (callback: (data: { filePath: string; type: string; subChatId: string }) => void) => () => void
  // Git status changes (from file watcher)
  onGitStatusChanged: (callback: (data: { worktreePath: string; changes: Array<{ path: string; type: "add" | "change" | "unlink" }> }) => void) => () => void
  // Cross-window workspace mutations
  onWorkspacesChanged: (callback: (data: { action: "created"; workspaceId: string; projectId: string; at: number }) => void) => () => void
  // Cross-window CAPTURE Board mutations and remote sync status.
  onBoardsChanged: (callback: (data: BoardChangedPayload) => void) => () => void
  // Server runtime: missed server events (gap / server restart) → refetch caches.
  onModulesChanged: (callback: (data: { revision: number; at: number }) => void) => () => void
  onRuntimeEventsResync: (callback: (data: { reason: "gap" | "server-restarted"; at: number }) => void) => () => void
  onRunStatusChanged: (callback: (data: RunStatusChangedPayload) => void) => () => void
  onChatMessagesChanged: (callback: (data: ChatMessagesChangedPayload) => void) => () => void
  onLimitsChanged: (callback: (data: LimitsOverview) => void) => () => void
  onLimitsAlert: (callback: (data: LimitAlert) => void) => () => void
  subscribeToGitWatcher: (worktreePath: string) => Promise<void>
  unsubscribeFromGitWatcher: (worktreePath: string) => Promise<void>
  // VS Code theme scanning
  scanVSCodeThemes: () => Promise<DiscoveredTheme[]>
  loadVSCodeTheme: (themePath: string) => Promise<VSCodeThemeData>
}

declare global {
  interface Window {
    desktopApi: DesktopApi
    webUtils: {
      getPathForFile: (file: File) => string
    }
  }
}
