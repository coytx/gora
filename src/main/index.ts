// Demo mode only: re-homes the process (HOME -> <userData>/demo-home) before
// any module reads the home directory. Must stay the first import.
import { stopIosSetupForQuit } from "./lib/ios-simulator"
import "./lib/demo/demo-home"
// Counts the first starts of a freshly installed build and swaps back from a crash loop; runs before all other app code.
import "./updater/boot"
import { finishSelfTest, selfTestFileFrom } from "./updater/self-test"
import { currentBuildNumber } from "./updater/build"
import { watchNetwork } from "./server-connection/network-watch"
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerMonitor, safeStorage, session } from "electron"
import { prepareDocumentWindows } from "./windows/document-close"
import { cancelDesktopCaptures } from "./lib/preview-host/capture-governor"
import { flushFilesWriteback } from "./windows/files-ipc"
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "fs"
import { createServer } from "http"
import { join } from "path"
import { initOnboardingStore, hasServerTargetFile } from "./onboarding-state"
import { AuthManager, initAuthManager, getAuthManager as getAuthManagerFromModule } from "./auth-manager"
import {
  identify,
  initAnalytics,
  shutdown as shutdownAnalytics,
  trackAppOpened,
} from "./lib/analytics"
import { closeDatabase } from "./lib/db"
import {
  abortDomainStreams,
  ensureSharedSkills,
  openProfileDatabase,
  runShutdownStep,
  startDomainServices,
  stopDomainServices,
  warmUpMcpCaches,
} from "./bootstrap/domain-runtime"
import { recoverInterruptedRunsOnStartup } from "./lib/runs/recovery" // server-runtime S14
import { bringToFront } from "./lib/window"
import { getApiUrl } from "./lib/config"
import {
  getLaunchDirectory,
  isCliInstalled,
  installCli,
  uninstallCli,
  parseLaunchDirectory,
} from "./lib/cli"
import { cleanupGitWatchers } from "./lib/git/watcher"
import { disposePreviewRunner } from "./lib/preview-runner"
import { handleMcpOAuthCallback } from "./lib/mcp-auth"
import { hasActiveClaudeSessions, abortAllClaudeSessions } from "./lib/trpc/routers/claude"
import { hasActiveCodexStreams, abortAllCodexStreams } from "./lib/trpc/routers/codex"
import {
  abortAllAcpEngineStreams,
  hasActiveAcpEngineStreams,
} from "./lib/trpc/routers/acp-engine"
import {
  createMainWindow,
  createWindow,
  getWindow,
  getAllWindows,
  setIsQuitting,
} from "./windows/main"
import { createStartupWindowLifecycle } from "./windows/startup-window-lifecycle"
import { startProtectedServicesAfterFirstPaint } from "./windows/first-window-protected-startup"
import { IS_DEV, AUTH_SERVER_PORT } from "./constants"
import { resolveGoraUserDataPath } from "./user-data-path"
import { isDemoMode } from "../shared/demo-mode"
import { installDemoNetworkBlock } from "./lib/demo/network-block"
import { getRuntime, installRuntime } from "./runtime"
import { createElectronRuntime } from "./runtime/electron/host"
import { initializeMacExecutor, shutdownMacExecutor } from "./lib/mac-executor/lifecycle"
import { createMacAgentTools, setMacAgentTools } from "./lib/agent-tools/registry-instances"
import { initializeDesktopCloud } from "./bootstrap/cloud-runtime"
import { initializeGoraDrive } from "./bootstrap/gora-drive"
import { setGoraDrive, setLocalExecutorStatus } from "./lib/trpc/routers/runtime-services"
import { setLoginItemControls } from "./lib/trpc/routers/finder"
import { applyLoginItem, loginItemState, setCloudSignedInProvider, setLoginItemPreference } from "./lib/login-item"
import { getUpdater, initUpdater } from "./updater"
import { initServerConnection, isProfileFenced, isServerRuntimeTarget, relayMcpOAuthCallback } from "./server-connection"
import { installAssetProtocol, registerAssetSchemePrivileges } from "./runtime/electron/asset-protocol"
import { getAssetStore } from "./lib/assets/service"
import { createFileManager } from "../server/file-manager/core"
import { getFileManager, setFileManager } from "./lib/trpc/routers/runtime-services"
import { tm } from "./lib/i18n"
import { connectionLine, createLogFile, teeConsole, watchApp } from "./windows/desktop-log"
import { startPerfLog } from "./lib/perf/start"
import { startStartupLoopWatch, startupMark, startupStep, startupStepSync } from "./lib/perf/startup-steps"
import { installExecutorIpcGate, installUnsupportedExecutorIpc } from "./lib/mac-executor/ipc"
import { registerSecretStorageIpc } from "./lib/secret-storage-ipc"
import type { SecretStorageStatus } from "../shared/secret-storage"

// «Запускать при входе в Mac» (Диски и файлы): Electron-only, so the shared router gets it injected.
setLoginItemControls({ state: loginItemState, set: setLoginItemPreference })

// Deep link protocol (must match package.json build.protocols.schemes)
// Use different protocol in dev to avoid conflicts with production app
const PROTOCOL = IS_DEV ? "gora-agents-dev" : "gora-agents"

// Install the runtime host before anything resolves a path. Host values are
// resolved lazily (getters over `app`), so the app.setPath("userData") calls
// below are still reflected by every later lookup.
const electronRuntime = createElectronRuntime()
let disposeDesktopCloud: (() => Promise<void>) | undefined
let disposeGoraDrive: (() => Promise<void>) | undefined
installRuntime(electronRuntime)

// gora-asset://<id> (server-runtime S15): scheme privileges must be declared
// before the app is ready; the handler is installed once the target is known.
registerAssetSchemePrivileges()

// Desktop-only reaction to a domain event: when an MCP OAuth callback lands
// (lib/mcp-auth.ts publishes "mcp-auth-completed"), bring the main window to
// the front, as the handler itself did before it became runtime-agnostic.
electronRuntime.events.subscribe((event) => {
  if (event.channel !== "mcp-auth-completed") return
  if ((event.payload as { success?: boolean } | undefined)?.success === true) {
    bringToFront()
  }
})

/**
 * Smoke tests only (isolated GORA_USER_DATA_DIR profile): replace safeStorage
 * with a reversible plaintext codec so the app never asks for the macOS
 * keychain. Secrets saved in such a profile are NOT protected.
 */
