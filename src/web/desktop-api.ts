/**
 * `window.desktopApi` for the browser (the preload of the Electron app is `src/preload/index.ts`).
 *
 * Installed before the renderer boots. Every method of the preload has a decision (DESKTOP_API_DECISIONS, checked by a
 * test against the preload source): works / substitute (a browser implementation) / hide (absent or inert: the
 * renderer treats an absent optional member, such as `updater` or `getOnboarding`, as "not on this platform").
 * Server events come from the EventHub (./events.ts).
 */
import type { DesktopApi } from "../preload"
import { RUN_STATUS_CHANGED_CHANNEL } from "../shared/run-status-events"
import { CHAT_MESSAGES_CHANGED_CHANNEL } from "../shared/chat-events"
import { LIMITS_ALERT_CHANNEL, LIMITS_CHANGED_CHANNEL } from "../shared/usage-limits"
import { BOARD_CHANGED_CHANNEL } from "../shared/board-sync-events"
import { isSafeExternalUrl } from "./client-handlers"
import type { EventHub } from "./events"
import { webFetch } from "./fetch"

export type DesktopApiHandling = "works" | "substitute" | "hide"

/** Every member of the preload's `desktopApi`, with what the web build does with it. */
export const DESKTOP_API_DECISIONS: Readonly<Record<string, { handling: DesktopApiHandling; note: string }>> = {
  platform: { handling: "substitute", note: "\"linux\": no macOS chrome, no custom Windows title bar, Ctrl wording (Mac-browser Cmd keys: phase 5)" },
  arch: { handling: "substitute", note: "\"web\"" },
  setUiLocale: { handling: "hide", note: "only the Mac menus use it" },
  uiLang: { handling: "hide", note: "no forced language; the app setting decides" },
  getVersion: { handling: "substitute", note: "build-time constant" },
  updater: { handling: "hide", note: "the web app updates on deploy (PWA banner in phase 5)" },
  isPackaged: { handling: "substitute", note: "true" },
  windowMinimize: { handling: "hide", note: "browser window" },
  windowMaximize: { handling: "hide", note: "browser window" },
  windowClose: { handling: "hide", note: "browser window" },
  documentClose: { handling: "substitute", note: "pagehide / hidden tab triggers the diary flush" },
  windowIsMaximized: { handling: "hide", note: "browser window" },
  windowToggleFullscreen: { handling: "substitute", note: "Fullscreen API" },
  windowIsFullscreen: { handling: "substitute", note: "Fullscreen API" },
  setTrafficLightVisibility: { handling: "hide", note: "no traffic lights" },
  setWindowFramePreference: { handling: "hide", note: "Windows frame" },
  getWindowFrameState: { handling: "hide", note: "Windows frame" },
  onFullscreenChange: { handling: "substitute", note: "fullscreenchange" },
  onFocusChange: { handling: "substitute", note: "focus, blur, visibilitychange" },
  zoomIn: { handling: "hide", note: "browser zoom" },
  zoomOut: { handling: "hide", note: "browser zoom" },
  zoomReset: { handling: "hide", note: "browser zoom" },
  getZoom: { handling: "hide", note: "browser zoom" },
  newWindow: { handling: "substitute", note: "window.open with ?windowId=&chatId=&subChatId=" },
  setWindowTitle: { handling: "substitute", note: "document.title" },
  claimChat: { handling: "substitute", note: "always granted (cross-tab lock: phase 5)" },
  releaseChat: { handling: "substitute", note: "no-op" },
  focusChatOwner: { handling: "substitute", note: "false" },
  setGlass: { handling: "hide", note: "macOS vibrancy only; the web paints its own mesh" },
  toggleDevTools: { handling: "hide", note: "browser devtools" },
  unlockDevTools: { handling: "hide", note: "browser devtools" },
  setBadge: { handling: "substitute", note: "navigator.setAppBadge" },
  setBadgeIcon: { handling: "hide", note: "Dock icon" },
  showNotification: { handling: "substitute", note: "Notification API while the tab is open" },
  showActionNotification: { handling: "substitute", note: "Notification API (no action buttons on a page notification)" },
  onNotificationAction: { handling: "substitute", note: "never fires (needs a service worker, phase 5)" },
  openExternal: { handling: "substitute", note: "window.open noopener, web/mail links only" },
  getApiBaseUrl: { handling: "hide", note: "dead path (lib/api-fetch.ts)" },
  clipboardWrite: { handling: "substitute", note: "navigator.clipboard (HTTPS)" },
  clipboardRead: { handling: "substitute", note: "navigator.clipboard (HTTPS)" },
  saveFile: { handling: "substitute", note: "anchor download" },
  getUser: { handling: "substitute", note: "the browser device" },
  isAuthenticated: { handling: "substitute", note: "true after login" },
  updateUser: { handling: "substitute", note: "echo" },
  getOnboarding: { handling: "hide", note: "absent: the wizard and the tour are never shown; with them goes Settings -> Профиль -> Команда (its invite button is a stub on desktop too: invitations live in Устройства и доступ)" },
  updateOnboarding: { handling: "hide", note: "absent" },
  restartOnboardingWizard: { handling: "hide", note: "absent" },
  restartOnboardingTour: { handling: "hide", note: "absent" },
  onboardingLocalCheck: { handling: "hide", note: "absent" },
  signedFetch: { handling: "hide", note: "dead path" },
  streamFetch: { handling: "hide", note: "dead path" },
  onStreamChunk: { handling: "hide", note: "dead path" },
  onStreamDone: { handling: "hide", note: "dead path" },
  onStreamError: { handling: "hide", note: "dead path" },
  onShortcutNewAgent: { handling: "hide", note: "Mac menu accelerators; in-page hotkeys do it" },
  issuesUrl: { handling: "hide", note: "GORA_ISSUES_URL of the Mac app; the web build uses the default repository" },
  onShortcutReportBug: { handling: "hide", note: "Mac Help menu; the palette and Settings do it" },
  onShortcutOpenSettings: { handling: "hide", note: "Mac menu accelerators; in-page hotkeys do it" },
  onFileChanged: { handling: "works", note: "runtime.events file-changed" },
  onGitStatusChanged: { handling: "works", note: "runtime.events git:status-changed (the server publishes none today, same as desktop server mode)" },
  onWorktreeSetupFailed: { handling: "works", note: "runtime.events" },
  onLifeChanged: { handling: "works", note: "runtime.events" },
  onWorkspacesChanged: { handling: "works", note: "runtime.events" },
  onBoardsChanged: { handling: "works", note: "runtime.events" },
  onModulesChanged: { handling: "works", note: "runtime.events" },
  onRuntimeEventsResync: { handling: "works", note: "the bridge's own resync" },
  onRunStatusChanged: { handling: "works", note: "runtime.events" },
  onChatMessagesChanged: { handling: "works", note: "runtime.events" },
  onLimitsChanged: { handling: "works", note: "runtime.events" },
  onLimitsAlert: { handling: "works", note: "runtime.events" },
  subscribeToGitWatcher: { handling: "hide", note: "a Mac-side watcher; inert" },
  unsubscribeFromGitWatcher: { handling: "hide", note: "a Mac-side watcher; inert" },
  scanVSCodeThemes: { handling: "hide", note: "scans the Mac disk: no imported themes" },
  loadVSCodeTheme: { handling: "hide", note: "scans the Mac disk" },
}

