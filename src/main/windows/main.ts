import {
  BrowserWindow,
  Notification,
  shell,
  ipcMain,
  app,
  clipboard,
  nativeImage,
  dialog,
} from "electron"
import { isLocale } from "../../shared/i18n"
import { setOwnerLocale, tm } from "../lib/i18n"
import { join } from "path"
import { pathToFileURL } from "url"
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "fs"
import { createIPCHandler } from "trpc-electron/main"
import { startBackgroundRunners } from "../bootstrap/domain-runtime"
import { createLocalRendererContext, setHeadlessWindowGetter } from "../lib/trpc"
import { createDesktopRouter, isLocalDatabaseAvailable } from "../server-connection"
import { getAuthManager, getBaseUrl } from "../index"
import { registerOnboardingIpc } from "../onboarding-ipc"
import { registerGitWatcherIPC } from "../lib/git/watcher"
import { hasActiveClaudeSessions, abortAllClaudeSessions } from "../lib/trpc/routers/claude"
import { hasActiveCodexStreams, abortAllCodexStreams } from "../lib/trpc/routers/codex"
import { registerThemeScannerIPC } from "../lib/vscode-theme-scanner"
import { registerFilesIPC } from "./files-ipc"
import { registerChatFilesIPC } from "./chat-files-ipc"
import { registerFigmaImportIPC } from "./figma-import-ipc"
import { assertServiceUrlAllowed } from "../lib/network-policy"
import { windowManager } from "./window-manager"
import { installPreviewWebviewGuard } from "./preview-webview-guard"
import { prepareDocumentWindows } from "./document-close"
import { consumeStartHidden } from "../lib/login-item"

// Flag to bypass close confirmation when app.quit() has already been confirmed
let isQuitting = false

// Main-process-initiated procedure calls (project orchestrator turns) resolve
// the first live window, exactly as the orchestrator runner did itself.
setHeadlessWindowGetter(
  () => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ?? null,
)

// Background runners start shortly after the first renderer load so they
// never compete with window creation / first paint.
const BACKGROUND_RUNTIME_START_DELAY_MS = 1_500
const BACKGROUND_RUNTIME_FALLBACK_MS = 15_000
let backgroundRuntimesScheduled = false

function scheduleBackgroundRuntimes(window: BrowserWindow): void {
  if (backgroundRuntimesScheduled) return
  backgroundRuntimesScheduled = true
  let started = false
  const start = () => {
    if (started) return
    started = true
    clearTimeout(fallback)
    setTimeout(() => startBackgroundRunners(), BACKGROUND_RUNTIME_START_DELAY_MS)
  }
  // Fallback in case the renderer never reports a load (e.g. dev server down).
  const fallback = setTimeout(start, BACKGROUND_RUNTIME_FALLBACK_MS)
  window.webContents.once("did-finish-load", start)
  window.webContents.once("did-fail-load", start)
}

/** True for URLs that belong to the app's own renderer origin. */
function isAppNavigationUrl(rawUrl: string): boolean {
  let target: URL
  try {
    target = new URL(rawUrl)
  } catch {
    return false
  }
  const devServerUrl = process.env.ELECTRON_RENDERER_URL
  if (devServerUrl) {
    try {
      return target.origin === new URL(devServerUrl).origin
    } catch {
      return false
    }
  }
  if (target.protocol !== "file:") return false
  const rendererIndex = pathToFileURL(join(__dirname, "../renderer/index.html"))
  return decodeURIComponent(target.pathname) ===
    decodeURIComponent(rendererIndex.pathname)
}

function isExternalWebUrl(rawUrl: string): boolean {
  try {
    const protocol = new URL(rawUrl).protocol
    return protocol === "http:" || protocol === "https:" || protocol === "mailto:"
  } catch {
    return false
  }
}

let lastExternalOpen: { url: string; at: number } | null = null

