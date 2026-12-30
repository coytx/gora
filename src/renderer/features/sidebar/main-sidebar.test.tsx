// @vitest-environment jsdom
import { Provider } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "../../components/ui/tooltip"
import { appStore } from "../../lib/jotai-store"
import { sidebarIconsAtom } from "../../lib/atoms"
import { dashboardSectionAtom, desktopViewAtom, mainSidebarFoldedAtom, rootViewAtom, selectedAgentChatIdAtom } from "../agents/atoms"
import { modulesConfigAtom } from "../modules/modules-state"
import type { ModulesConfig } from "../../../shared/modules"
import { chatSwitcherOpenAtom } from "../layout/sidebar-atoms"
import { globalSearchOpenAtom } from "../search/global-search-state"
import { settingsRouteAtom } from "../settings/settings-state"
import { projectQuickSettingsAtom } from "../work-projects/project-quick-settings-state"
import { MainSidebar, groupHeaders } from "./main-sidebar"
import type { SidebarModel } from "./sidebar-model"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("../../lib/i18n", () => ({ useT: () => (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key) }))
const { owner, openProjectPublish } = vi.hoisted(() => ({ owner: { is: true }, openProjectPublish: vi.fn() }))
vi.mock("../structure/design/build/use-owner", () => ({ useIsOwner: () => owner.is }))
vi.mock("../project-publish/publish-state", () => ({ openProjectPublish }))
vi.mock("./rail-brand", () => ({ RailBrand: () => null }))
vi.mock("../updates/update-indicator", () => ({ UpdateIndicator: () => null }))
const requestSettingsExit = vi.hoisted(() => vi.fn(() => true))
vi.mock("../settings/settings-editing", async (importOriginal) => ({ ...(await importOriginal<typeof import("../settings/settings-editing")>()), requestSettingsExit }))
const openChat = vi.fn()
const openProject = vi.fn()
const newChat = vi.fn()
const chatsOf = vi.fn((_id: string): { mainChatId: string | null; chats: { id: string; name: string | null; waiting: boolean }[] } => ({ mainChatId: null, chats: [] }))
const pinProject = vi.fn()
const renameProject = vi.fn(async () => {})
const archiveProject = vi.fn()
const restoreProject = vi.fn()
const openNewProjectDialog = vi.hoisted(() => vi.fn())
vi.mock("../../components/new-project-dialog", () => ({ openNewProjectDialog }))
const model: { current: SidebarModel } = { current: { projects: [], archivedProjects: [], openProjectId: null, chats: [], moreCount: 0 } }
vi.mock("./use-sidebar-projects", () => ({ useSidebarProjects: () => ({ ...model.current, openChat, openProject, newChat, chatsOf, pinProject, renameProject, archiveProject, restoreProject, order: { sort: "activity", ids: [] }, setSort: vi.fn(), reorder: vi.fn(), lockDialog: null }) }))

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
  appStore.set(rootViewAtom, "dashboard")
  appStore.set(desktopViewAtom, null)
  appStore.set(dashboardSectionAtom, "chat")
  appStore.set(modulesConfigAtom, null)
  appStore.set(mainSidebarFoldedAtom, false)
  appStore.set(sidebarIconsAtom, true)
  appStore.set(selectedAgentChatIdAtom, null)
  appStore.set(chatSwitcherOpenAtom, false)
  model.current = { projects: [], archivedProjects: [], openProjectId: null, chats: [], moreCount: 0 }
  requestSettingsExit.mockReset().mockReturnValue(true)
  openChat.mockReset()
  openProject.mockReset()
  newChat.mockReset()
  pinProject.mockReset()
  archiveProject.mockReset()
  restoreProject.mockReset()
  try { localStorage.clear() } catch { /* none */ }
  renameProject.mockReset().mockResolvedValue(undefined)
  appStore.set(projectQuickSettingsAtom, null)
  appStore.set(globalSearchOpenAtom, false)
  openNewProjectDialog.mockReset()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ""
})

const config = (patch: Partial<ModulesConfig>): ModulesConfig => ({ modules: {}, rail: null, revision: 1, updatedAt: 0, ...patch })
const mount = () => act(async () => root.render(<Provider store={appStore}><TooltipProvider><MainSidebar /></TooltipProvider></Provider>))
const sections = () => Array.from(host.querySelectorAll(".gora-sb-group")).map((group) => ({
  header: group.querySelector(".gora-sb-gh")?.textContent ?? null,
  rows: Array.from(group.querySelectorAll(".gora-sb-row")).map((button) => button.getAttribute("data-id")),
}))
const row = (id: string) => host.querySelector(`[data-id="${id}"]`) as HTMLButtonElement
const proj = (id: string, name: string, waiting: boolean, chatNames: string[] = [], pinned = false, isPrivate = false) => ({ id, name, project: { id, iconAssetId: null, iconPath: null, updatedAt: null }, waiting, working: false, chatNames, pinned, ...(isPrivate ? { private: true } : {}) })
const menuItems = () => Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
const menuItem = (label: string) => menuItems().find((item) => item.textContent === label)!
const rightClick = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })) })
const PROJECT_MENU = ["macDock.projects.menu.newChat", "shell.mainSidebar.pin", "shell.mainSidebar.projectSettings", "publish.entry.menu", "shell.mainSidebar.renameProject", "macDock.projects.menu.archive", "shell.mainSidebar.allSettings"]
const rowIds = () => Array.from(host.querySelectorAll(".gora-sb-row")).map((b) => b.getAttribute("data-id"))
const modeButton = (mode: string) => host.querySelector(`.gora-sb-mode [data-mode="${mode}"]`) as HTMLButtonElement
const miniButton = (mode: string) => host.querySelector(`.gora-sb-mini [data-mode="${mode}"]`) as HTMLButtonElement
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
})
const click = (el: Element) => act(async () => (el as HTMLElement).click())