export interface DesktopApiShimOptions {
  hub: EventHub
  win?: Window & typeof globalThis
  version?: string
  /** Creates the id of another browser tab acting as a window. */
  newWindowId?: () => string
}

/** The events the shim maps 1:1 from the hub (name on desktopApi → channel). */
export const EVENT_METHODS: Readonly<Record<string, string>> = {
  onFileChanged: "file-changed",
  onGitStatusChanged: "git:status-changed",
  onWorktreeSetupFailed: "worktree:setup-failed",
  onLifeChanged: "life:changed",
  onWorkspacesChanged: "workspace:changed",
  onBoardsChanged: BOARD_CHANGED_CHANNEL,
  onModulesChanged: "modules:changed",
  onRuntimeEventsResync: "runtime:events-resync",
  onRunStatusChanged: RUN_STATUS_CHANGED_CHANNEL,
  onChatMessagesChanged: CHAT_MESSAGES_CHANGED_CHANNEL,
  onLimitsChanged: LIMITS_CHANGED_CHANNEL,
  onLimitsAlert: LIMITS_ALERT_CHANNEL,
}

export function createDesktopApiShim(options: DesktopApiShimOptions): Partial<DesktopApi> & Record<string, unknown> {
  const win = options.win ?? window
  const doc = win.document
  const nav = win.navigator
  const hub = options.hub
  const noopAsync = async () => undefined

  const PROFILE_NAME_KEY = "gora-web:profile-name"
  const readProfileName = (): string | null => {
    try {
      return win.localStorage.getItem(PROFILE_NAME_KEY)
    } catch {
      return null
    }
  }
  let serverName: string | null | undefined
  const webUser = (name: string | null) => ({ id: "web", email: "", name, imageUrl: null, username: null })
  /** The owner's name (the team page's `me`; owner-only, so a member or an old server gets null). */
  const fetchOwnerName = async (): Promise<string | null> => {
    try {
      const response = await webFetch("/trpc/runtime.team.overview")
      if (!response.ok) return null
      const body = (await response.json()) as { result?: { data?: { json?: { me?: { name?: string } | null } } } }
      return body.result?.data?.json?.me?.name ?? null
    } catch {
      return null
    }
  }

  const events: Record<string, unknown> = {}
  for (const [method, channel] of Object.entries(EVENT_METHODS)) {
    events[method] = (callback: (payload: unknown) => void) => hub.on(channel, callback)
  }

  const closeListeners = new Set<(id: string) => void>()
  const cancelListeners = new Set<(id: string) => void>()
  const fireClose = () => {
    const id = `web-${Date.now()}`
    for (const listener of [...closeListeners]) listener(id)
  }
  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "hidden") fireClose()
  })
  win.addEventListener("pagehide", fireClose)

  const notify = (title: string, body: string, tag?: string): boolean => {
    const Notif = (win as unknown as { Notification?: typeof Notification }).Notification
    if (!Notif) return false
    if (Notif.permission === "default") {
      void Notif.requestPermission()
      return false
    }
    if (Notif.permission !== "granted") return false
    const notification = new Notif(title, { body, ...(tag ? { tag } : {}) })
    notification.onclick = () => {
      win.focus()
      notification.close()
    }
    return true
  }

  const shim: Partial<DesktopApi> & Record<string, unknown> = {
    platform: "linux",
    arch: "web",
    getVersion: async () => options.version ?? "web",
    isPackaged: async () => true,

    documentClose: {
      onPrepare: (callback: (id: string) => void) => {
        closeListeners.add(callback)
        return () => {
          closeListeners.delete(callback)
        }
      },
      // The renderer freezes the whole page (inert) from prepare until its own cancel. On desktop the main process ends
      // the handshake by closing the window; in a browser nothing closes, so the shim cancels as soon as the diary has flushed.
      onCancel: (callback: (id: string) => void) => {
        cancelListeners.add(callback)
        return () => {
          cancelListeners.delete(callback)
        }
      },
      acknowledge: (answer: { requestId?: string }) => {
        const id = answer?.requestId
        if (id) queueMicrotask(() => { for (const listener of [...cancelListeners]) listener(id) })
      },
    },
    windowToggleFullscreen: async () => {
      if (doc.fullscreenElement) await doc.exitFullscreen()
      else await doc.documentElement.requestFullscreen?.()
    },
    windowIsFullscreen: async () => !!doc.fullscreenElement,
    onFullscreenChange: (callback: (isFullscreen: boolean) => void) => {
      const handler = () => callback(!!doc.fullscreenElement)
      doc.addEventListener("fullscreenchange", handler)
      return () => doc.removeEventListener("fullscreenchange", handler)
    },
    onFocusChange: (callback: (isFocused: boolean) => void) => {
      const focused = () => callback(true)
      const blurred = () => callback(false)
      const visible = () => callback(doc.visibilityState === "visible" && doc.hasFocus())
      win.addEventListener("focus", focused)
      win.addEventListener("blur", blurred)
      doc.addEventListener("visibilitychange", visible)
      return () => {
        win.removeEventListener("focus", focused)
        win.removeEventListener("blur", blurred)
        doc.removeEventListener("visibilitychange", visible)
      }
    },

    newWindow: async (windowOptions?: { chatId?: string; subChatId?: string }) => {
      const params = new URLSearchParams({ windowId: options.newWindowId?.() ?? `w${Math.random().toString(36).slice(2, 8)}` })
      if (windowOptions?.chatId) params.set("chatId", windowOptions.chatId)
      if (windowOptions?.subChatId) params.set("subChatId", windowOptions.subChatId)
      const opened = win.open(`${win.location.pathname}?${params.toString()}`, "_blank")
      return { blocked: !opened }
    },
    setWindowTitle: async (title: string) => {
      doc.title = title
    },
    claimChat: async () => ({ ok: true as const }),
    releaseChat: noopAsync,
    focusChatOwner: async () => false,

    setBadge: async (count: number | null) => {
      const badge = nav as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
      try {
        if (count && count > 0) await badge.setAppBadge?.(count)
        else await badge.clearAppBadge?.()
      } catch {
        /* a badge is cosmetic */
      }
    },
    showNotification: async (notification: { title: string; body: string }) => {
      notify(notification.title, notification.body)
    },
    showActionNotification: async (notification: { tag: string; title: string; body: string }) => ({
      shown: notify(notification.title, notification.body, notification.tag),
    }),
    onNotificationAction: () => () => {},
    openExternal: async (url: string) => {
      if (isSafeExternalUrl(url)) win.open(url, "_blank", "noopener,noreferrer")
    },

    clipboardWrite: async (text: string) => {
      await nav.clipboard?.writeText(text)
    },
    clipboardRead: async () => (await nav.clipboard?.readText?.()) ?? "",
    saveFile: async ({ base64Data, filename }: { base64Data: string; filename: string }) => {
      const bytes = Uint8Array.from(atob(base64Data), (char) => char.charCodeAt(0))
      const url = win.URL.createObjectURL(new Blob([bytes]))
      const anchor = doc.createElement("a")
      anchor.href = url
      anchor.download = filename
      doc.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => win.URL.revokeObjectURL(url), 10_000)
      return { success: true }
    },

    getUser: async () => {
      const stored = readProfileName()
      if (stored) return webUser(stored)
      if (serverName === undefined) serverName = await fetchOwnerName()
      return webUser(serverName)
    },
    isAuthenticated: async () => true,
    // A browser has no local profile: the name is kept in this browser (an empty one falls back to the owner's name from the server).
    updateUser: async (patch?: { name?: string }) => {
      const name = (patch?.name ?? "").trim()
      try {
        if (name) win.localStorage.setItem(PROFILE_NAME_KEY, name)
        else win.localStorage.removeItem(PROFILE_NAME_KEY)
      } catch {
        /* storage blocked: the name lives until reload */
      }
      return webUser(name || serverName || null)
    },

    subscribeToGitWatcher: noopAsync,
    unsubscribeFromGitWatcher: noopAsync,
    scanVSCodeThemes: async () => [],
    loadVSCodeTheme: async () => {
      throw new Error("VS Code themes are not available in the web version")
    },

    ...events,
  }
  return shim
}

/** Install `window.desktopApi` (call before the renderer is imported). Returns the shim. */
export function installDesktopApiShim(options: DesktopApiShimOptions): ReturnType<typeof createDesktopApiShim> {
  const win = options.win ?? window
  const shim = createDesktopApiShim(options)
  Object.defineProperty(win, "desktopApi", { value: shim, configurable: true, writable: true })
  // Read by `isWebBuild()` (renderer/lib/utils/platform.ts) to leave out what manages this Mac's link to a server.
  Object.defineProperty(win, "goraWeb", { value: { web: true }, configurable: true })
  // The browser has no Electron webUtils: dropped files are uploaded, not read from a Mac path (phase 3).
  return shim
}