function openExternalOnce(url: string): void {
  if (!isExternalWebUrl(url)) return
  const now = Date.now()
  // will-frame-navigate and will-navigate can both fire for one navigation.
  if (lastExternalOpen?.url === url && now - lastExternalOpen.at < 1_000) return
  lastExternalOpen = { url, at: now }
  void shell.openExternal(url).catch((error) => {
    console.warn("[Main] Failed to open external URL:", error)
  })
}

export function setIsQuitting(value: boolean): void {
  isQuitting = value
}

// Helper to get window from IPC event
function getWindowFromEvent(
  event: Electron.IpcMainInvokeEvent,
): BrowserWindow | null {
  const webContents = event.sender
  const win = BrowserWindow.fromWebContents(webContents)
  return win && !win.isDestroyed() ? win : null
}

function isAllowedRemoteRequest(rawUrl: string): boolean {
  try {
    const target = assertServiceUrlAllowed(rawUrl)
    const configuredBackend = new URL(getBaseUrl())
    return target.origin === configuredBackend.origin
  } catch {
    return false
  }
}

// Register IPC handlers for window operations (only once)
let ipcHandlersRegistered = false

function registerIpcHandlers(): void {
  if (ipcHandlersRegistered) return
  ipcHandlersRegistered = true

  // App info
  ipcMain.handle("app:version", () => app.getVersion())
  ipcMain.handle("i18n:set-locale", (_event, locale: unknown) => { if (isLocale(locale)) setOwnerLocale(locale) })
  ipcMain.handle("app:isPackaged", () => app.isPackaged)

  // Windows: Frame preference persistence
  ipcMain.handle("window:set-frame-preference", (_event, useNativeFrame: boolean) => {
    try {
      const settingsPath = join(app.getPath("userData"), "window-settings.json")
      const settingsDir = app.getPath("userData")
      mkdirSync(settingsDir, { recursive: true })
      writeFileSync(settingsPath, JSON.stringify({ useNativeFrame }, null, 2))
      return true
    } catch (error) {
      console.error("[Main] Failed to save frame preference:", error)
      return false
    }
  })

  // Windows: Get current window frame state
  ipcMain.handle("window:get-frame-state", () => {
    if (process.platform !== "win32") return false
    try {
      const settingsPath = join(app.getPath("userData"), "window-settings.json")
      if (existsSync(settingsPath)) {
        const settings = JSON.parse(readFileSync(settingsPath, "utf-8"))
        return settings.useNativeFrame === true
      }
      return false // Default: frameless
    } catch {
      return false
    }
  })

  ipcMain.handle("app:set-badge", (event, count: number | null) => {
    const win = getWindowFromEvent(event)
    if (process.platform === "darwin") {
      app.dock?.setBadge(count ? String(count) : "")
    } else if (process.platform === "win32" && win) {
      // Windows: Update title with count as fallback
      if (count !== null && count > 0) {
        win.setTitle(`Gora (${count})`)
      } else {
        win.setTitle("Gora")
        win.setOverlayIcon(null, "")
      }
    }
  })

  // Windows: Badge overlay icon
  ipcMain.handle("app:set-badge-icon", (event, imageData: string | null) => {
    const win = getWindowFromEvent(event)
    if (process.platform === "win32" && win) {
      if (imageData) {
        const image = nativeImage.createFromDataURL(imageData)
        win.setOverlayIcon(image, "New messages")
      } else {
        win.setOverlayIcon(null, "")
      }
    }
  })

  ipcMain.handle(
    "app:show-notification",
    (event, options: { title: string; body: string }) => {
      try {
        if (!Notification.isSupported()) {
          console.warn("[Main] Notifications not supported on this system")
          return
        }

        // On macOS, the app icon is used automatically — no custom icon needed.
        // On Windows, use .ico; on Linux, use .png.
        let icon: Electron.NativeImage | undefined
        if (process.platform !== "darwin") {
          const ext = process.platform === "win32" ? "icon.ico" : "icon.png"
          const iconPath = join(__dirname, "../../build", ext)
          icon = existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined
        }

        const notification = new Notification({
          title: options.title,
          body: options.body,
          ...(icon && { icon }),
          ...(process.platform === "win32" && { silent: false }),
        })

        notification.on("click", () => {
          const win = getWindowFromEvent(event)
          if (win) {
            if (win.isMinimized()) win.restore()
            win.focus()
          }
        })

        notification.show()
      } catch (error) {
        console.error("[Main] Failed to show notification:", error)
      }
    },
  )

  // Notifications with buttons (reminders: «Готово» / «Отложить»). The chosen
  // button (or "open" for a click on the body) goes back to the window that asked.
  const actionNotifications = new Map<string, Notification>()
  ipcMain.handle(
    "app:show-action-notification",
    (event, options: { tag: string; title: string; body: string; actions: Array<{ id: string; label: string }> }) => {
      if (!Notification.isSupported() || typeof options?.tag !== "string") return { shown: false }
      const win = getWindowFromEvent(event)
      const actions = (options.actions ?? []).slice(0, 3)
      const notification = new Notification({
        title: String(options.title ?? "").slice(0, 200),
        body: String(options.body ?? "").slice(0, 500),
        actions: actions.map((action) => ({ type: "button" as const, text: action.label.slice(0, 40) })),
        ...(process.platform === "win32" && { silent: false }),
      })
      const reply = (actionId: string) => {
        actionNotifications.delete(options.tag)
        if (win && !win.isDestroyed()) win.webContents.send("app:notification-action", { tag: options.tag, actionId })
      }
      notification.on("action", (_e, index) => reply(actions[index]?.id ?? "open"))
      notification.on("click", () => {
        if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus() }
        reply("open")
      })
      notification.on("close", () => actionNotifications.delete(options.tag))
      actionNotifications.get(options.tag)?.close()
      actionNotifications.set(options.tag, notification)
      notification.show()
      return { shown: true }
    },
  )

  // API base URL for fetch requests
  ipcMain.handle("app:get-api-base-url", () => getBaseUrl())

  // Window controls - use event.sender to identify window
  // «Стекло»: a dark frosted material behind the transparent window (macOS only; the renderer paints the tint)
  ipcMain.handle("window:set-glass", (event, on: boolean) => {
    if (process.platform !== "darwin") return
    BrowserWindow.fromWebContents(event.sender)?.setVibrancy(on ? "hud" : "under-window")
  })
  ipcMain.handle("window:minimize", (event) => {
    getWindowFromEvent(event)?.minimize()
  })
  ipcMain.handle("window:maximize", (event) => {
    const win = getWindowFromEvent(event)
    if (win?.isMaximized()) {
      win.unmaximize()
    } else {
      win?.maximize()
    }
  })
  ipcMain.handle("window:close", (event) => {
    getWindowFromEvent(event)?.close()
  })
  ipcMain.handle("window:is-maximized", (event) => {
    return getWindowFromEvent(event)?.isMaximized() ?? false
  })
  ipcMain.handle("window:toggle-fullscreen", (event) => {
    const win = getWindowFromEvent(event)
    if (win) {
      win.setFullScreen(!win.isFullScreen())
    }
  })
  ipcMain.handle("window:is-fullscreen", (event) => {
    return getWindowFromEvent(event)?.isFullScreen() ?? false
  })

  // Traffic light visibility control (for hybrid native/custom approach)
  ipcMain.handle(
    "window:set-traffic-light-visibility",
    (event, visible: boolean) => {
      const win = getWindowFromEvent(event)
      // The app draws its own window controls: the native ones show only in fullscreen (macOS reveals them in its own title bar there)
      void visible
      if (win && process.platform === "darwin") win.setWindowButtonVisibility(win.isFullScreen())
    },
  )

  // Zoom controls
  ipcMain.handle("window:zoom-in", (event) => {
    const win = getWindowFromEvent(event)
    if (win) {
      const zoom = win.webContents.getZoomFactor()
      win.webContents.setZoomFactor(Math.min(zoom + 0.1, 3))
    }
  })
  ipcMain.handle("window:zoom-out", (event) => {
    const win = getWindowFromEvent(event)
    if (win) {
      const zoom = win.webContents.getZoomFactor()
      win.webContents.setZoomFactor(Math.max(zoom - 0.1, 0.5))
    }
  })
  ipcMain.handle("window:zoom-reset", (event) => {
    getWindowFromEvent(event)?.webContents.setZoomFactor(1)
  })
  ipcMain.handle("window:get-zoom", (event) => {
    return getWindowFromEvent(event)?.webContents.getZoomFactor() ?? 1
  })

  // New window - optionally open with specific chat/subchat
  ipcMain.handle("window:new", (_event, options?: { chatId?: string; subChatId?: string }) => {
    // If chatId specified, check ownership atomically via focusChatOwner
    if (options?.chatId && windowManager.focusChatOwner(options.chatId)) {
      return { blocked: true }
    }

    const win = createWindow(options)

    // Pre-claim the chat for the new window
    if (options?.chatId) {
      windowManager.claimChat(options.chatId, win.id)
    }

    return { blocked: false }
  })

  // Chat ownership — prevent same chat open in multiple windows
  ipcMain.handle("chat:claim", (event, chatId: string) => {
    const win = getWindowFromEvent(event)
    if (!win) return { ok: false, ownerStableId: "unknown" }
    return windowManager.claimChat(chatId, win.id)
  })

  ipcMain.handle("chat:release", (event, chatId: string) => {
    const win = getWindowFromEvent(event)
    if (!win) return
    windowManager.releaseChat(chatId, win.id)
  })

  ipcMain.handle("chat:focus-owner", (_event, chatId: string) => {
    return windowManager.focusChatOwner(chatId)
  })

  // Set window title
  ipcMain.handle("window:set-title", (event, title: string) => {
    const win = getWindowFromEvent(event)
    if (win) {
      // Show just the title, or default app name if empty
      win.setTitle(title || "Gora")
    }
  })

  // DevTools - only allowed in dev mode or when unlocked
  ipcMain.handle("window:toggle-devtools", (event) => {
    const win = getWindowFromEvent(event)
    // Check if devtools are unlocked (or in dev mode)
    const isUnlocked = !app.isPackaged || (global as any).__devToolsUnlocked
    if (win && isUnlocked) {
      win.webContents.toggleDevTools()
    }
  })

  // Unlock DevTools (hidden feature - 5 clicks on Beta tab)
  ipcMain.handle("window:unlock-devtools", () => {
    // Mark as unlocked locally for IPC check
    ;(global as any).__devToolsUnlocked = true
    // Call the global function to rebuild menu
    if ((global as any).__unlockDevTools) {
      ;(global as any).__unlockDevTools()
    }
  })

  // Shell
  ipcMain.handle("shell:open-external", (_event, url: string) => {
    return shell.openExternal(url)
  })

  // Clipboard
  ipcMain.handle("clipboard:write", (_event, text: string) =>
    clipboard.writeText(text),
  )
  ipcMain.handle("clipboard:read", () => clipboard.readText())

  // Save file with native dialog
  ipcMain.handle(
    "dialog:save-file",
    async (
      event,
      options: { base64Data: string; filename: string; filters?: { name: string; extensions: string[] }[] },
    ) => {
      const win = getWindowFromEvent(event)
      if (!win) return { success: false }

      // Ensure window is focused before showing dialog (required on macOS)
      if (!win.isFocused()) {
        win.focus()
        await new Promise((resolve) => setTimeout(resolve, 100))
      }

      const result = await dialog.showSaveDialog(win, {
        defaultPath: options.filename,
        filters: options.filters || [
          { name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif"] },
          { name: "All Files", extensions: ["*"] },
        ],
      })

      if (result.canceled || !result.filePath) return { success: false }

      try {
        const buffer = Buffer.from(options.base64Data, "base64")
        writeFileSync(result.filePath, buffer)
        return { success: true, filePath: result.filePath }
      } catch (err) {
        console.error("[dialog:save-file] Failed to write file:", err)
        return { success: false }
      }
    },
  )

  // Auth IPC handlers
  const validateSender = (event: Electron.IpcMainInvokeEvent): boolean => {
    const senderUrl = event.sender.getURL()
    try {
      const parsed = new URL(senderUrl)
      if (parsed.protocol === "file:") return true
      const hostname = parsed.hostname.toLowerCase()
      const trusted = ["localhost", "127.0.0.1"]
      return trusted.some((h) => hostname === h || hostname.endsWith(`.${h}`))
    } catch {
      return false
    }
  }

  ipcMain.handle("auth:get-user", (event) => {
    if (!validateSender(event)) return null
    return getAuthManager().getUser()
  })

  ipcMain.handle("auth:is-authenticated", (event) => {
    if (!validateSender(event)) return false
    // Local profiles - always authenticated
    return true
  })

  ipcMain.handle("auth:update-user", async (event, updates: { name?: string }) => {
    if (!validateSender(event)) return null
    try {
      return await getAuthManager().updateUser(updates)
    } catch (error) {
      console.error("[Auth] Failed to update user:", error)
      throw error
    }
  })

  registerOnboardingIpc(validateSender)

  // Signed fetch - proxies requests through main process (no CORS)
  ipcMain.handle(
    "api:signed-fetch",
    async (
      event,
      url: string,
      options?: { method?: string; body?: string; headers?: Record<string, string> },
    ) => {
      console.log("[SignedFetch] IPC handler called with URL:", url)
      if (!validateSender(event)) {
        console.log("[SignedFetch] Unauthorized sender")
        return { ok: false, status: 403, data: null, error: "Unauthorized sender" }
      }
      if (!isAllowedRemoteRequest(url)) {
        return {
          ok: false,
          status: 403,
          data: null,
          error: "Remote URL is not an allowed self-hosted backend",
        }
      }
      console.log("[SignedFetch] Sender validated OK")

      const token = await getAuthManager().getValidToken()
      console.log("[SignedFetch] Token:", token ? "present" : "missing", "URL:", url)
      if (!token) {
        return { ok: false, status: 401, data: null, error: "Not authenticated" }
      }

      try {
        const response = await fetch(url, {
          method: options?.method || "GET",
          body: options?.body,
          headers: {
            ...options?.headers,
            "X-Desktop-Token": token,
            "Content-Type": "application/json",
          },
        })

        const data = await response.json().catch(() => null)
        console.log("[SignedFetch] Response:", response.status, response.ok ? "OK" : "FAILED")

        return {
          ok: response.ok,
          status: response.status,
          data,
          error: response.ok ? null : `Request failed: ${response.status}`,
        }
      } catch (error) {
        console.log("[SignedFetch] Error:", error)
        return {
          ok: false,
          status: 0,
          data: null,
          error: error instanceof Error ? error.message : "Network error",
        }
      }
    },
  )

  // Streaming fetch - for SSE responses (chat streaming)
  // Uses a unique stream ID to match chunks with the right request
  ipcMain.handle(
    "api:stream-fetch",
    async (
      event,
      streamId: string,
      url: string,
      options?: { method?: string; body?: string; headers?: Record<string, string> },
    ) => {
      console.log("[StreamFetch] Starting stream:", streamId, url)
      if (!validateSender(event)) {
        console.log("[StreamFetch] Unauthorized sender")
        return { ok: false, status: 403, error: "Unauthorized sender" }
      }
      if (!isAllowedRemoteRequest(url)) {
        return {
          ok: false,
          status: 403,
          error: "Remote URL is not an allowed self-hosted backend",
        }
      }

      const token = await getAuthManager().getValidToken()
      if (!token) {
        return { ok: false, status: 401, error: "Not authenticated" }
      }

      try {
        const response = await fetch(url, {
          method: options?.method || "POST",
          body: options?.body,
          headers: {
            ...options?.headers,
            "X-Desktop-Token": token,
            "Content-Type": "application/json",
          },
        })

        console.log("[StreamFetch] Response:", response.status, response.ok)

        if (!response.ok) {
          const errorText = await response.text().catch(() => "Unknown error")
          return { ok: false, status: response.status, error: errorText }
        }

        // Stream the response body back to renderer
        const reader = response.body?.getReader()
        if (!reader) {
          return { ok: false, status: 500, error: "No response body" }
        }

        // Send chunks asynchronously
        ;(async () => {
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) {
                event.sender.send(`stream:${streamId}:done`)
                break
              }
              // Send chunk to renderer
              event.sender.send(`stream:${streamId}:chunk`, value)
            }
          } catch (err) {
            console.error("[StreamFetch] Stream error:", err)
            event.sender.send(`stream:${streamId}:error`, err instanceof Error ? err.message : "Stream error")
          }
        })()

        return { ok: true, status: response.status }
      } catch (error) {
        console.error("[StreamFetch] Fetch error:", error)
        return {
          ok: false,
          status: 0,
          error: error instanceof Error ? error.message : "Network error",
        }
      }
    },
  )

  // Register git watcher IPC handlers
  registerGitWatcherIPC()

  // Register VS Code theme scanner IPC handlers
  registerThemeScannerIPC()

  // «Файлы»: upload queue, Save As, open in app, drag-out to Finder
  registerFilesIPC()
  registerChatFilesIPC()
  // The Gora Export Figma plugin's loopback receiver, started on demand from the Схема tab
  registerFigmaImportIPC()
}

