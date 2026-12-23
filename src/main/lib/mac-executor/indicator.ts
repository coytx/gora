import { tm } from "../i18n"
import type { ExecutorLocalState } from "../../../shared/executor-protocol/local-api"
import { executorStandingScopeShort } from "../../../shared/executor-protocol/local-api"
import type { Scope } from "../../../shared/executor-protocol"
import { MENU_ICONS, type MenuIcon } from "./menu-icons"

export interface ExecutorMenuEntry {
  /** "header" is a small grey caption, "separator" a line. */
  type?: "header" | "separator"
  label?: string
  icon?: MenuIcon
  click?(): void
  submenu?: ExecutorMenuEntry[]
}
/** What the menu bar shows: nothing while the AI has no access, otherwise the coil, marked when access is paused or asked for. */
export type ExecutorIndicatorMode = "off" | "on" | "paused" | "asks"
export interface ExecutorIndicatorAdapter {
  update(title: string, entries: ExecutorMenuEntry[], mode: ExecutorIndicatorMode): void
  dispose(): void
}
export interface ExecutorIndicatorActions {
  stop(grantId?: string): void
  stopStanding?(): void
  pauseForVault?(): void
  resumeAfterVault?(): void
  /** Brings the Gora window up; with "settings" on «Доступ ИИ к Mac». */
  open?(place: "window" | "settings"): void
}
const SCOPE_ICONS: Record<Scope, MenuIcon> = {
  terminal: "terminal", "files.rw": "folder", "ui.app": "pointer", "ui.browser": "globe", "ui.preview": "preview",
  "install.typed": "download", "ios.simulator": "phone", "computer.full": "laptop",
}
const minutesLeft = (ms: number) => {
  const minutes = Math.max(1, Math.ceil(ms / 60000))
  return minutes >= 120 ? tm("srvVault.indicator.hours", { count: String(Math.round(minutes / 60)) }) : tm("srvVault.indicator.minutes", { count: String(minutes) })
}

/** Menu-bar indicator: always shows whether the AI can act on this Mac and
 * offers Stop without opening the Gora window. Plain words, in the owner's language. */