describe("MainSidebar sections", () => {
  it("draws Gora's default groups under their plain names", async () => {
    await mount()
    expect(sections().slice(0, 3)).toEqual([
      { header: "shell.mainSidebar.groups.main", rows: ["chat", "agents", "today", "analytics"] },
      { header: "shell.mainSidebar.groups.personal", rows: ["people", "memory", "goals", "calendar"] },
      { header: "shell.mainSidebar.groups.work", rows: ["diary", "files", "studio", "boards", "finance"] },
    ])
  })

  it("follows the owner's order and groups, leaves out hidden sections and modules that are off", async () => {
    appStore.set(modulesConfigAtom, config({
      modules: { finance: "off" },
      rail: { groups: [["chat", "files"], ["calendar", "today", "people"], ["boards", "finance"]], hidden: ["people"] },
    }))
    await mount()
    // Sections the layout does not mention (Analytics, Memory, Growth, Spaces) join their default group.
    expect(sections().slice(0, 3).map((group) => group.rows)).toEqual([
      ["chat", "files", "agents", "analytics"],
      ["calendar", "today", "memory", "goals"],
      ["boards", "diary", "studio"],
    ])
  })

  it("names only the groups it can name; the others get a quiet spacer", async () => {
    appStore.set(modulesConfigAtom, config({ rail: { groups: [["chat", "files"], ["calendar", "today", "people"], ["boards", "finance"]], hidden: [] } }))
    await mount()
    // The last group is all «Работа» sections (Spaces joins it by default), so it keeps the name; the first has nothing above it
    expect(sections().slice(0, 3).map((group) => group.header)).toEqual([null, null, "shell.mainSidebar.groups.work"])
    expect(host.querySelectorAll(".gora-sb-gap")).toHaveLength(1)
  })

  it("opens a section when its row is clicked, and marks it", async () => {
    appStore.set(modulesConfigAtom, config({ modules: { people: "off" } }))
    await mount()
    expect(row("people")).toBeNull()
    await click(row("calendar"))
    expect(appStore.get(dashboardSectionAtom)).toBe("calendar")
    expect(row("calendar").getAttribute("aria-current")).toBe("page")
    expect(row("calendar").getAttribute("data-active-row")).toBe("true")
    expect(row("chat").getAttribute("aria-current")).toBeNull()
  })

  it("keeps the settings guard: a refused exit stays in Settings", async () => {
    appStore.set(desktopViewAtom, "settings")
    requestSettingsExit.mockReturnValue(false)
    await mount()
    expect(row("settings").getAttribute("aria-current")).toBe("page")
    await click(row("files"))
    expect(requestSettingsExit).toHaveBeenCalled()
    expect(appStore.get(desktopViewAtom)).toBe("settings")
    requestSettingsExit.mockReturnValue(true)
    await click(row("files"))
    expect(appStore.get(desktopViewAtom)).toBeNull()
    expect(appStore.get(dashboardSectionAtom)).toBe("files")
  })

  it("opens Settings from its quiet row at the bottom", async () => {
    await mount()
    const ids = Array.from(host.querySelectorAll(".gora-sb-row")).map((b) => b.getAttribute("data-id"))
    expect(ids[ids.length - 1]).toBe("settings")
    await click(row("settings"))
    expect(appStore.get(desktopViewAtom)).toBe("settings")
  })

  it("offers «Настроить панель…» on a right click", async () => {
    await mount()
    await act(async () => { host.querySelector("aside")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })) })
    expect(document.body.textContent).toContain("shell.dashboardRail.customize")
  })
})