function installTestPlaintextSafeStorage(): void {
  const prefix = Buffer.from("GORA-TEST-PLAINTEXT:")
  const storage = safeStorage as unknown as Record<string, unknown>
  storage.isEncryptionAvailable = () => true
  storage.getSelectedStorageBackend = () => "gora_test_plaintext"
  storage.encryptString = (value: string) =>
    Buffer.concat([prefix, Buffer.from(value, "utf8")])
  storage.decryptString = (value: Buffer) => {
    if (!value.subarray(0, prefix.length).equals(prefix)) {
      throw new Error("Value was not written by the test plaintext storage")
    }
    return value.subarray(prefix.length).toString("utf8")
  }
  console.warn("[App] TEST plaintext safeStorage is active — secrets are not encrypted")
}

/**
 * Electron/Chromium create `<appData>/<package name>` (gora-desktop) on Linux before any of our code runs. When the
 * profile in use lives elsewhere (Gora) that folder is an empty leftover: one profile folder only. A folder with
 * anything inside it is never touched (rmdir refuses a non-empty directory).
 */
function removeStrayDefaultUserData(appData: string, inUse: string): void {
  const stray = join(appData, "gora-desktop")
  if (stray === inUse) return
  try { rmdirSync(stray) } catch { /* not there, or not empty: leave it */ }
}

// Set the Gora identity and userData path BEFORE requestSingleInstanceLock().
// Older production builds derived userData from the package name
// (`gora-desktop`); keep using that durable profile when it owns the DB.
app.setName("Gora")
if (process.env.GORA_USER_DATA_DIR) {
  // Isolated profile for smoke tests (never touches the real databases).
  app.setPath("userData", process.env.GORA_USER_DATA_DIR)
  console.log("[App] Using GORA_USER_DATA_DIR:", process.env.GORA_USER_DATA_DIR)
  if (process.env.GORA_TEST_PLAINTEXT_STORAGE === "1") {
    installTestPlaintextSafeStorage()
  }
} else if (IS_DEV) {
  const devUserData = join(app.getPath("appData"), "Gora Dev")
  app.setPath("userData", devUserData)
  console.log("[Dev] Using separate userData path:", devUserData)
} else {
  const productionUserData = resolveGoraUserDataPath({
    appDataPath: app.getPath("appData"),
    exists: existsSync,
    isSymbolicLink: (candidatePath) => {
      try {
        return lstatSync(candidatePath).isSymbolicLink()
      } catch {
        return false
      }
    },
  })
  app.setPath("userData", productionUserData)
  console.log("[App] Using production userData path:", productionUserData)
  removeStrayDefaultUserData(app.getPath("appData"), productionUserData)
}

// Diagnostics log (windows/desktop-log.ts). A packaged app's stdout goes nowhere, so
// from here on the main process' console output and renderer / child-process
// trouble are kept in ~/Library/Logs/Gora/main.log (5 MB x 3). An isolated
// smoke-test profile keeps its own log; a dev run writes main-dev.log. Set up
// after userData: outside macOS the logs folder lives inside it.
const mainLogPath = (() => {
  if (process.env.GORA_USER_DATA_DIR) return join(process.env.GORA_USER_DATA_DIR, "logs", "main.log")
  const name = IS_DEV ? "main-dev.log" : "main.log"
  try {
    return join(app.getPath("logs"), name)
  } catch {
    return join(app.getPath("home"), "Library", "Logs", "Gora", name)
  }
})()
const mainLog = createLogFile({ path: mainLogPath })
teeConsole(mainLog)
watchApp(app, mainLog)
// From here every launch step logs its duration to main.log and a blocked event loop names the step it stalled in (lib/perf/startup-steps.ts).
startStartupLoopWatch()
console.log(
  `[diag] Gora ${app.getVersion()} started: Electron ${process.versions.electron}, ${process.platform} ${process.arch}, pid ${process.pid}, userData ${app.getPath("userData")}`,
)

// Increase V8 old-space limit for renderer/main processes to reduce OOM frequency
// under heavy multi-chat workloads. Must be set before app readiness/window creation.
app.commandLine.appendSwitch("js-flags", "--max-old-space-size=8192")

// URL configuration for optional self-hosted integrations.
export function getBaseUrl(): string {
  return getApiUrl()
}

// Auth manager singleton (use the one from auth-manager module)
let authManager: AuthManager

export function getAuthManager(): AuthManager {
  // First try to get from module, fallback to local variable for backwards compat
  return getAuthManagerFromModule() || authManager
}

/**
 * An MCP OAuth callback this Mac received (deep link or the loopback
 * listener below). Local target: the local flow (lib/mcp-auth) completes it.
 * Server target (S16): the flow is server-owned, so `code`/`state` are
 * relayed to the server's `claude.completeMcpOAuth`; the token is written
 * into the server's ~/.claude.json, never here.
 */
function routeMcpOAuthCallback(code: string, state: string): void {
  if (isProfileFenced()) {
    // Fenced local profile (5.2): no local flow can be pending and nothing local may be written.
    console.warn("[MCP OAuth] profile is fenced by a transfer; callback dropped")
    return
  }
  if (isServerRuntimeTarget()) {
    relayMcpOAuthCallback(code, state)
      .then((relayed) => {
        if (!relayed) console.warn("[MCP OAuth] server connection not ready; callback dropped")
      })
      .catch((error: unknown) => {
        console.error("[MCP OAuth] relaying the callback to the server failed:", error)
      })
    return
  }
  handleMcpOAuthCallback(code, state)
}

// Handle deep link
function handleDeepLink(url: string): void {
  console.log("[DeepLink] Received:", url)

  try {
    const parsed = new URL(url)

    // Handle MCP OAuth callback: gora-agents://mcp-oauth?code=xxx&state=yyy
    if (parsed.pathname === "/mcp-oauth" || parsed.host === "mcp-oauth") {
      const code = parsed.searchParams.get("code")
      const state = parsed.searchParams.get("state")
      if (code && state) {
        routeMcpOAuthCallback(code, state)
        return
      }
    }
  } catch (e) {
    console.error("[DeepLink] Failed to parse:", e)
  }
}

// Register protocol BEFORE app is ready
console.log("[Protocol] ========== PROTOCOL REGISTRATION ==========")
console.log("[Protocol] Protocol:", PROTOCOL)
console.log("[Protocol] Is dev mode (process.defaultApp):", process.defaultApp)
console.log("[Protocol] process.execPath:", process.execPath)
console.log("[Protocol] process.argv:", process.argv)

/**
 * Register the app as the handler for our custom protocol.
 * On macOS, this may not take effect immediately on first install -
 * Launch Services caches protocol handlers and may need time to update.
 */