export class ExecutorIndicator {
  readonly #actions: ExecutorIndicatorActions
  /** What the adapter shows now: the 1 s lifecycle tick must not rebuild the tray and Dock menus when nothing changed. */
  #shown: string | null = null
  constructor(readonly adapter: ExecutorIndicatorAdapter, actions: ExecutorIndicatorActions | ((grantId?: string) => void)) {
    this.#actions = typeof actions === "function" ? { stop: actions } : actions
  }
  update(state: ExecutorLocalState): void {
    const { open } = this.#actions
    const grants = state.grants.filter(g => g.state !== "ended"), standing = state.standing, perRun = grants.filter(g => !g.standing)
    const paused = standing ? standing.vaultPaused : grants.length > 0 && grants.every(g => g.state === "suspended")
    const mode: ExecutorIndicatorMode = state.requests.length ? "asks" : !standing && !grants.length ? "off" : paused ? "paused" : "on"
    const title = tm(`srvVault.indicator.title.${mode}`)
    const scopeRows = (scopes: readonly Scope[]): ExecutorMenuEntry[] =>
      scopes.map(scope => ({ label: executorStandingScopeShort(scope, tm), icon: SCOPE_ICONS[scope], ...(open ? { click: () => open("settings") } : {}) }))
    const entries: ExecutorMenuEntry[] = [{ type: "header", label: tm("srvVault.indicator.caption") }]
    if (mode === "asks") entries.push({ label: tm("srvVault.indicator.answer"), icon: "ask", ...(open ? { click: () => open("window") } : {}) })
    if (standing) {
      const label = standing.vaultPaused ? tm("srvVault.indicator.paused")
        : standing.deadlineAt === null ? tm("srvVault.indicator.always") : tm("srvVault.indicator.onFor", { left: minutesLeft(standing.deadlineAt - Date.now()) })
      entries.push({ label, icon: standing.vaultPaused ? "pause" : "shield", submenu: [{ type: "header", label: tm("srvVault.indicator.allowed") }, ...scopeRows(standing.scopes)] })
    }
    for (const g of perRun) {
      const label = g.state === "suspended" ? tm("srvVault.indicator.taskPaused") : tm("srvVault.indicator.taskFor", { left: minutesLeft(g.remainingMs) })
      entries.push({ label, icon: g.state === "suspended" ? "pause" : "shield", submenu: [{ type: "header", label: tm("srvVault.indicator.allowed") }, ...scopeRows(g.scopes), { type: "separator" }, { label: tm("srvVault.indicator.stopTask"), icon: "off", click: () => this.#actions.stop(g.grantId) }] })
    }
    if (standing || grants.length) entries.push({ type: "separator" })
    if (standing) {
      if ((standing.vaultPaused || standing.vaultBlocked) && this.#actions.resumeAfterVault) entries.push({ label: tm("srvVault.indicator.resumeAfterVault"), icon: "shield", click: () => this.#actions.resumeAfterVault?.() })
      else if (this.#actions.pauseForVault && standing.scopes.some(scope => scope === "terminal" || scope === "ui.app")) entries.push({ label: tm("srvVault.indicator.pauseForVault"), icon: "pause", click: () => this.#actions.pauseForVault?.() })
      // On its own only when something else would stay on: otherwise it is the same as switching everything off.
      if (this.#actions.stopStanding && perRun.length) entries.push({ label: tm("srvVault.indicator.stopStanding"), icon: "off", click: () => this.#actions.stopStanding?.() })
    }
    if (grants.length || standing) entries.push({ label: tm(perRun.length + (standing ? 1 : 0) > 1 ? "srvVault.indicator.stopAll" : "srvVault.indicator.stop"), icon: "off", click: () => { this.#actions.stop(); if (standing) this.#actions.stopStanding?.() } })
    if (open) entries.push({ type: "separator" }, { label: tm("srvVault.indicator.settings"), icon: "settings", click: () => open("settings") })
    // The click handlers close over grant ids, so those are part of what is shown.
    const shown = JSON.stringify([mode, entries, grants.map(g => g.grantId)])
    if (shown === this.#shown) return
    this.#shown = shown
    this.adapter.update(title, entries, mode)
  }
  dispose(): void { this.adapter.dispose() }
}

const TRAY_ICONS: Record<Exclude<ExecutorIndicatorMode, "off">, MenuIcon> = { on: "snake", paused: "snakePaused", asks: "snakeAsks" }

export async function createNativeExecutorIndicator(actions: ExecutorIndicatorActions): Promise<ExecutorIndicator> {
  const { app, Menu, nativeImage, Tray } = await import("electron")
  type Item = Electron.MenuItemConstructorOptions
  const images = new Map<MenuIcon, Electron.NativeImage>()
  const image = (name: MenuIcon): Electron.NativeImage => {
    const known = images.get(name)
    if (known) return known
    const made = nativeImage.createEmpty()
    MENU_ICONS[name].forEach((data, i) => made.addRepresentation({ scaleFactor: i + 1, dataURL: `data:image/png;base64,${data}` }))
    made.setTemplateImage(true)
    images.set(name, made)
    return made
  }
  const items = (entries: ExecutorMenuEntry[]): Item[] => entries.map(({ type, label, icon, click, submenu }) => ({
    ...(type ? { type } : {}), ...(label ? { label } : {}), ...(icon ? { icon: image(icon) } : {}), ...(click ? { click } : {}), ...(submenu ? { submenu: items(submenu) } : {}),
  }))
  let tray: Electron.Tray | null = null
  return new ExecutorIndicator({
    update(title, entries, mode) {
      // The Dock adds its own rows around these, so it gets the plain actions only.
      app.dock?.setMenu(Menu.buildFromTemplate(mode === "off" ? [] : entries.filter(entry => entry.click).map(({ label, click }) => ({ label, click }))))
      if (mode === "off") { tray?.destroy(); tray = null; return }
      const picture = image(TRAY_ICONS[mode])
      if (tray) tray.setImage(picture)
      else tray = new Tray(picture)
      tray.setToolTip(title)
      tray.setContextMenu(Menu.buildFromTemplate(items(entries)))
    },
    dispose() { tray?.destroy(); tray = null; app.dock?.setMenu(Menu.buildFromTemplate([])) },
  }, actions)
}