describe("MainSidebar projects", () => {
  const waitingModel = (): SidebarModel => ({
    projects: [proj("p1", "Catalog", true, ["Цены оптом"]), proj("p2", "Contour", false, ["Тарифы"])],
    archivedProjects: [],
    openProjectId: "p1",
    chats: [
      { id: "c2", name: "Цены оптом", waiting: true },
      { id: "c3", name: "Форма заявки", waiting: false },
    ],
    moreCount: 3,
  })

  it("lists the projects with a dot for the one that waits, and the open project's chats under it", async () => {
    model.current = waitingModel()
    appStore.set(rootViewAtom, "workspace")
    appStore.set(selectedAgentChatIdAtom, "c2")
    await mount()
    expect(row("project:p1").getAttribute("aria-label")).toContain("shell.mainSidebar.waiting")
    expect(row("project:p1").querySelector(".gora-sb-dot:not(.gora-sb-dot-corner)")).not.toBeNull()
    expect(row("project:p2").querySelector(".gora-sb-dot")).toBeNull()
    const chats = Array.from(host.querySelectorAll(".gora-sb-sub .gora-sb-chat")).map((b) => b.textContent)
    // No row for the main chat and none for «Новый чат» (it is the «+» of the project's row): the other chats, «Ещё N»
    expect(chats).toEqual(["Цены оптом", "Форма заявки", 'shell.mainSidebar.moreChats:{"count":3}'])
    // Another chat is open: its thin row reads active, the project row does not
    expect(row("project:p1").getAttribute("aria-current")).toBeNull()
    expect(host.querySelector('[data-active-chat="true"]')?.textContent).toBe("Цены оптом")
    // A truncated name can be read in full
    expect(host.querySelector('[data-active-chat="true"] .gora-sb-chat-name')?.getAttribute("title")).toBe("Цены оптом")
    expect(row("project:p2").querySelector(".gora-sb-lb")?.getAttribute("title")).toBe("Contour")
  })

  it("reads the project row as active while its main chat is open, and clicking it from another chat opens the project again", async () => {
    model.current = waitingModel()
    appStore.set(rootViewAtom, "workspace")
    appStore.set(selectedAgentChatIdAtom, "p1-main")
    await mount()
    expect(row("project:p1").getAttribute("aria-current")).toBe("page")
    expect(host.querySelector('[data-active-chat="true"]')).toBeNull()
    await act(async () => appStore.set(selectedAgentChatIdAtom, "c3"))
    expect(row("project:p1").getAttribute("aria-current")).toBeNull()
    expect(host.querySelector('[data-active-chat="true"]')?.textContent).toBe("Форма заявки")
    await click(row("project:p1"))
    expect(openProject).toHaveBeenCalledWith("p1")
  })

  it("opens a project, a chat, and the chat switcher from «Ещё N»", async () => {
    model.current = waitingModel()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    await click(row("project:p2"))
    expect(openProject).toHaveBeenCalledWith("p2")
    // «+» at the end of a project's row starts a chat in that very project, open or not
    const plus = (id: string) => row(id).parentElement!.querySelector(".gora-sb-new")!
    await click(plus("project:p1"))
    expect(newChat).toHaveBeenLastCalledWith("p1")
    await click(plus("project:p2"))
    expect(newChat).toHaveBeenLastCalledWith("p2")
    expect(plus("project:p1").parentElement!.hasAttribute("data-open")).toBe(true)
    expect(plus("project:p2").parentElement!.hasAttribute("data-open")).toBe(false)
    await click(host.querySelectorAll(".gora-sb-sub .gora-sb-chat")[0]!)
    expect(openChat).toHaveBeenCalledWith("c2")
    await click(host.querySelector(".gora-sb-more")!)
    expect(appStore.get(chatSwitcherOpenAtom)).toBe(true)
  })

  it("«Все проекты» opens the workspace root with no chat selected", async () => {
    appStore.set(rootViewAtom, "workspace")
    appStore.set(selectedAgentChatIdAtom, "c1")
    await mount()
    await click(row("projects"))
    expect(appStore.get(rootViewAtom)).toBe("workspace")
    expect(appStore.get(selectedAgentChatIdAtom)).toBeNull()
    expect(row("projects").getAttribute("aria-current")).toBe("page")
  })
})

describe("MainSidebar search", () => {
  it("opens the global search from the button at the logo row, without changing the mode, also in Settings", async () => {
    await mount()
    const button = host.querySelector(".gora-sb-search") as HTMLButtonElement
    expect(button.getAttribute("aria-label")).toBe("shell.globalSearch.label")
    await click(button)
    expect(appStore.get(globalSearchOpenAtom)).toBe(true)
    expect(appStore.get(rootViewAtom)).toBe("dashboard")
    await act(async () => { appStore.set(globalSearchOpenAtom, false); appStore.set(desktopViewAtom, "settings") })
    requestSettingsExit.mockReturnValue(false)
    await click(button)
    // Opening it leaves nothing; the guard asks when a result moves out of Settings
    expect(appStore.get(globalSearchOpenAtom)).toBe(true)
    expect(appStore.get(desktopViewAtom)).toBe("settings")
  })

  it("takes the search button out of the tab order while folded", async () => {
    appStore.set(mainSidebarFoldedAtom, true)
    await mount()
    expect((host.querySelector(".gora-sb-search") as HTMLButtonElement).tabIndex).toBe(-1)
  })
})