// Singleton IPC handler (prevents duplicate handlers on macOS window recreation)
let ipcHandler: ReturnType<typeof createIPCHandler> | null = null

/**
 * Get the focused window reference
 * Used by tRPC procedures that need window access
 */
export function getWindow(): BrowserWindow | null {
  return windowManager.getFocused()
}

/**
 * Get all windows
 */
export function getAllWindows(): BrowserWindow[] {
  return windowManager.getAll()
}

/**
 * Read window frame preference from settings file (Windows only)
 * Returns true if native frame should be used, false for frameless
 */
function getUseNativeFramePreference(): boolean {
  if (process.platform !== "win32") return false

  try {
    const settingsPath = join(app.getPath("userData"), "window-settings.json")
    if (existsSync(settingsPath)) {
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"))
      return settings.useNativeFrame === true
    }
    return false // Default: frameless (dark title bar)
  } catch {
    return false
  }
}

/**
 * Create a new application window
 * @param options Optional settings for the new window
 * @param options.chatId Open this chat in the new window
 * @param options.subChatId Open this sub-chat in the new window
 */
export function createWindow(options?: { chatId?: string; subChatId?: string }): BrowserWindow {
  // Register IPC handlers before creating first window
  registerIpcHandlers()

  // Read Windows frame preference
  const useNativeFrame = getUseNativeFramePreference()

  const isMac = process.platform === "darwin"
  const isWin = process.platform === "win32"

  // Router preparation may reject a not-yet-started server runtime. Do this
  // before allocating a renderer or registering a window that could stay blank.
  const desktopRouter = ipcHandler ? null : createDesktopRouter()

  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    // 720: half of a 1440 screen still fits, and the narrow «Чат | Панель» level keeps 400 px for the chat
    minWidth: 720,
    minHeight: 600,
    show: false,
    title: "Gora",
    // Transparent so native vibrancy / acrylic can show through the UI tint.
    backgroundColor: "#00000000",
    ...(isMac && {
      transparent: true,
      vibrancy: "under-window",
      visualEffectState: "active",
    }),
    ...(isWin && {
      backgroundMaterial: "acrylic",
    }),
    // hiddenInset shows native traffic lights inset in the window
    // hiddenInset hides the native title bar but keeps traffic lights visible
    titleBarStyle: isMac ? "hiddenInset" : "default",
    trafficLightPosition: isMac ? { x: 15, y: 12 } : undefined,
    // Windows: Use native frame or frameless based on user preference
    ...(isWin && {
      frame: useNativeFrame,
      autoHideMenuBar: true,
    }),
    // Linux: the native menu bar would sit as a light strip over the dark app; Alt brings it back
    ...(process.platform === "linux" && { autoHideMenuBar: true }),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false, // Required for electron-trpc
      webSecurity: true,
      webviewTag: true, // <webview> for the dock preview; what it may attach and load is decided in ./preview-webview-guard.ts
      partition: "persist:main", // Use persistent session for cookies
      // Background work (agent streams, etc.) should keep running when the user
      // switches sections, minimizes the window, or leaves it unfocused.
      backgroundThrottling: false,
    },
  })

  // The preview's <webview>: hardened attach, per-project session, the registry the renderer attaches to
  installPreviewWebviewGuard(window)

  // Setup tRPC IPC handler (singleton pattern)
  try {
    if (ipcHandler) {
      // Reuse existing handler, just attach new window
      ipcHandler.attachWindow(window)
    } else {
      // The prepared desktop router is local or forwards server procedures.
      ipcHandler = createIPCHandler({
        router: desktopRouter!,
        windows: [window],
        // Every IPC call carries the sending window's local-renderer identity.
        createContext: async ({ event }) =>
          createLocalRendererContext({
            getWindow,
            windowId: BrowserWindow.fromWebContents(event.sender)?.id ?? null,
          }),
      })
    }
  } catch (error) {
    window.destroy()
    throw error
  }

  // Register only a window whose IPC initialization succeeded. The first
  // successful window retains the "main" localStorage namespace.
  const stableWindowId = windowManager.register(window)
  console.log(
    `[Main] Created window ${window.id} with stable ID "${stableWindowId}" (total: ${windowManager.count()})`,
  )
  // Background runners need the local database; a server runtime owns them and
  // a profile fenced by a transfer (5.2) has none to open.
  if (isLocalDatabaseAvailable()) scheduleBackgroundRuntimes(window)

  // Show window when ready
  window.on("ready-to-show", () => {
    console.log("[Main] Window", window.id, "ready to show")
    // The app draws its own window controls (the rail); the native traffic lights stay hidden outside fullscreen
    if (process.platform === "darwin") window.setWindowButtonVisibility(false)
    // Started at login: stay in the background until the owner opens Gora.
    if (consumeStartHidden()) return
    window.show()
  })

  window.on("show", () => {
    if (process.platform === "darwin") window.setWindowButtonVisibility(window.isFullScreen())
  })

  // Emit fullscreen change events and manage traffic lights
  window.on("enter-full-screen", () => {
    // Always show native traffic lights in fullscreen
    if (process.platform === "darwin") {
      window.setWindowButtonVisibility(true)
    }
    window.webContents.send("window:fullscreen-change", true)
  })
  window.on("leave-full-screen", () => {
    if (process.platform === "darwin") window.setWindowButtonVisibility(false)
    window.webContents.send("window:fullscreen-change", false)
  })

  // Emit focus change events
  window.on("focus", () => {
    window.webContents.send("window:focus-change", true)
  })
  window.on("blur", () => {
    window.webContents.send("window:focus-change", false)
  })

  // Disable Cmd+R / Ctrl+R to prevent accidental page refresh
  // Cmd+Shift+R / Ctrl+Shift+R is allowed but warns if there are active streams
  window.webContents.on("before-input-event", (event, input) => {
    const isMac = process.platform === "darwin"
    const modifierKey = isMac ? input.meta : input.control
    if (modifierKey && input.key.toLowerCase() === "r") {
      if (!input.shift) {
        // Block Cmd+R entirely
        event.preventDefault()
      } else if (hasActiveClaudeSessions() || hasActiveCodexStreams()) {
        // Cmd+Shift+R with active streams — intercept and confirm
        event.preventDefault()
        dialog
          .showMessageBox(window, {
            type: "warning",
            buttons: ["Cancel", "Reload Anyway"],
            defaultId: 0,
            cancelId: 0,
            title: "Active Sessions",
            message: "There are active agent sessions running.",
            detail:
              "Reloading will interrupt them. The current progress will be saved. Are you sure you want to reload?",
          })
          .then(({ response }) => {
            if (response === 1) {
              abortAllClaudeSessions()
              abortAllCodexStreams()
              window.webContents.reloadIgnoringCache()
            }
          })
      }
    }
  })

  // Handle external links
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalOnce(url)
    return { action: "deny" }
  })

  // Never let the app window itself navigate away from the renderer origin
  // (the window has a privileged preload). External web links open in the
  // default browser instead.
  const guardMainFrameNavigation = (
    event: { preventDefault: () => void },
    url: string,
  ) => {
    if (isAppNavigationUrl(url)) return
    event.preventDefault()
    openExternalOnce(url)
  }
  window.webContents.on("will-navigate", (event) => {
    guardMainFrameNavigation(event, event.url)
  })
  window.webContents.on("will-frame-navigate", (event) => {
    // Subframes (preview / embed iframes) may load external content.
    if (!event.isMainFrame) return
    guardMainFrameNavigation(event, event.url)
  })

  // Preserve normal macOS close semantics (close this window, keep app alive),
  // but never destroy a renderer before its document durability ACK.
  let closePreparing = false
  let closePrepared = false
  window.on("close", (event) => {
    if (isQuitting || closePrepared) return
    event.preventDefault()
    if (closePreparing) return
    closePreparing = true
    void (async () => {
      try {
        if (hasActiveClaudeSessions() || hasActiveCodexStreams()) {
          const { response } = await dialog.showMessageBox(window, {
          type: "warning",
          buttons: ["Cancel", "Close Anyway"],
          defaultId: 0,
          cancelId: 0,
          title: "Active Sessions",
          message: "There are active agent sessions running.",
          detail:
            "Closing this window will interrupt them. The current progress will be saved. Are you sure you want to close?",
          })
          if (response !== 1) return
        }
        if (window.isDestroyed() || isQuitting) return
        await prepareDocumentWindows([window])
        if (window.isDestroyed() || isQuitting) return
        abortAllClaudeSessions()
        abortAllCodexStreams()
        closePrepared = true
        window.close()
      } catch (error) {
        console.error("[Main] Window close cancelled:", error)
        if (!window.isDestroyed()) void dialog.showMessageBox(window, { type: "error",
          message: tm("srvConnection.quit.draftsWindow"),
          detail: error instanceof Error ? error.message : String(error) })
      } finally { closePreparing = false }
    })()
  })

  // Handle window close
  window.on("closed", () => {
    console.log(`[Main] Window ${window.id} closed`)
    // windowManager handles cleanup via 'closed' event listener
  })

  // Load the renderer (local profiles - no auth gate)
  const devServerUrl = process.env.ELECTRON_RENDERER_URL

  // Get stable window ID from manager (assigned during register)
  // "main" for first window, "window-2", "window-3", etc. for additional windows
  const windowId = windowManager.getStableId(window)

  // Build URL params including optional chatId/subChatId
  const buildParams = (params: URLSearchParams) => {
    params.set("windowId", windowId)
    if (options?.chatId) params.set("chatId", options.chatId)
    if (options?.subChatId) params.set("subChatId", options.subChatId)
  }

  if (devServerUrl) {
    // Pass params via query for dev mode
    const url = new URL(devServerUrl)
    buildParams(url.searchParams)
    window.loadURL(url.toString())
    // Only open devtools for first window in development
    if (!app.isPackaged && windowId === "main") {
      window.webContents.openDevTools()
    }
  } else {
    // Pass params via hash for production (file:// URLs)
    const hashParams = new URLSearchParams()
    buildParams(hashParams)
    window.loadFile(join(__dirname, "../renderer/index.html"), {
      hash: hashParams.toString(),
    })
  }

  // Log page load - traffic light visibility is managed by the renderer
  window.webContents.on("did-finish-load", () => {
    console.log("[Main] Page finished loading in window", window.id)
  })
  window.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription) => {
      console.error(
        "[Main] Page failed to load in window",
        window.id,
        ":",
        errorCode,
        errorDescription,
      )
    },
  )

  return window
}

/**
 * Create the main application window (alias for createWindow for backwards compatibility)
 */
export function createMainWindow(): BrowserWindow {
  return createWindow()
}