function registerProtocol(): boolean {
  let success = false
  // Isolated smoke-test profiles must not steal the user's deep links.
  if (process.env.GORA_USER_DATA_DIR) {
    console.log("[Protocol] Skipped for GORA_USER_DATA_DIR profile")
    return false
  }

  if (process.defaultApp) {
    // Dev mode: need to pass execPath and script path
    if (process.argv.length >= 2) {
      success = app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [
        process.argv[1]!,
      ])
      console.log(
        `[Protocol] Dev mode registration:`,
        success ? "success" : "failed",
      )
    } else {
      console.warn("[Protocol] Dev mode: insufficient argv for registration")
    }
  } else {
    // Production mode
    // On Linux (xdg-settings) the call can answer false for a handler the system does have: ask it as well.
    success = app.setAsDefaultProtocolClient(PROTOCOL) || app.isDefaultProtocolClient(PROTOCOL)
    console.log(
      `[Protocol] Production registration:`,
      success ? "success" : "failed",
    )
  }

  return success
}

// Store initial registration result (set in app.whenReady())
let initialRegistration = false

// Verify registration (this checks if OS recognizes us as the handler)
function verifyProtocolRegistration(): void {
  const isDefault = process.defaultApp
    ? app.isDefaultProtocolClient(PROTOCOL, process.execPath, [
        process.argv[1]!,
      ])
    : app.isDefaultProtocolClient(PROTOCOL)

  console.log(`[Protocol] Verification - isDefaultProtocolClient: ${isDefault}`)

  if (!isDefault && initialRegistration) {
    console.warn(
      "[Protocol] Registration returned success but verification failed.",
    )
    console.warn(
      "[Protocol] This is common on first install - macOS Launch Services may need time to update.",
    )
    console.warn("[Protocol] The protocol should work after app restart.")
  }
}

console.log("[Protocol] =============================================")

// Note: app.on("open-url") will be registered in app.whenReady()

// SVG favicon as data URI for auth callback pages (matches web app favicon)
const FAVICON_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADHUlEQVR4nLVXTUhUURg9b7zjNkyyiQoK/5nBgha26ocSaqWpINOirRVkRUbmomUICZkh4ipq4cpJrUVBWFkULSsmdNJEokXJzMpAyJ+JM71rd97c++Y9Rw8MzLvvu98597vnfnPHSiYXAKAIwCqAUgCXADQBqAFQDMBCYUgD+ANgGsAYgPsAUpLTSiYXJPkJAEMAyrG1+AagHcAERVAAB48BeGUHrNjqCl25rhJcqLCfjwN4HbDL/kghF1tADjunsDlgc5ZyoAPAXoc6hCMHC2b8Ev+oGxY2Fzk7+NBil8dSyZ8/G1+fMZWY90w6neAW/89jEGLZnC30wLJu5RSgIz7b26olHu4c0Yoghgb7TdVYoQAqyVJtIvcDKWJs9DGazjQbRQg/SU2r11VBguQUYYLwI0BHkA9qBfIKCHtwvhcPqCC5GyzVA5u1/37MKJyTdOTRtlaEdu3OfL/bd09L5iVGh4CXIJm40JgNC9gMxONx7bhwDtRW78vZCi8ldYsxkRNZFaBBTp1udDXhSGzc05g0oCR/9/Zl4Y2IaG1pzCHk2EYhvBwfJyKRiK/4vH0grDSgnaE92Cr8+vkj65lbsl4B9ed39MlEpoVWVFZtCvHszFc8fDCwnpuQrVmogU7zOUvtF6r7TcYWbglqqvX306tXLrseRekJuQBWwASRT2FPzx10dV3PIn//YjgnLhZ7mnnnpWeolRFejKOuWJLPzszmxF47H82pTvsFXjnNEMpNOOdIMZk0J80jjaMjV8E5qtnkydIc1xV2woRlWbAMF3FujWl7Pn2eMs5xwz++DGGCK4+l0+nwdGIO6XQ6b+9WV3+grtZViJpHbc2BQEByxViB/rKyHasc4AsnOJFGdK5c/TjhjFdBjrW1NZCT3KxAqqHhZCdPEV8wwC5PxtHSVHL/z128BS/GlfE0obyUSnLC5kxRQFH3zRt9k28+iLn577cXF38H5VZIEX5h+m0geen2kuW6unB3tK25j9ys+erAwGDx0SOHe2uqysOVFfsnQ6GypWAw6JvYBOYqKdm2xNz19YfC0bbmXnLyL9pf2OeJikHoflYAAAAASUVORK5CYII=", "base64") // the golem, 16px sprite x2
const FAVICON_DATA_URI = `data:image/png;base64,${FAVICON_PNG.toString("base64")}`

// Start local HTTP server for MCP OAuth callbacks
// This catches http://localhost:{AUTH_SERVER_PORT}/callback?code=xxx&state=yyy
const server = createServer((req, res) => {
    const url = new URL(req.url || "", `http://localhost:${AUTH_SERVER_PORT}`)

    // Serve favicon
    if (url.pathname === "/favicon.ico" || url.pathname === "/favicon.svg" || url.pathname === "/favicon.png") {
      res.writeHead(200, { "Content-Type": "image/png" })
      res.end(FAVICON_PNG)
      return
    }

    if (url.pathname === "/callback") {
      // Handle MCP OAuth callback
      const code = url.searchParams.get("code")
      const state = url.searchParams.get("state")
      console.log(
        "[Auth Server] Received MCP OAuth callback with code:",
        code?.slice(0, 8) + "...",
        "state:",
        state?.slice(0, 8) + "...",
      )

      if (code && state) {
        // Handle the MCP OAuth callback (locally, or relayed to the server)
        routeMcpOAuthCallback(code, state)

        // Send success response and close the browser tab
        res.writeHead(200, { "Content-Type": "text/html" })
        res.end(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <link rel="icon" type="image/png" href="${FAVICON_DATA_URI}">
  <title>Gora - MCP Authentication</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --bg: #09090b;
      --text: #fafafa;
      --text-muted: #71717a;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #ffffff;
        --text: #09090b;
        --text-muted: #71717a;
      }
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      background: var(--bg);
      color: var(--text);
    }
    .container {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
    }
    .logo {
      width: 24px;
      height: 24px;
      margin-bottom: 8px;
    }
    h1 {
      font-size: 14px;
      font-weight: 500;
      margin-bottom: 4px;
    }
    p {
      font-size: 12px;
      color: var(--text-muted);
    }
  </style>
</head>
<body>
  <div class="container">
    <svg class="logo" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path fill-rule="evenodd" clip-rule="evenodd" d="M14.3333 0C15.2538 0 16 0.746192 16 1.66667V11.8333C16 11.9254 15.9254 12 15.8333 12H10.8333C10.7413 12 10.6667 12.0746 10.6667 12.1667V15.8333C10.6667 15.9254 10.592 16 10.5 16H1.66667C0.746192 16 0 15.2538 0 14.3333V12.1888C0 12.0717 0.0617409 11.9632 0.162081 11.903L6.15043 8.30986C6.28644 8.22833 6.24077 8.02716 6.09507 8.00256L6.06511 8H0.166667C0.0746186 8 0 7.92538 0 7.83333V4.16667C0 4.07462 0.0746193 4 0.166667 4H6.5C6.59205 4 6.66667 3.92538 6.66667 3.83333V0.166667C6.66667 0.0746193 6.74129 0 6.83333 0H14.3333ZM6.83333 4C6.74129 4 6.66667 4.07462 6.66667 4.16667V11.8333C6.66667 11.9254 6.74129 12 6.83333 12H10.5C10.592 12 10.6667 11.9254 10.6667 11.8333V4.16667C10.6667 4.07462 10.592 4 10.5 4H6.83333Z" fill="#0033FF"/>
    </svg>
    <h1>MCP Server authenticated</h1>
    <p>You can close this tab</p>
  </div>
  <script>setTimeout(() => window.close(), 1000)</script>
</body>
</html>`)
      } else {
        res.writeHead(400, { "Content-Type": "text/plain" })
        res.end("Missing code or state parameter")
      }
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" })
      res.end("Not found")
    }
  })

// Started only by the instance that holds the single-instance lock (a second
// launch must not try to bind the same port), with an error handler so a busy
// port is logged instead of crashing the main process.
let authServerStarted = false
function startAuthCallbackServer(): void {
  if (authServerStarted) return
  authServerStarted = true
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      console.warn(
        `[Auth Server] Port ${AUTH_SERVER_PORT} is already in use; MCP OAuth callbacks via localhost are unavailable`,
      )
    } else {
      console.error("[Auth Server] Error:", error)
    }
  })
  server.listen(AUTH_SERVER_PORT, "127.0.0.1", () => {
    console.log(`[Auth Server] Listening on http://localhost:${AUTH_SERVER_PORT}`)
  })
}