describe("MainSidebar Space / Code", () => {
  const codeModel = () => ({ projects: [proj("p1", "Catalog", true, ["Цены оптом"]), proj("p2", "Contour", false, ["Тарифы"]), proj("p3", "Helpdesk", false)], archivedProjects: [], openProjectId: null, chats: [], moreCount: 0 }) as SidebarModel
  const pressed = () => ["space", "code"].filter((m) => modeButton(m).getAttribute("aria-pressed") === "true")

  it("derives the mode from the root view: the dashboard is Space, the workspace is Code", async () => {
    model.current = codeModel()
    await mount()
    expect(pressed()).toEqual(["space"])
    await act(async () => appStore.set(rootViewAtom, "workspace"))
    expect(pressed()).toEqual(["code"])
    expect(miniButton("code").getAttribute("aria-pressed")).toBe("true")
    expect(modeButton("space").textContent).toBe("shell.mainSidebar.modeSpace")
    expect(modeButton("code").textContent).toBe("shell.mainSidebar.modeCode")
  })

  it("stacks the name over the switch, in a column beside the logo, and keeps the switch text-only", async () => {
    await mount()
    const box = host.querySelector(".gora-sb-top .gora-sb-brandbox")!
    expect(Array.from(box.children).map((el) => el.className)).toEqual(["gora-sb-brand", "gora-sb-mode"])
    expect(box.querySelector(".gora-sb-mode svg")).toBeNull()
  })

  it("Space without projects: the sections, then the board and settings at the bottom, no project rows and no «Все проекты»", async () => {
    await mount()
    expect(sections().length).toBeGreaterThanOrEqual(3)
    expect(row("projects")).toBeNull()
    expect(row("new-project")).toBeNull()
    expect(host.querySelector("input[data-sidebar-search]")).toBeNull()
    expect(host.textContent).not.toContain("shell.mainSidebar.projects")
    expect(rowIds().slice(-2)).toEqual(["board", "settings"])
  })

  it("Code: the search with «+» beside it, the header, the projects, then the bottom group: «Все проекты», the board, settings", async () => {
    model.current = codeModel()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    // The field is narrower with the button beside it: a short placeholder, the full name for screen readers
    expect(host.querySelector("input[data-sidebar-search]")?.getAttribute("placeholder")).toBe("shell.mainSidebar.searchShort")
    expect(host.querySelector("input[data-sidebar-search]")?.getAttribute("aria-label")).toBe("shell.mainSidebar.search")
    expect(host.querySelector(".gora-sb-scroll .gora-sb-gh")?.textContent).toBe("shell.mainSidebar.projects")
    expect(rowIds()).toEqual(["project:p1", "project:p2", "project:p3", "projects", "automations", "board", "settings"])
    expect(row("chat")).toBeNull()
    // Only the project rows scroll; «Все проекты» and the board sit with the settings in the bottom group, nothing is left between
    expect(Array.from(host.querySelectorAll(".gora-sb-scroll .gora-sb-row")).map((b) => b.getAttribute("data-id"))).toEqual(["project:p1", "project:p2", "project:p3"])
    expect(Array.from(host.querySelectorAll(".gora-sb-end .gora-sb-endrows .gora-sb-row")).map((b) => b.getAttribute("data-id"))).toEqual(["projects", "automations", "board", "settings"])
    expect(host.querySelector(".gora-sb-tail")).toBeNull()
    expect(Array.from(host.querySelector(".gora-sb-body")!.children).map((el) => el.className)).toEqual(["gora-sb-scroll"])
  })

  it("Code: the pinned projects stand first in the one «Проекты» list, each with a small pin, no group of their own", async () => {
    model.current = { projects: [proj("p3", "Helpdesk", false, [], true), proj("p1", "Catalog", true), proj("p2", "Contour", false)], archivedProjects: [], openProjectId: null, chats: [], moreCount: 0 }
    appStore.set(rootViewAtom, "workspace")
    await mount()
    expect(sections()).toEqual([{ header: "shell.mainSidebar.projects", rows: ["project:p3", "project:p1", "project:p2"] }])
    expect(host.textContent).not.toContain("shell.mainSidebar.pinned")
    expect(row("project:p3").querySelector(".gora-sb-pin")).not.toBeNull()
    expect(row("project:p1").querySelector(".gora-sb-pin")).toBeNull()
    expect(row("project:p3").getAttribute("aria-label")).toContain("shell.mainSidebar.pinnedMark")
    // The search filters the one list
    await type(host.querySelector("input[data-sidebar-search]") as HTMLInputElement, "cat")
    expect(sections()).toEqual([{ header: "shell.mainSidebar.projects", rows: ["project:p1"] }])
  })

  it("a right click on a project row offers pin, the quick settings, rename and all settings, and not the panel's own menu", async () => {
    model.current = codeModel()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    await rightClick(row("project:p2"))
    expect(menuItems().map((item) => item.textContent)).toEqual(PROJECT_MENU)
    expect(document.body.textContent).not.toContain("shell.dashboardRail.customize")
    await click(menuItem("shell.mainSidebar.pin"))
    expect(pinProject).toHaveBeenCalledWith("p2", true)
  })

  it("a pinned project offers «Открепить»", async () => {
    model.current = { projects: [proj("p1", "Catalog", false, [], true)], archivedProjects: [], openProjectId: null, chats: [], moreCount: 0 }
    appStore.set(rootViewAtom, "workspace")
    await mount()
    await rightClick(row("project:p1"))
    expect(menuItems()[1]!.textContent).toBe("shell.mainSidebar.unpin")
    await click(menuItems()[1]!)
    expect(pinProject).toHaveBeenCalledWith("p1", false)
  })

  it("the «…» button of a row opens the same menu; «Настройки проекта» opens the quick panel for that project", async () => {
    model.current = codeModel()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    const more = row("project:p1").parentElement!.querySelector(".gora-sb-pmenu") as HTMLButtonElement
    expect(row("project:p1").parentElement!.className).toBe("gora-sb-prow")
    expect(more.getAttribute("aria-label")).toBe('macDock.projects.projectActions:{"name":"Catalog"}')
    expect(host.querySelectorAll(".gora-sb-pmenu")).toHaveLength(3)
    await act(async () => { more.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })) })
    expect(menuItems().map((item) => item.textContent)).toEqual(PROJECT_MENU)
    // Opening the menu does not open the project
    expect(openProject).not.toHaveBeenCalled()
    await click(menuItem("shell.mainSidebar.projectSettings"))
    expect(appStore.get(projectQuickSettingsAtom)).toBe("p1")
  })

  it("«Публикация на GitHub» opens the publish window for that project; a member has no such entry", async () => {
    model.current = codeModel()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    await rightClick(row("project:p3"))
    await click(menuItem("publish.entry.menu"))
    expect(openProjectPublish).toHaveBeenCalledWith("p3")
    expect(openProject).not.toHaveBeenCalled()
    owner.is = false
    try {
      await mount()
      await rightClick(row("project:p3"))
      expect(menuItem("publish.entry.menu")).toBeUndefined()
      expect(menuItem("shell.mainSidebar.projectSettings")).toBeTruthy()
    } finally { owner.is = true }
  })

  it("«Открыть все настройки» opens that project's page in Settings", async () => {
    model.current = codeModel()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    await rightClick(row("project:p3"))
    await click(menuItem("shell.mainSidebar.allSettings"))
    expect(appStore.get(desktopViewAtom)).toBe("settings")
    expect(appStore.get(settingsRouteAtom)).toMatchObject({ group: "tools", section: "projects", projectId: "p3" })
  })

  it("«Переименовать» opens the rename dialog with the project's name and saves the new one", async () => {
    model.current = codeModel()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    await rightClick(row("project:p2"))
    await click(menuItem("shell.mainSidebar.renameProject"))
    const input = Array.from(document.body.querySelectorAll<HTMLInputElement>("input")).find((el) => el.value === "Contour")!
    expect(input).toBeTruthy()
    await type(input, "Contour 2")
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    expect(renameProject).toHaveBeenCalledWith("p2", "Contour 2")
  })

  it("filters the projects by name or by a chat name, and says when nothing matches", async () => {
    model.current = codeModel()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    const input = host.querySelector("input[data-sidebar-search]") as HTMLInputElement
    await type(input, "cat")
    expect(rowIds().filter((id) => id!.startsWith("project:"))).toEqual(["project:p1"])
    await type(input, "тариф")
    expect(rowIds().filter((id) => id!.startsWith("project:"))).toEqual(["project:p2"])
    await type(input, "ничего")
    expect(rowIds().filter((id) => id!.startsWith("project:"))).toEqual([])
    expect(host.textContent).toContain("shell.mainSidebar.noMatches")
    expect(rowIds()).toEqual(["projects", "automations", "board", "settings"])
  })

  it("«Новый проект» is a «+» button beside the projects search, named by its label and a tooltip, and opens the new-project dialog", async () => {
    appStore.set(rootViewAtom, "workspace")
    await mount()
    const add = host.querySelector(".gora-sb-find .gora-sb-add") as HTMLButtonElement
    // One row: the field, then the button; the old row in the list is gone
    expect(Array.from(host.querySelector(".gora-sb-find")!.children).map((el) => el.className)).toEqual(["gora-sb-field", "gora-sb-add"])
    expect(add).toBe(row("new-project"))
    expect(add.classList.contains("gora-sb-row")).toBe(false)
    expect(add.getAttribute("aria-label")).toBe("shell.mainSidebar.newProject")
    expect(add.querySelector("svg")).not.toBeNull()
    expect(add.textContent).toBe("")
    await act(async () => add.focus())
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain("shell.mainSidebar.newProject")
    await click(add)
    expect(openNewProjectDialog).toHaveBeenCalledTimes(1)
  })

  it("«Новый проект» keeps the settings guard", async () => {
    appStore.set(rootViewAtom, "workspace")
    appStore.set(desktopViewAtom, "settings")
    requestSettingsExit.mockReturnValue(false)
    await mount()
    await click(row("new-project"))
    expect(openNewProjectDialog).not.toHaveBeenCalled()
  })

  it("the switch moves between the root views, and Space returns to the last section", async () => {
    appStore.set(dashboardSectionAtom, "calendar")
    await mount()
    await click(modeButton("code"))
    expect(appStore.get(rootViewAtom)).toBe("workspace")
    expect(row("project:p1")).toBeNull()
    expect(row("projects")).not.toBeNull()
    await click(modeButton("space"))
    expect(appStore.get(rootViewAtom)).toBe("dashboard")
    expect(appStore.get(dashboardSectionAtom)).toBe("calendar")
    expect(row("calendar").getAttribute("aria-current")).toBe("page")
  })

  it("Code resumes the open chat: the selection is left as it was, and no chat means the projects page", async () => {
    appStore.set(selectedAgentChatIdAtom, "c1")
    await mount()
    await click(modeButton("code"))
    expect(appStore.get(selectedAgentChatIdAtom)).toBe("c1")
    expect(row("projects").getAttribute("aria-current")).toBeNull()
    await click(modeButton("space"))
    appStore.set(selectedAgentChatIdAtom, null)
    await click(modeButton("code"))
    expect(appStore.get(selectedAgentChatIdAtom)).toBeNull()
    expect(row("projects").getAttribute("aria-current")).toBe("page")
  })

  it("picking a section switches to Space, opening a project or chat switches to Code", async () => {
    model.current = codeModel()
    openProject.mockImplementation(() => appStore.set(rootViewAtom, "workspace"))
    await mount()
    await click(row("files"))
    expect(pressed()).toEqual(["space"])
    await click(modeButton("code"))
    expect(pressed()).toEqual(["code"])
    await click(row("project:p2"))
    expect(openProject).toHaveBeenCalledWith("p2")
    await click(row("board"))
    expect(appStore.get(desktopViewAtom)).toBe("board")
    expect(pressed()).toEqual(["code"])
  })

  it("Settings keep the mode that was showing, and every move out of them asks first", async () => {
    appStore.set(rootViewAtom, "workspace")
    appStore.set(desktopViewAtom, "settings")
    await mount()
    expect(pressed()).toEqual(["code"])
    expect(row("settings").getAttribute("aria-current")).toBe("page")
    requestSettingsExit.mockReturnValue(false)
    await click(modeButton("space"))
    expect(appStore.get(desktopViewAtom)).toBe("settings")
    expect(appStore.get(rootViewAtom)).toBe("workspace")
    requestSettingsExit.mockReturnValue(true)
    await click(modeButton("space"))
    expect(appStore.get(desktopViewAtom)).toBeNull()
    expect(appStore.get(rootViewAtom)).toBe("dashboard")
  })

  it("«Автоматизации» in both modes opens the automations, reads active, and keeps the mode", async () => {
    appStore.set(dashboardSectionAtom, "files")
    await mount()
    expect(row("automations").textContent).toContain("automations.nav")
    // Above the board, in Space and in Code
    expect(rowIds().slice(-3)).toEqual(["automations", "board", "settings"])
    await click(row("automations"))
    expect(appStore.get(desktopViewAtom)).toBe("automations")
    expect(row("automations").getAttribute("aria-current")).toBe("page")
    expect(row("files").getAttribute("aria-current")).toBeNull()
    expect(pressed()).toEqual(["space"])
    await click(modeButton("code"))
    expect(appStore.get(desktopViewAtom)).toBeNull()
    await click(row("automations"))
    expect(pressed()).toEqual(["code"])
    expect(rowIds().slice(-4)).toEqual(["projects", "automations", "board", "settings"])
    expect(row("automations").getAttribute("aria-current")).toBe("page")
    expect(row("projects").getAttribute("aria-current")).toBeNull()
  })

  it("«Доска задач» in both modes opens the board, reads active, and keeps the mode and the last places", async () => {
    appStore.set(dashboardSectionAtom, "files")
    await mount()
    expect(row("board").textContent).toContain("shell.mainSidebar.board")
    await click(row("board"))
    expect(appStore.get(desktopViewAtom)).toBe("board")
    expect(row("board").getAttribute("aria-current")).toBe("page")
    expect(row("files").getAttribute("aria-current")).toBeNull()
    expect(pressed()).toEqual(["space"])
    expect(appStore.get(dashboardSectionAtom)).toBe("files")
    // From the board, the section row and the mode switch both leave it
    await click(row("files"))
    expect(appStore.get(desktopViewAtom)).toBeNull()
    await click(modeButton("code"))
    await click(row("board"))
    expect(pressed()).toEqual(["code"])
    expect(row("board").getAttribute("aria-current")).toBe("page")
    expect(row("projects").getAttribute("aria-current")).toBeNull()
    await click(modeButton("code"))
    expect(appStore.get(desktopViewAtom)).toBeNull()
    expect(row("board").getAttribute("aria-current")).toBeNull()
  })

  it("the board row shows whether or not the beta kanban switch is on", async () => {
    await mount()
    expect(row("board")).not.toBeNull()
  })

  it("folded, the text switch and the search leave the tab order, the mini icon switch takes over, with tooltips", async () => {
    model.current = codeModel()
    appStore.set(rootViewAtom, "workspace")
    appStore.set(mainSidebarFoldedAtom, true)
    await mount()
    expect(modeButton("code").tabIndex).toBe(-1)
    expect((host.querySelector("input[data-sidebar-search]") as HTMLInputElement).tabIndex).toBe(-1)
    expect(miniButton("code").tabIndex).toBe(0)
    expect(miniButton("code").getAttribute("aria-pressed")).toBe("true")
    expect(host.querySelector(".gora-sb-fold")?.getAttribute("tabindex")).toBe("-1")
    await act(async () => miniButton("space").focus())
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain("shell.mainSidebar.modeSpace")
    // The project glyph rows and the bottom rows are there, each with its tooltip on focus
    expect(row("project:p1").querySelector(".gora-sb-dot-corner")).not.toBeNull()
    await act(async () => row("new-project").focus())
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain("shell.mainSidebar.newProject")
    await click(miniButton("space"))
    expect(appStore.get(rootViewAtom)).toBe("dashboard")
  })

  it("expanded, the mini switch is out of the tab order", async () => {
    await mount()
    expect(miniButton("space").tabIndex).toBe(-1)
    expect(modeButton("space").tabIndex).toBe(0)
  })

  it("text-only rows in both modes when the menu icons are off", async () => {
    model.current = codeModel()
    appStore.set(sidebarIconsAtom, false)
    await mount()
    expect(host.querySelector("aside")!.style.getPropertyValue("--icons")).toBe("0")
    await click(modeButton("code"))
    expect(host.querySelector("aside")!.style.getPropertyValue("--icons")).toBe("0")
  })
})

