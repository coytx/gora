// @vitest-environment jsdom
import { Provider } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "../../components/ui/tooltip"
import { appStore } from "../../lib/jotai-store"
import { dashboardSectionAtom, desktopViewAtom, mainSidebarFoldedAtom, rootViewAtom, selectedAgentChatIdAtom } from "../agents/atoms"
import { modulesConfigAtom } from "../modules/modules-state"
import { MainSidebar } from "./main-sidebar"
import type { SidebarModel } from "./sidebar-model"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const iconRenders = vi.hoisted(() => ({ byProject: {} as Record<string, number> }))
vi.mock("../../lib/i18n", () => {
  const t = (key: string) => key
  return { useT: () => t }
})
vi.mock("../../components/ui/project-icon", () => ({
  ProjectIcon: ({ project }: { project: { id: string } }) => { iconRenders.byProject[project.id] = (iconRenders.byProject[project.id] ?? 0) + 1; return null },
}))
vi.mock("./rail-brand", () => ({ RailBrand: () => null }))
vi.mock("../updates/update-indicator", () => ({ UpdateIndicator: () => null }))
vi.mock("../project-publish/publish-state", () => ({ openProjectPublish: vi.fn() }))
vi.mock("../structure/design/build/use-owner", () => ({ useIsOwner: () => true }))
vi.mock("../../components/new-project-dialog", () => ({ openNewProjectDialog: vi.fn() }))
const model: { current: SidebarModel } = { current: { projects: [], archivedProjects: [], openProjectId: null, chats: [], moreCount: 0 } }
const openChat = vi.fn()
vi.mock("./use-sidebar-projects", () => ({
  // a fresh row object per call, like buildSidebarModel after a chat switch
  useSidebarProjects: () => ({ ...model.current, projects: model.current.projects.map((p) => ({ ...p, project: { ...p.project } })), openChat, openProject: vi.fn(), newChat: vi.fn(), pinProject: vi.fn(), renameProject: vi.fn(async () => {}), archiveProject: vi.fn(), restoreProject: vi.fn(), order: { sort: "activity", ids: [] }, setSort: vi.fn(), reorder: vi.fn(), lockDialog: null }),
}))

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
  iconRenders.byProject = {}
  appStore.set(rootViewAtom, "workspace")
  appStore.set(desktopViewAtom, null)
  appStore.set(dashboardSectionAtom, "chat")
  appStore.set(modulesConfigAtom, null)
  appStore.set(mainSidebarFoldedAtom, false)
  appStore.set(selectedAgentChatIdAtom, null)
  try { localStorage.clear() } catch { /* none */ }
})
afterEach(async () => { await act(async () => root.unmount()); host.remove() })

const proj = (id: string) => ({ id, name: id, project: { id, iconAssetId: null, iconPath: null, updatedAt: null }, waiting: false, working: false, chatNames: [], pinned: false })

describe("MainSidebar project rows", () => {
  it("a chat switch re-renders only the open project's row, not the other projects", async () => {
    model.current = {
      projects: [proj("p1"), proj("p2"), proj("p3")], archivedProjects: [], openProjectId: "p1", moreCount: 0,
      chats: [{ id: "c1", name: "One", waiting: false }, { id: "c2", name: "Two", waiting: false }],
    } as SidebarModel
    appStore.set(selectedAgentChatIdAtom, "c1")
    appStore.set(rootViewAtom, "workspace")
    await act(async () => root.render(<Provider store={appStore}><TooltipProvider><MainSidebar /></TooltipProvider></Provider>))
    const before = { ...iconRenders.byProject }
    expect(Object.keys(before).sort()).toEqual(["p1", "p2", "p3"])
    expect(host.querySelector('[data-active-chat="true"]')?.textContent).toBe("One")
    await act(async () => { appStore.set(selectedAgentChatIdAtom, "c2") })
    expect(host.querySelector('[data-active-chat="true"]')?.textContent).toBe("Two")
    expect(iconRenders.byProject.p2).toBe(before.p2)
    expect(iconRenders.byProject.p3).toBe(before.p3)
    expect(iconRenders.byProject.p1).toBeGreaterThan(before.p1!)
  })
})
