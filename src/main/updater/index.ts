/** Wires the Updater to Electron: server client, IPC, window events, quit hook. */
import { execFile, spawn } from "node:child_process"
import { app, BrowserWindow, ipcMain } from "electron"
import { promisify } from "node:util"
import { PINNED_GITHUB_RELEASE_KEYS, PINNED_RELEASE_PUBLIC_KEYS } from "../../shared/release-pubkey"
import { isUpdateChannel, isUpdateSource } from "../../shared/updates"
import { createGithubFetch } from "./github-fetch"
import type { ServerConnection } from "../server-connection/connection"
import { buildMarker, currentBuildNumber } from "./build"
import { Updater, type UpdaterStatus } from "./updater"

const execFileAsync = promisify(execFile)

export const UPDATER_CHANNELS = {
  status: "updater:status",
  check: "updater:check",
  install: "updater:install",
  rollback: "updater:rollback",
  setChannel: "updater:set-channel",
  setSource: "updater:set-source",
  setInstallOnQuit: "updater:set-install-on-quit",
  changed: "updater:status-changed",
} as const

let instance: Updater | null = null

/**
 * Development only (never in a packaged app): point the GitHub source at another origin, e.g. a local fake of GitHub.
 * `GORA_GITHUB_WEB_BASE` / `GORA_GITHUB_API_BASE` are origins; requests and redirects to any host are then allowed over http.
 */
function githubOverride(): { webBase?: string; apiBase?: string; fetch?: ReturnType<typeof createGithubFetch> } | undefined {
  if (app.isPackaged) return undefined
  const webBase = process.env.GORA_GITHUB_WEB_BASE
  const apiBase = process.env.GORA_GITHUB_API_BASE
  if (!webBase && !apiBase) return undefined
  return { ...(webBase ? { webBase } : {}), ...(apiBase ? { apiBase } : {}), fetch: createGithubFetch({ allowHost: () => true, allowInsecure: true }) }
}

export function getUpdater(): Updater | null {
  return instance
}

export function initUpdater(options: { connection: ServerConnection; serverMode: boolean }): Updater {
  const { connection } = options
  const updater = new Updater({
    userData: app.getPath("userData"),
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    serverMode: options.serverMode,
    appVersion: app.getVersion(),
    currentBuild: currentBuildNumber(),
    execPath: process.execPath,
    appImagePath: process.env.APPIMAGE,
    pid: process.pid,
    publicKeys: process.env.GORA_RELEASE_PUBKEY_OVERRIDE && !app.isPackaged ? [process.env.GORA_RELEASE_PUBKEY_OVERRIDE] : PINNED_RELEASE_PUBLIC_KEYS,
    githubKeys: process.env.GORA_GITHUB_RELEASE_PUBKEY_OVERRIDE && !app.isPackaged ? [process.env.GORA_GITHUB_RELEASE_PUBKEY_OVERRIDE] : PINNED_GITHUB_RELEASE_KEYS,
    github: githubOverride(),
    portable: !!process.env.PORTABLE_EXECUTABLE_FILE,
    query: async (path, input) => {
      const client = connection.getClient()
      if (!client) throw new Error("server is not connected")
      return client.query(path, input)
    },
    fetchResource: (path, init) => connection.fetchServerResource(path, init),
    exec: (file, args) => execFileAsync(file, args, { maxBuffer: 8 * 1024 * 1024 }).then(({ stdout, stderr }) => ({ stdout: String(stdout), stderr: String(stderr) }), (error: { stdout?: string; stderr?: string; message: string }) => {
      // codesign reports on stderr and signals problems by exit code: keep the text for the caller.
      throw Object.assign(new Error(`${error.message}\n${error.stderr ?? ""}`.trim()), { stdout: error.stdout, stderr: error.stderr })
    }),
    spawnHelper: (command, args) => {
      const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true })
      child.unref()
    },
    quit: () => app.quit(),
    log: (message) => console.log(message),
  })
  instance = updater
  console.log(`[updater] ${buildMarker()}`)

  const broadcast = (status: UpdaterStatus) => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send(UPDATER_CHANNELS.changed, status)
  }
  updater.onStatus(broadcast)
  ipcMain.handle(UPDATER_CHANNELS.status, () => updater.getStatus())
  ipcMain.handle(UPDATER_CHANNELS.check, () => updater.check({ manual: true }))
  ipcMain.handle(UPDATER_CHANNELS.install, () => updater.install({ restartNow: true }))
  ipcMain.handle(UPDATER_CHANNELS.rollback, () => updater.rollback())
  ipcMain.handle(UPDATER_CHANNELS.setChannel, (_event, channel: unknown) => { if (channel === "server") updater.setChannel(null); else if (isUpdateChannel(channel)) updater.setChannel(channel) })
  ipcMain.handle(UPDATER_CHANNELS.setSource, (_event, source: unknown) => { if (isUpdateSource(source)) updater.setSource(source) })
  ipcMain.handle(UPDATER_CHANNELS.setInstallOnQuit, (_event, value: unknown) => updater.setInstallOnQuit(value === true))

  connection.onChange((status) => { if (status.status === "connected") updater.reportServerConnected() })
  if (connection.getStatus().status === "connected") updater.reportServerConnected()
  app.on("will-quit", () => updater.onWillQuit())
  updater.start()
  return updater
}