describe("MainSidebar project archive", () => {
  const withArchive = (): SidebarModel => ({ projects: [proj("p1", "Catalog", false), proj("p2", "Secret", false, [], false, true)], archivedProjects: [proj("a1", "Old", false), proj("a2", "Older", false)], openProjectId: null, chats: [], moreCount: 0 })

  it("offers «В архив» after rename for a normal project, and not for a private one", async () => {
    model.current = withArchive()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    await rightClick(row("project:p1"))
    expect(menuItems().map((item) => item.textContent)).toEqual(PROJECT_MENU)
    await click(menuItem("macDock.projects.menu.archive"))
    expect(archiveProject).toHaveBeenCalledWith("p1")
    await rightClick(row("project:p2"))
    expect(menuItems().map((item) => item.textContent)).toEqual(PROJECT_MENU.filter((label) => label !== "macDock.projects.menu.archive"))
  })

  it("archiving the open project moves the sidebar to «Все проекты»", async () => {
    model.current = { ...withArchive(), openProjectId: "p1" }
    appStore.set(rootViewAtom, "workspace")
    appStore.set(selectedAgentChatIdAtom, "c1")
    await mount()
    await rightClick(row("project:p1"))
    await click(menuItem("macDock.projects.menu.archive"))
    expect(archiveProject).toHaveBeenCalledWith("p1")
    expect(appStore.get(selectedAgentChatIdAtom)).toBeNull()
    expect(appStore.get(rootViewAtom)).toBe("workspace")
  })

  it("keeps the selection when another project is archived", async () => {
    model.current = { ...withArchive(), projects: [proj("p1", "Catalog", false), proj("p3", "Other", false)], openProjectId: "p1" }
    appStore.set(rootViewAtom, "workspace")
    appStore.set(selectedAgentChatIdAtom, "c1")
    await mount()
    await rightClick(row("project:p3"))
    await click(menuItem("macDock.projects.menu.archive"))
    expect(archiveProject).toHaveBeenCalledWith("p3")
    expect(appStore.get(selectedAgentChatIdAtom)).toBe("c1")
  })

  it("draws a quiet «Архив» row with the count at the end of the projects, closed until opened, and remembers it", async () => {
    model.current = withArchive()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    const archive = row("archive")
    expect(archive.getAttribute("aria-expanded")).toBe("false")
    expect(archive.querySelector(".gora-sb-count")?.textContent).toBe("2")
    expect(row("project:a1")).toBeNull()
    const last = Array.from(host.querySelectorAll('[data-group="projects"] .gora-sb-row')).pop()
    expect(last).toBe(archive)
    await click(archive)
    expect(row("archive").getAttribute("aria-expanded")).toBe("true")
    expect(row("project:a1")).not.toBeNull()
    expect(row("project:a1").className).toContain("gora-sb-archived")
    // a new mount reads the remembered state
    act(() => root.unmount())
    root = createRoot(host)
    await mount()
    expect(row("project:a2")).not.toBeNull()
  })

  it("announces the count, and a click while searching does not change the remembered state", async () => {
    model.current = withArchive()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    expect(row("archive").getAttribute("aria-label")).toBe("shell.mainSidebar.archive, 2")
    const input = host.querySelector("input[data-sidebar-search]") as HTMLInputElement
    await type(input, "Old")
    expect(row("archive").getAttribute("aria-expanded")).toBe("true")
    await click(row("archive"))
    await click(row("archive"))
    await click(row("archive"))
    await type(input, "")
    expect(row("archive").getAttribute("aria-expanded")).toBe("false")
  })

  it("opens an archived project and restores it from its menu, which has no pin", async () => {
    model.current = withArchive()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    await click(row("archive"))
    await click(row("project:a1"))
    expect(openProject).toHaveBeenCalledWith("a1")
    await rightClick(row("project:a1"))
    expect(menuItems().map((item) => item.textContent)).toEqual(["macDock.projects.menu.restore", "shell.mainSidebar.projectSettings", "shell.mainSidebar.renameProject", "shell.mainSidebar.allSettings"])
    await click(menuItem("macDock.projects.menu.restore"))
    expect(restoreProject).toHaveBeenCalledWith("a1")
  })

  it("is not shown when nothing is archived", async () => {
    model.current = codeModelEmptyArchive()
    appStore.set(rootViewAtom, "workspace")
    await mount()
    expect(row("archive")).toBeNull()
  })
})
const codeModelEmptyArchive = (): SidebarModel => ({ projects: [proj("p1", "Catalog", false)], archivedProjects: [], openProjectId: null, chats: [], moreCount: 0 })