// Clean up stale lock files from crashed instances
// Returns true if locks were cleaned, false otherwise
function cleanupStaleLocks(): boolean {
  const userDataPath = app.getPath("userData")
  const lockPath = join(userDataPath, "SingletonLock")

  if (!existsSync(lockPath)) return false

  try {
    // SingletonLock is a symlink like "hostname-pid"
    const lockTarget = readlinkSync(lockPath)
    const match = lockTarget.match(/-(\d+)$/)
    if (match) {
      const pid = parseInt(match[1], 10)
      try {
        // Check if process is running (signal 0 doesn't kill, just checks)
        process.kill(pid, 0)
        // Process exists, lock is valid
        console.log("[App] Lock held by running process:", pid)
        return false
      } catch {
        // Process doesn't exist, clean up stale locks
        console.log("[App] Cleaning stale locks (pid", pid, "not running)")
        const filesToRemove = ["SingletonLock", "SingletonSocket", "SingletonCookie"]
        for (const file of filesToRemove) {
          const filePath = join(userDataPath, file)
          if (existsSync(filePath)) {
            try {
              unlinkSync(filePath)
            } catch (e) {
              console.warn("[App] Failed to remove", file, e)
            }
          }
        }
        return true
      }
    }
  } catch (e) {
    console.warn("[App] Failed to check lock file:", e)
  }
  return false
}

// Pre-swap self-test (src/main/updater/self-test.ts): the update helper starts the staged build once to see
// that its main bundle loads. It answers at app ready and exits, taking no lock and starting nothing else.
const selfTestFile = selfTestFileFrom(process.env)
if (selfTestFile) {
  app.whenReady().then(() => finishSelfTest({ file: selfTestFile, version: app.getVersion(), build: currentBuildNumber(), write: (file, text) => writeFileSync(file, text, { mode: 0o600 }), exit: (code) => app.exit(code), log: (m) => console.log(m) }))
}

// Prevent multiple instances
let gotTheLock = selfTestFile ? false : app.requestSingleInstanceLock()

if (!gotTheLock && !selfTestFile) {
  // Maybe stale lock - try cleanup and retry once
  const cleaned = cleanupStaleLocks()
  if (cleaned) {
    gotTheLock = app.requestSingleInstanceLock()
  }
  if (!gotTheLock) {
    app.quit()
  }
}

