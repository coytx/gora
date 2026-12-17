import { appStore } from "../../lib/jotai-store"
import type { SettingsRoute } from "../settings/settings-model"

/**
 * Where a click on a status bar item leads. The targets are loaded on first
 * use, so the bar itself stays free of the settings, board and dock modules.
 */
function openSettings(route: SettingsRoute): void {
  void import("../settings/settings-state").then(({ openSettingsRouteAtom }) => appStore.set(openSettingsRouteAtom, route))
}

/** Settings → Сервер → Подключение. */
export const openConnectionSettings = (): void => openSettings({ group: "server", section: "connection", anchor: "connection" })
/** Settings → Сервер → Серверы. */
export const openServersSettings = (): void => openSettings({ group: "server", section: "connection", anchor: "servers" })
/** Settings → Расширения → Плагины (the MCP servers are part of that page). */
export const openMcpSettings = (): void => openSettings({ group: "tools", section: "extensions", anchor: "mcp" })

/** Settings → Сервер → Прокси / VDS. */
export const openProxySettings = (): void => openSettings({ group: "server", section: "proxy" })

/** Settings → ИИ → Локальные модели. */
export const openLocalModelsSettings = (): void => openSettings({ group: "ai", section: "local-models" })

/** Settings → ИИ → Эмулятор телефона (the Phone panel and the agents point here when the emulator is not installed). */
export const openPhoneEmulatorSettings = (): void => openSettings({ group: "ai", section: "phone-emulator" })
/** The iPhone part of that page: Xcode, the iOS runtime, a simulator, idb and Accessibility, all installed from there. */
export const openIphoneSettings = (): void => openSettings({ group: "ai", section: "phone-emulator", anchor: "iphone" })

/** Settings → ИИ → Доступ ИИ к Mac. */
export const openMacAccessSettings = (): void => openSettings({ group: "ai", section: "mac" })

/** A chat by its id: the board gives way and the dock gives the row back to the chat. */
export function openChat(chatId: string): void {
  void Promise.all([import("../agents/atoms"), import("../dock/dock-atoms")]).then(([{ desktopViewAtom, selectedAgentChatIdAtom }, { dockDispatchAtom }]) => {
    appStore.set(desktopViewAtom, null)
    appStore.set(dockDispatchAtom, { type: "maximize", dock: null })
    appStore.set(selectedAgentChatIdAtom, chatId)
  })
}

/** The task board. */
export function openTaskBoard(): void {
  void import("../agents/atoms").then(({ desktopViewAtom }) => appStore.set(desktopViewAtom, "board"))
}

/** The terminal tab of the open project's dock (the workspace is shown first). */
export function openTerminals(): void {
  void Promise.all([import("../agents/atoms"), import("../dock/dock-atoms")]).then(([{ desktopViewAtom, rootViewAtom }, { dockDispatchAtom }]) => {
    appStore.set(desktopViewAtom, null)
    appStore.set(rootViewAtom, "workspace")
    appStore.set(dockDispatchAtom, { type: "open", tab: "terminal" })
  })
}