describe("MainSidebar fold and icons", () => {
  it("folds to icons only: a toggle, a corner dot and the name as a tooltip on focus", async () => {
    model.current = { projects: [proj("p1", "Catalog", true)], archivedProjects: [], openProjectId: null, chats: [], moreCount: 0 }
    appStore.set(rootViewAtom, "workspace")
    appStore.set(mainSidebarFoldedAtom, true)
    await mount()
    const aside = host.querySelector("aside")!
    expect(aside.hasAttribute("data-folded")).toBe(true)
    expect(aside.style.width).toBe("72px")
    expect(host.querySelector(".gora-sb-fold")?.getAttribute("aria-expanded")).toBe("false")
    expect(row("project:p1").querySelector(".gora-sb-dot-corner")).not.toBeNull()
    await act(async () => row("projects").focus())
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain("shell.mainSidebar.allProjects")
  })

  describe("a project's chats beside its icon", () => {
    const card = () => document.body.querySelector<HTMLElement>(".gora-rail-chats")
    const pointer = (el: Element, type: string, pointerType = "mouse") => act(async () => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, "pointerType", { value: pointerType })
      el.dispatchEvent(event)
    })
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    const folded = async () => {
      model.current = { projects: [proj("p1", "Catalog", false), proj("p2", "Contour", false)], archivedProjects: [], openProjectId: "p1", chats: [], moreCount: 0 }
      chatsOf.mockImplementation((id) => ({ mainChatId: `${id}-main`, chats: id === "p1" ? [{ id: "c2", name: "Цены оптом", waiting: true }, { id: "c3", name: null, waiting: false }] : [] }))
      appStore.set(rootViewAtom, "workspace")
      appStore.set(mainSidebarFoldedAtom, true)
      appStore.set(selectedAgentChatIdAtom, "c2")
      await mount()
    }
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it("the pointer on the icon opens the card, leaving closes it, and it takes no focus", async () => {
      await folded()
      // One of its chats is open: on the rail the icon stands for it
      expect(row("project:p1").getAttribute("aria-current")).toBe("page")
      const icon = row("project:p1").parentElement!
      await pointer(icon, "pointerover")
      expect(card()).toBeNull()
      await wait(160)
      expect(Array.from(card()!.querySelectorAll(".gora-rail-item")).map((item) => item.textContent)).toEqual(["Catalog", "Цены оптом", "shell.subChats.untitled"])
      expect(card()!.querySelector("[aria-current]")?.textContent).toBe("Цены оптом")
      expect(card()!.contains(document.activeElement)).toBe(false)
      await pointer(icon, "pointerout")
      await wait(400)
      expect(card()).toBeNull()
    })

    it("opens a chat, the main chat and a new chat of that project", async () => {
      await folded()
      const open = async (id: string) => { await pointer(row(id).parentElement!, "pointerover"); await wait(160) }
      await open("project:p1")
      await click(card()!.querySelectorAll(".gora-rail-item")[2]!)
      expect(openChat).toHaveBeenCalledWith("c3")
      expect(card()).toBeNull()
      await pointer(row("project:p1").parentElement!, "pointerout")
      await open("project:p2")
      await click(card()!.querySelector(".gora-rail-new")!)
      expect(newChat).toHaveBeenCalledWith("p2")
      await pointer(row("project:p2").parentElement!, "pointerout")
      await open("project:p2")
      await click(card()!.querySelector(".gora-rail-name")!)
      expect(openProject).toHaveBeenCalledWith("p2")
    })

    it("a finger: the first tap opens the project, a tap on the open one shows its chats", async () => {
      await folded()
      const tap = async (id: string) => { await pointer(row(id), "pointerdown", "touch"); await click(row(id)) }
      await tap("project:p2")
      expect(openProject).toHaveBeenCalledWith("p2")
      expect(card()).toBeNull()
      openProject.mockReset()
      await tap("project:p1")
      expect(openProject).not.toHaveBeenCalled()
      expect(card()).not.toBeNull()
    })

    it("→ on the icon opens the card with the focus in it", async () => {
      await folded()
      await act(async () => { row("project:p1").focus(); row("project:p1").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })) })
      await wait(20)
      expect(card()!.contains(document.activeElement)).toBe(true)
    })
  })

  it("remembers the fold: the toggle flips the stored state", async () => {
    await mount()
    expect(host.querySelector("aside")!.style.width).toBe("208px")
    await click(host.querySelector(".gora-sb-fold")!)
    expect(appStore.get(mainSidebarFoldedAtom)).toBe(true)
    expect(host.querySelector("aside")!.hasAttribute("data-folded")).toBe(true)
  })

  it("«Иконки в меню» turns the icons before the labels on and off", async () => {
    await mount()
    expect(host.querySelector("aside")!.style.getPropertyValue("--icons")).toBe("1")
    await act(async () => appStore.set(sidebarIconsAtom, false))
    expect(host.querySelector("aside")!.style.getPropertyValue("--icons")).toBe("0")
  })
})