if (gotTheLock) {
  startAuthCallbackServer()
  const protectedStartupAbort = new AbortController()

  const startupWindows = createStartupWindowLifecycle({
    getWindows: getAllWindows,
    createWindow: createMainWindow,
  })

  // Handle second instance launch (also handles deep links on Windows/Linux)
  app.on("second-instance", (_event, commandLine) => {
    // Check for deep link in command line args
    const url = commandLine.find((arg) => arg.startsWith(`${PROTOCOL}://`))
    if (url) {
      handleDeepLink(url)
    }

    startupWindows.onSecondInstance()
  })

  // App ready
  app.whenReady().then(async () => {
    startupMark("app-ready")
    // Set dev mode app name (userData path was already set before requestSingleInstanceLock)
    // if (IS_DEV) {
    //   app.name = "Agents Dev"
    // }


    // Register protocol handler (must be after app is ready)
    initialRegistration = startupStepSync("protocol", registerProtocol)

    // Handle deep link on macOS (app already running)
    app.on("open-url", (event, url) => {
      console.log("[Protocol] open-url event received:", url)
      event.preventDefault()
      handleDeepLink(url)
    })

    // Set app user model ID for Windows (different in dev to avoid taskbar conflicts)
    if (process.platform === "win32") {
      app.setAppUserModelId(IS_DEV ? "home.gora.app.dev" : "home.gora.app")
    }

    console.log(`[App] Starting Gora${IS_DEV ? " (DEV)" : ""}...`)

    // Verify protocol registration after app is ready
    // This helps diagnose first-install issues where the protocol isn't recognized yet
    verifyProtocolRegistration()

    // Get Claude Code version for About panel
    let claudeCodeVersion = "unknown"
    try {
      const isDev = !app.isPackaged
      const versionPath = isDev
        ? join(app.getAppPath(), "resources/bin/VERSION")
        : join(process.resourcesPath, "bin/VERSION")

      if (existsSync(versionPath)) {
        const versionContent = readFileSync(versionPath, "utf-8")
        claudeCodeVersion = versionContent.split("\n")[0]?.trim() || "unknown"
      }
    } catch (error) {
      console.warn("[App] Failed to read Claude Code version:", error)
    }

    // Set About panel options with Claude Code version
    app.setAboutPanelOptions({
      applicationName: "Gora",
      applicationVersion: app.getVersion(),
      version: `Claude Code ${claudeCodeVersion}`,
      copyright: "Copyright © 2026 Gora",
    })

    // Track devtools unlock state (hidden feature - 5 clicks on Beta tab)
    let devToolsUnlocked = false

    // Menu icons: PNG template for settings (auto light/dark via "Template" suffix),
    // macOS native SF Symbol for terminal
    const settingsMenuIcon = nativeImage.createFromPath(
      join(__dirname, "../../build/settingsTemplate.png")
    )
    const terminalMenuIcon = process.platform === "darwin"
      ? nativeImage.createFromNamedImage("terminal")?.resize({ width: 12, height: 12 })
      : null

    // Function to build and set application menu
    const buildMenu = () => {
      // Show devtools menu item only in dev mode or when unlocked
      const showDevTools = !app.isPackaged || devToolsUnlocked
      const template: Electron.MenuItemConstructorOptions[] = [
        {
          label: app.name,
          submenu: [
            {
              label: "About Gora",
              click: () => app.showAboutPanel(),
            },
            { type: "separator" },
            {
              label: "Settings...",
              ...(settingsMenuIcon && { icon: settingsMenuIcon }),
              accelerator: "CmdOrCtrl+,",
              click: () => {
                const win = getWindow()
                if (win) {
                  win.webContents.send("shortcut:open-settings")
                }
              },
            },
            { type: "separator" },
            {
              label: isCliInstalled()
                ? "Uninstall 'gora' Command..."
                : "Install 'gora' Command in PATH...",
              ...(terminalMenuIcon && { icon: terminalMenuIcon }),
              click: async () => {
                const { dialog } = await import("electron")
                if (isCliInstalled()) {
                  const result = await uninstallCli()
                  if (result.success) {
                    dialog.showMessageBox({
                      type: "info",
                      message: "CLI command uninstalled",
                      detail: "The 'gora' command has been removed from your PATH.",
                    })
                    buildMenu()
                  } else {
                    dialog.showErrorBox("Uninstallation Failed", result.error || "Unknown error")
                  }
                } else {
                  const result = await installCli()
                  if (result.success) {
                    dialog.showMessageBox({
                      type: "info",
                      message: "CLI command installed",
                      detail:
                        "You can now use 'gora .' in any terminal to open Gora in that directory.",
                    })
                    buildMenu()
                  } else {
                    dialog.showErrorBox("Installation Failed", result.error || "Unknown error")
                  }
                }
              },
            },
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            {
              label: "Quit",
              accelerator: "CmdOrCtrl+Q",
              click: async () => {
                if (
                  hasActiveClaudeSessions() ||
                  hasActiveCodexStreams() ||
                  hasActiveAcpEngineStreams()
                ) {
                  const { dialog } = await import("electron")
                  const { response } = await dialog.showMessageBox({
                    type: "warning",
                    buttons: ["Cancel", "Quit Anyway"],
                    defaultId: 0,
                    cancelId: 0,
                    title: "Active Sessions",
                    message: "There are active agent sessions running.",
                    detail: "Quitting now will interrupt them. Are you sure you want to quit?",
                  })
                  if (response === 1) {
                    // The before-quit handshake preserves drafts before aborting
                    // sessions and closing the database.
                    app.quit()
                  }
                } else {
                  app.quit()
                }
              },
            },
          ],
        },
        {
          label: "File",
          submenu: [
            {
              label: "New Chat",
              accelerator: "CmdOrCtrl+N",
              click: () => {
                console.log("[Menu] New Chat clicked (Cmd+N)")
                const win = getWindow()
                if (win) {
                  console.log("[Menu] Sending shortcut:new-agent to renderer")
                  win.webContents.send("shortcut:new-agent")
                } else {
                  console.log("[Menu] No window found!")
                }
              },
            },
            {
              label: "New Window",
              accelerator: "CmdOrCtrl+Shift+N",
              click: () => {
                console.log("[Menu] New Window clicked (Cmd+Shift+N)")
                createWindow()
              },
            },
            { type: "separator" },
            {
              label: "Close Window",
              accelerator: "CmdOrCtrl+W",
              click: () => {
                const win = getWindow()
                if (win) {
                  win.close()
                }
              },
            },
          ],
        },
        {
          label: "Edit",
          submenu: [
            { role: "undo" },
            { role: "redo" },
            { type: "separator" },
            { role: "cut" },
            { role: "copy" },
            { role: "paste" },
            { role: "selectAll" },
          ],
        },
        {
          label: "View",
          submenu: [
            // Cmd+R is disabled to prevent accidental page refresh
            // Cmd+Shift+R reloads but warns if there are active streams
            {
              label: "Force Reload",
              accelerator: "CmdOrCtrl+Shift+R",
              click: () => {
                const win = BrowserWindow.getFocusedWindow()
                if (!win) return
                if (
                  hasActiveClaudeSessions() ||
                  hasActiveCodexStreams() ||
                  hasActiveAcpEngineStreams()
                ) {
                  dialog
                    .showMessageBox(win, {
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
                        abortAllAcpEngineStreams()
                        win.webContents.reloadIgnoringCache()
                      }
                    })
                } else {
                  win.webContents.reloadIgnoringCache()
                }
              },
            },
            // Only show DevTools in dev mode or when unlocked via hidden feature
            ...(showDevTools ? [{ role: "toggleDevTools" as const }] : []),
            { type: "separator" },
            { role: "resetZoom" },
            { role: "zoomIn" },
            { role: "zoomOut" },
            { type: "separator" },
            { role: "togglefullscreen" },
          ],
        },
        {
          label: "Help",
          role: "help",
          submenu: [
            {
              label: "Report a Bug…",
              click: () => {
                const win = getWindow()
                if (win) win.webContents.send("shortcut:report-bug")
              },
            },
          ],
        },
        {
          label: "Window",
          submenu: [
            { role: "minimize" },
            { role: "zoom" },
            { type: "separator" },
            { role: "front" },
          ],
        },
      ]
      Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    }

    // macOS: Set dock menu (right-click on dock icon)
    if (process.platform === "darwin") {
      const dockMenu = Menu.buildFromTemplate([
        {
          label: "New Window",
          click: () => {
            console.log("[Dock] New Window clicked")
            createWindow()
          },
        },
      ])
      app.dock?.setMenu(dockMenu)
    }

    // Unlock devtools and rebuild menu (called from renderer via IPC)
    const unlockDevTools = () => {
      if (!devToolsUnlocked) {
        devToolsUnlocked = true
        console.log("[App] DevTools unlocked via hidden feature")
        buildMenu()
      }
    }

    // Expose unlockDevTools globally for IPC handler
    ;(global as any).__unlockDevTools = unlockDevTools

    // Build initial menu
    startupStepSync("menu", buildMenu)

    // Initialize local profile manager (uses singleton from auth-manager module)
    authManager = startupStepSync("profile", () => initAuthManager(!!process.env.ELECTRON_RENDERER_URL))
    console.log("[App] Local profile manager initialized")
    // First-run wizard state: a brand-new installation shows it, an update of a configured one never does.
    startupStepSync("onboarding", () => initOnboardingStore({
      dir: getRuntime().host.paths.userData,
      profileExisted: authManager.profileExisted,
      serverConfigured: hasServerTargetFile(getRuntime().host.paths.data),
      demo: isDemoMode(),
    }))

    // Initialize analytics after profile manager so we can identify user
    startupStepSync("analytics", initAnalytics)

    // Identify local profile for analytics
    const localUser = authManager.getUser()
    if (localUser) {
      identify(localUser.id, { email: localUser.email })
      console.log("[Analytics] Local profile identified:", localUser.id)
    }

    // Track app opened
    trackAppOpened()

    // Resolve the runtime target before anything opens the local database
    // (server-runtime S9). On a server target no local agents.db is created
    // or opened: the domain runs on the server and the renderer's calls are
    // forwarded by the desktop facade router (windows/main.ts).
    const serverConnection = startupStepSync("server-connection.init", initServerConnection)
    const runtimeTarget = serverConnection.getActiveTarget()
    // "server" | "fenced" | "local" (server-connection/startup-mode.ts).
    const startupMode = serverConnection.getStartupMode()
    if (startupMode.kind === "server") {
      console.log(
        `[App] Runtime target: server ${startupMode.target.serverId} (profile ${startupMode.target.profileId}` +
          `${startupMode.target.sshHost ? `, via ssh ${startupMode.target.sshHost}` : ""}); ` +
          "local database and background runners are not started",
      )
      await startupStep("server-connection.start", () => serverConnection.start())
      // main.log: one line per change of the connection or its tunnel.
      let connectionLogged = ""
      const logConnection = (status: ReturnType<typeof serverConnection.getStatus>) => {
        const line = connectionLine(status)
        if (line === connectionLogged) return
        connectionLogged = line
        console.log(line)
      }
      logConnection(serverConnection.getStatus())
      serverConnection.onChange(logConnection)
      // Sleep and wake: ssh notices a session that died during sleep only
      // after its keep-alives (~30 s offline after every wake). Probe the
      // forward at once on wake and replace a dead ssh immediately; while
      // asleep (dark wakes) a dropped forward does not keep respawning ssh.
      powerMonitor.on("suspend", () => {
        console.log("[diag] power: suspend")
        serverConnection.sleep()
      })
      for (const event of ["resume", "unlock-screen"] as const) {
        powerMonitor.on(event as "resume", () => {
          console.log(`[diag] power: ${event}`)
          void serverConnection.wake().catch((error: unknown) => {
            console.error("[server-connection] wake failed:", error)
          })
        })
      }
      // Network change and window focus end an outage at once (backoff reset, ssh respawned) and
      // verify a seemingly healthy link; a visible window caps the reconnect backoff at 10 s.
      watchNetwork({
        onChange: () => {
          console.log("[diag] network: addresses changed")
          void serverConnection.refresh("network").catch((error: unknown) => {
            console.error("[server-connection] network refresh failed:", error)
          })
        },
      })
      const syncVisible = () => {
        serverConnection.setVisible(BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized()))
      }
      app.on("browser-window-focus", () => {
        syncVisible()
        void serverConnection.refresh("focus").catch(() => {})
      })
      app.on("browser-window-blur", () => setTimeout(syncVisible, 0))
      app.on("browser-window-created", () => setTimeout(syncVisible, 0))
      syncVisible()
    } else if (startupMode.kind === "fenced") {
      // Verified profile transfer (server-runtime 5.2): a profile fenced by
      // `transfer cutover` belongs to the transfer (or already to the server) and
      // is never opened locally — no database, no runners, no local writes. The
      // app still starts: the renderer shows the "connect to your server"
      // screen, where the device token is saved in an owner-only file;
      // the desktop router refuses every domain procedure
      // with PROFILE_FENCED until the owner has connected and relaunched.
      console.warn(
        `[App] Profile is fenced by transfer ${startupMode.fence.transferId}` +
          `${startupMode.fence.activatedAt ? " (activated on the server)" : ""}; ` +
          "starting without the local database and background runners — connect to the server in the app",
      )
    } else {
      // Initialize the local database
      try {
        startupStepSync("database", openProfileDatabase)
        console.log("[App] Database initialized")
        // S14: runs a previous process left accepted/running are reconciled
        // (interrupted/uncertain) before the window can start a new one.
        recoverInterruptedRunsOnStartup()
      } catch (error) {
        console.error("[App] Failed to initialize database:", error)
      }
    }

    // «Файлы» without a server (development harness): GORA_LOCAL_FILES_ROOT holds
    // library/ and workspaces/ like the server's GORA_FILES_ROOT.
    const localFilesRoot = startupMode.kind === "local" ? process.env.GORA_LOCAL_FILES_ROOT : undefined
    if (localFilesRoot) {
      setFileManager(createFileManager({
        filesRoot: localFilesRoot,
        // Getters: the names follow the interface language at call time, not the language at startup.
        roots: [{ id: "library", label: () => tm("srvConnection.roots.library") }, { id: "workspaces", label: () => tm("srvConnection.roots.projects") }],
      }))
    }
    const localDriveFile = localFilesRoot
      ? async (path: string) => { const file = await getFileManager().openForRead(path); return { abs: file.abs, size: file.size, mime: file.mime } }
      : undefined

    // Demo mode: pages never reach a provider API (e.g. the OpenRouter model list).
    if (isDemoMode()) {
      installDemoNetworkBlock([session.defaultSession, session.fromPartition("persist:main"), session.fromPartition("persist:preview")])
    }

    // gora-asset://<id> for diary media, space sources and project icons (S15):
    // the local target streams from the assets root with Range support; the
    // server target forwards GET /assets/:id with the device token added inside
    // the main process (the renderer only ever sees the asset id).
    startupStepSync("asset-protocol", () => installAssetProtocol(
      [session.defaultSession, session.fromPartition("persist:main"), session.fromPartition("persist:preview")],
      {
        // The asset store reads the local database: only the unfenced local target has one.
        resolveLocal: (assetId) => (startupMode.kind === "local" ? getAssetStore().resolveFile(assetId) : null),
        resolveLocalDriveFile: localDriveFile,
        fetchFromServer:
          runtimeTarget.kind === "server" ? (path, init) => serverConnection.fetchServerResource(path, init) : null,
      },
    ))

    // Performance log (~/Library/Logs/Gora/perf.log): before the first window, so that window is watched.
    startupStepSync("perf-log", startPerfLog)

    // The Mac executor's window API answers from the first moment: its handlers exist before the
    // window loads (the executor itself starts after the first paint, below), so the renderer's
    // first «executor:get-state» never meets a missing handler.
    if (process.platform === "darwin") {
      installExecutorIpcGate({ ipcMain, app, getWindow: () => getAllWindows()[0] ?? null, devRendererUrl: process.env.ELECTRON_RENDERER_URL })
    } else {
      installUnsupportedExecutorIpc(ipcMain)
    }
    // Where secrets are kept, and the consent to the file fallback on a Linux desktop without a keyring.
    registerSecretStorageIpc({
      ipcMain, app, getWindow: () => getAllWindows()[0] ?? null, devRendererUrl: process.env.ELECTRON_RENDERER_URL,
      status: () => (electronRuntime.secrets as { status?: () => SecretStorageStatus }).status?.() ?? { mode: "system", platform: process.platform, backend: null, fallbackOffered: false },
    })

    // Create main window
    const mainWindow = startupStepSync("main-window", createMainWindow)
    startupMark("window-created")
    startupWindows.markReady(mainWindow)

    // Auto-update from the Gora server (signed releases): checks, downloads, installs on quit or restart,
    // and confirms the new build's health after an install (window loaded and stable; the server being reachable is not required).
    try {
      const updater = initUpdater({ connection: serverConnection, serverMode: startupMode.kind === "server" })
      if (mainWindow.webContents.isLoading()) mainWindow.webContents.once("did-finish-load", () => updater.reportWindowLoaded())
      else updater.reportWindowLoaded()
      mainWindow.webContents.on("render-process-gone", (_event, details) => updater.reportRendererGone(details.reason))
    } catch (error) {
      console.error("[updater] failed to start:", error)
    }

    // Core navigation/first paint precedes optional protected native services.
    // Their failure must not abort the remaining core startup lifecycle.
    if (process.platform === "darwin") {
      void startProtectedServicesAfterFirstPaint({
        window: mainWindow,
        signal: protectedStartupAbort.signal,
        initialize: async (isCancelled) => {
          startupMark("protected-services-start")
          // This trusted local service never opens the domain database. It may run
          // while the authoritative profile is on the server (or locally fenced).
          // Until the real vault gate is installed it refuses all broad access.
          if (process.platform === "darwin") {
            const executor = await startupStep("mac-executor", () => initializeMacExecutor({
              dataDirectory: electronRuntime.host.paths.data,
              userDataDirectory: electronRuntime.host.paths.userData,
              homeDirectory: electronRuntime.host.paths.home,
              vaultPolicy: {
                cacheDirectory: join(electronRuntime.host.paths.data, "vault-client"),
                privateVolumeMountPoint: join(electronRuntime.host.paths.home, "Gora Private"),
              },
              getConnection: async () => serverConnection.getMacExecutorConnection(),
              // the launch-time Keychain read waits until getSystemIdleState says the owner is at the Mac
              powerMonitor,
              // the window open NOW: closing the window and reopening it from the Dock makes a new one, and the first one is
              // destroyed (holding it made every Mac-access request «rejected» and pairing look lost)
              getWindow: () => getAllWindows().find((w) => !w.isDestroyed()) ?? null,
            }))
            if (isCancelled()) { await shutdownMacExecutor(); return }
            setLocalExecutorStatus(() => executor.getState())
            // Default agent tools (cli-hub) on this Mac: set up in the background once Mac access is paired and on
            // (the owner's switch in Settings turns it off); never on the UI thread, a failure is only logged
            // Optional: a failure here must never keep the services after Mac access (Finder, cloud) from starting
            let offAgentTools: () => void = () => {}
            try {
              const macAgentTools = createMacAgentTools({ home: electronRuntime.host.paths.home, stateFile: join(electronRuntime.host.paths.data, "agent-tools.json") })
              setMacAgentTools(macAgentTools)
              const setUpAgentTools = (state: ReturnType<typeof executor.getState>) => {
                if (state.enabled && state.pairedServer) void macAgentTools.ensureAll({ opportunistic: true }).catch(() => {})
              }
              offAgentTools = executor.onState(setUpAgentTools)
              setUpAgentTools(executor.getState())
            } catch (error) {
              console.warn("[agent-tools] Mac setup skipped:", error instanceof Error ? error.message : error)
            }
            // Reconnect Mac access only when the link to the server really changed: another server or profile, a new
            // tunnel address, or the connection came back after a drop. Every probe and tunnel heartbeat also emits a
            // change, and a reconnect ends every grant, so reconnecting on each of them revoked access seconds after the
            // owner gave it.
            let executorLink = ""
            const unsubscribeExecutorConnection = serverConnection.onChange((status) => {
              const up = status.status === "connected" || status.status === "local"
              const link = up ? `${status.kind}|${status.serverId ?? ""}|${status.profileId ?? ""}|${status.baseUrl ?? ""}` : "down"
              if (link === executorLink) return
              executorLink = link
              if (link === "down") return
              if (!protectedStartupAbort.signal.aborted) void executor.reconnect().catch(() => {})
            })
            electronRuntime.lifecycle.onShutdown({ name: "mac-executor", run: async () => {
              unsubscribeExecutorConnection()
              offAgentTools()
              setMacAgentTools(null)
              setLocalExecutorStatus(undefined)
              await shutdownMacExecutor()
            } })
          }
      
          if (process.platform === "darwin" && startupMode.kind === "server") {
            // One Finder disk «Gora» (0.0.113): the server's files over Gora's own
            // WebDAV. The SMB share and «Личное облако» stay dormant; their old
            // mounts are ejected quietly on the first launch.
            const drive = startupStepSync("gora-drive.init", () => initializeGoraDrive({
              connection: serverConnection, dataDir: electronRuntime.host.paths.data, home: electronRuntime.host.paths.home,
              onAutoMountChange: () => { try { applyLoginItem() } catch { /* best effort */ } },
            }))
            setCloudSignedInProvider(() => drive.service.autoMount())
            setGoraDrive(drive.service)
            const offResume = (() => { const wake = () => void drive.wake().catch(() => {}); powerMonitor.on("resume", wake); powerMonitor.on("unlock-screen", wake); return () => { powerMonitor.off("resume", wake); powerMonitor.off("unlock-screen", wake) } })()
            disposeGoraDrive = async () => { offResume(); await drive.dispose(); setGoraDrive(null) }
            electronRuntime.lifecycle.onShutdown({ name: "gora-drive", run: disposeGoraDrive })
            // Mounting may wait on the server; the vault gate below must not.
            void drive.start().then(() => { try { applyLoginItem() } catch { /* best effort */ } }, () => {})
            if (isCancelled()) { await disposeGoraDrive(); return }
            const cloud = await startupStep("desktop-cloud", () => initializeDesktopCloud({ connection: serverConnection, getWindow: () => getAllWindows().find((w) => !w.isDestroyed()) ?? null }))
            if (isCancelled()) { await cloud?.dispose(); return }
            if (cloud) {
              let disposing: Promise<void> | undefined
              disposeDesktopCloud = () => disposing ??= cloud.dispose()
              electronRuntime.lifecycle.onShutdown({ name: "vault-owner", run: disposeDesktopCloud })
            }
          }
        },
        onUnavailable: (reason, error) => {
          const errorClass = error instanceof Error &&
            ["Error", "TypeError", "ReferenceError", "SyntaxError", "RangeError", "EvalError", "URIError", "AggregateError", "DOMException"].includes(error.name)
            ? error.name : "Other"
          console.error("[App] Optional protected services unavailable:", reason,
            errorClass)
        },
      })
    }

    if (startupMode.kind === "local") {
      // Background recovery starts a few seconds after the window is ready
      // so it never competes with first paint.
      let deferredStartupDone = false
      const runDeferredStartup = () => {
        if (deferredStartupDone) return
        deferredStartupDone = true
        // Remote board sync + run retention sweep.
        startDomainServices()
        // Agents run on this Mac: one skills folder for Claude, Codex and Kimi.
        void ensureSharedSkills()
      }
      mainWindow.once("ready-to-show", () => {
        setTimeout(runDeferredStartup, 3000)
      })
      // Fallback in case ready-to-show never fires.
      setTimeout(runDeferredStartup, 15_000)

      // Warm up MCP cache 3 seconds after startup (background, non-blocking)
      // This populates the cache so all future sessions can use filtered MCP servers
      setTimeout(() => {
        void warmUpMcpCaches()
      }, 3000)
    }

    // Handle directory argument from CLI (e.g., `gora /path/to/project`)
    parseLaunchDirectory()

    // Handle deep link from app launch (Windows/Linux)
    const deepLinkUrl = process.argv.find((arg) =>
      arg.startsWith(`${PROTOCOL}://`),
    )
    if (deepLinkUrl) {
      handleDeepLink(deepLinkUrl)
    }

    // macOS: Re-create window when dock icon is clicked
    app.on("activate", () => {
      const windows = BrowserWindow.getAllWindows()
      if (windows.length === 0) {
        createMainWindow()
      } else if (!windows.some((window) => window.isVisible())) {
        // Started hidden at login: the Dock click opens the window.
        windows[0].show()
      }
    })
  })

  // Quit when all windows are closed (except on macOS)
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit()
    }
  })

  // Cleanup before quit.
  //
  // Abort in-flight agent streams BEFORE closing the DB. Their cleanup handlers
  // persist partial output on the next tick; the awaited async teardown below
  // gives them that window while the connection is still open. Previously the
  // DB was closed first, so a stream still writing on shutdown/reload threw
  // "The database connection is not open" and dropped the partial response.
  const SHUTDOWN_DEADLINE_MS = 4_000
  let quitCleanupStarted = false
  let quitCleanupComplete = false
  app.on("before-quit", (event) => {
    if (quitCleanupComplete) return
    event.preventDefault()
    if (quitCleanupStarted) return
    quitCleanupStarted = true
    void (async () => {
      // A running «Было/Стало» capture goes first: its hidden pages and pixel work must not starve the handshake below
      cancelDesktopCaptures("quit")
      // A running iPhone-setup download or install ends with the app (its process group is killed), not left to the OS
      try { stopIosSetupForQuit() } catch { /* never block quit */ }
      // Keep the DB and all services alive until every renderer has a saved or
      // durably recoverable draft. A failed/timeout preparation cancels quit.
      try {
        await prepareDocumentWindows(BrowserWindow.getAllWindows())
      } catch (error) {
        quitCleanupStarted = false
        setIsQuitting(false)
        // An update helper may be waiting for this quit: tell the updater it will not happen.
        getUpdater()?.reportQuitCancelled()
        console.error("[App] Quit cancelled while preserving documents:", error)
        void dialog.showMessageBox({ type: "error", title: tm("srvConnection.quit.failedTitle"),
          message: tm("srvConnection.quit.draftsApp"),
          detail: error instanceof Error ? error.message : String(error) })
        return
      }
      protectedStartupAbort.abort()
      setIsQuitting(true)
      console.log("[App] Shutting down...")
      // Each step is isolated so one failure cannot skip the rest, and the
      // async teardown is bounded by an overall deadline so quit never hangs.
      const step = runShutdownStep
      // Saves of files opened from «Файлы» in Mac apps (up to 8 s, before the
      // server connection closes and outside the teardown deadline).
      await step("files-writeback", () => flushFilesWriteback(8000))
      const teardown = (async () => {
        // Private cleanup and native volumes still need the authenticated
        // server connection; finish these before its lifecycle closes SSH.
        await step("vault-owner", () => disposeDesktopCloud?.())
        await step("gora-drive", () => disposeGoraDrive?.())
        await step("mac-executor", () => shutdownMacExecutor())
        if (isServerRuntimeTarget() || isProfileFenced()) {
          // Server runtime (or a local profile fenced by a transfer, 5.2):
          // nothing local was started besides the auth callback server, git
          // watchers and analytics; the server connection (tunnel, client,
          // events bridge) is a lifecycle step.
          await step("auth-server", () => {
            if (server.listening) server.close()
          })
          await step("git-watchers", () => cleanupGitWatchers())
          await step("analytics", () => shutdownAnalytics())
          await step("lifecycle", () => electronRuntime.lifecycle.runShutdownSteps())
          return
        }
        // Synchronous aborts first so streams persist partial output while
        // the DB is still open (oauth, provider logins, claude, codex, acp,
        // openai-compatible — see bootstrap/domain-runtime.ts).
        await abortDomainStreams()
        await step("auth-server", () => {
          if (server.listening) server.close()
        })
        // Async services in parallel: board sync, the desktop-owned steps
        // below.
        await stopDomainServices({
          alongside: [
            { name: "git-watchers", run: () => cleanupGitWatchers() },
            { name: "analytics", run: () => shutdownAnalytics() },
          ],
        })
        // Previews started by «Запустить превью» run in their own process groups: stop them with the app.
        await step("preview-runner", () => disposePreviewRunner())
        // Steps registered through Lifecycle.onShutdown (none today).
        await step("lifecycle", () => electronRuntime.lifecycle.runShutdownSteps())
      })()
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<void>((resolve) => {
        deadlineTimer = setTimeout(() => {
          console.warn("[App] Shutdown deadline reached; closing database")
          resolve()
        }, SHUTDOWN_DEADLINE_MS)
      })
      try {
        await Promise.race([teardown, deadline])
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer)
        try {
          closeDatabase()
        } catch (error) {
          console.error("[App] Failed to close database:", error)
        }
        quitCleanupComplete = true
        app.quit()
      }
    })()
  })

  // Handle uncaught exceptions
  // Both reach main.log with their stacks through the console tee (windows/desktop-log.ts).
  process.on("uncaughtException", (error) => {
    console.error("[App] Uncaught exception:", error)
  })

  process.on("unhandledRejection", (reason) => {
    console.error("[App] Unhandled rejection:", reason)
  })
}