describe("groupHeaders", () => {
  it("names a group once, and only when all its sections come from one default group", () => {
    expect(groupHeaders([["chat", "today"], ["analytics"], ["people"], ["diary", "files"]])).toEqual([
      "shell.mainSidebar.groups.main", null, "shell.mainSidebar.groups.personal", "shell.mainSidebar.groups.work",
    ])
    expect(groupHeaders([["chat", "files"]])).toEqual([null])
  })
})

describe("main sidebar styles", () => {
  it("the project list has top padding and nothing pulls the first group label under the search row", async () => {
    const { readFileSync } = await import("node:fs")
    const css = readFileSync(`${__dirname}/main-sidebar.css`, "utf8")
    const rule = (sel: string) => css.split("\n").find((l) => l.startsWith(`${sel} {`)) ?? ""
    expect(rule(".gora-sb-scroll")).toMatch(/padding-top: [1-9]\d*px/)
    expect(css).not.toMatch(/\.gora-sb-(scroll|group|gh)[^{]*\{[^}]*margin(-top)?:[^;}]*-\d/)
    expect(rule(".gora-sb-gh")).toMatch(/line-height: 18px/)
  })

  it("the sidebar clips its overflow instead of hiding it: focus or scrollIntoView on the folded rail must not scroll its content out of view (tablet rail went blank)", async () => {
    const { readFileSync } = await import("node:fs")
    const css = readFileSync(`${__dirname}/main-sidebar.css`, "utf8")
    const rule = css.split("\n").find((l) => l.startsWith(".gora-main-sidebar {")) ?? ""
    expect(rule).toMatch(/overflow: clip/)
    expect(rule).not.toMatch(/overflow: hidden/)
  })
})
