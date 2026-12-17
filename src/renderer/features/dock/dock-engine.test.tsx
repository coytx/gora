// @vitest-environment jsdom
import type { DockviewApi } from "dockview-react"
import { createStore, Provider } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.mock("../../contexts/WindowContext", () => ({ getWindowId: () => "main" }))
const toastMessage = vi.fn()
vi.mock("sonner", () => ({ toast: { message: (...args: unknown[]) => toastMessage(...args) } }))

import { PanelLeft } from "../../icons/gora"
import { TooltipProvider } from "../../components/ui/tooltip"
import { DRAG_SHIELD_GRACE_MS, DRAG_SHIELD_MAX_MS, DockEngine, GORA_DOCK_THEME, canSplitGroup, dockPortalId, pickHidden, touchesTopRight } from "./dock-engine"
import { dockviewToTree } from "./dock-engine-convert"
import { DEFAULT_CLOSED, DOCK_V2_STORAGE_KEY, type LayoutNode, TAB_ORDER, defaultLayoutV2, group, split, treeTabs, withTree } from "./dock-layout-v2"
import type { TabId } from "./dock-model"
import { readProfileItem, writeProfileItem } from "../../lib/profile-storage"
import { getDockPortalNode, releaseDockPortalNode } from "./dock-portal-host"
import {
  dockV2UpdateAtom,
  flushDockStoreV2,
  readDockStoreV2,
  resetDockV2ForTests,
} from "./dock-v2-atoms"
import { dockV2ActivateAtom, dockV2ShownAtom } from "./dock-v2-runtime"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// The default dock opens «Сессия» alone: the tests that need several open tabs seed a layout (seedTree / seedOneGroup) with these four open and «Цель» closed
const TABS: TabId[] = ["preview", "changes", "files", "tasks", "goal"]
const SCOPE = "chat-1"
const PROJECT = "p1"

let root: Root | null = null
let store = createStore()
let api: DockviewApi | null = null

beforeEach(() => {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = NoopResizeObserver
  store = createStore()
  api = null
  toastMessage.mockClear()
  localStorage.clear()
  resetDockV2ForTests()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  for (const tab of [...TABS, "details" as TabId]) releaseDockPortalNode(dockPortalId(SCOPE, tab))
  document.body.innerHTML = ""
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function mount(props: Partial<React.ComponentProps<typeof DockEngine>> = {}) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")))
  const items = props.items ?? Object.fromEntries(TABS.map((t) => [t, { id: t, label: t }]))
  const element = (p: Partial<React.ComponentProps<typeof DockEngine>>) => (
    <Provider store={store}>
      <TooltipProvider>
        <DockEngine
          projectKey={PROJECT}
          scopeId={SCOPE}
          applicable={TABS}
          active
          shown
          narrow={false}
          items={items}
          renderTab={(tab) => <div data-body={tab} data-webview-like="" />}
          alwaysMounted={["preview"]}
          onApi={(a) => (api = a)}
          {...p}
        />
      </TooltipProvider>
    </Provider>
  )
  await act(async () => root!.render(element(props)))
  await act(async () => void (await sleep(20)))
  return (next: Partial<React.ComponentProps<typeof DockEngine>>) => act(async () => root!.render(element({ ...props, ...next })))
}

const dragStart = (target: Element) => act(async () => void target.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true })))
const engineRoot = () => document.querySelector("[data-dock-engine]")!
const pointerDown = (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })))
const rightClick = (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 4, clientY: 4 })))

/** Store a layout of exactly this tree before the engine mounts: every other tab is closed (the default opens «Сессия» alone) */
function seedTree(tree: LayoutNode) {
  const layout = { ...defaultLayoutV2(), tree, closed: TAB_ORDER.filter((t) => !treeTabs(tree).includes(t)), rev: 1 }
  writeProfileItem(DOCK_V2_STORAGE_KEY, JSON.stringify({ v: 2, projects: { [PROJECT]: layout } }))
  resetDockV2ForTests()
}

/** One group of the four tabs the tests act on, the shape the dock had when it started with every tab open */
function seedOneGroup() {
  seedTree(group(["preview", "changes", "files", "tasks"], "preview"))
}

/** Two groups side by side, written before the engine mounts: [preview, files] | [changes, tasks] */
function seedTwoGroups() {
  seedTree(split("row", [{ n: group(["preview", "files"], "preview"), size: 1 }, { n: group(["changes", "tasks"], "changes"), size: 1 }]))
}

it("a drag that starts inside a tab body does not raise the shield; a tab drag does and only dragend ends it", async () => {
  seedOneGroup()
  await mount()
  await dragStart(document.querySelector("[data-body=preview]")!)
  expect(engineRoot().hasAttribute("data-dock-dragging")).toBe(false)

  await dragStart(document.querySelector(".dv-tab")!)
  expect(engineRoot().hasAttribute("data-dock-dragging")).toBe(true)
  // Chromium cancels the pointer right after dragstart: the shield stays
  await act(async () => void window.dispatchEvent(new Event("pointercancel")))
  await act(async () => void window.dispatchEvent(new Event("blur")))
  expect(engineRoot().hasAttribute("data-dock-dragging")).toBe(true)
  await act(async () => void window.dispatchEvent(new Event("dragend")))
  expect(engineRoot().hasAttribute("data-dock-dragging")).toBe(false)
})

it("an open tooltip does not occlude the overlay host", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const { useOverlayOcclusion } = await import("./dock-engine")
  function Probe() {
    useOverlayOcclusion(host)
    return null
  }
  const r = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => r.render(<Probe />))
  const wrapper = document.body.appendChild(document.createElement("div"))
  wrapper.setAttribute("data-radix-popper-content-wrapper", "")
  wrapper.innerHTML = '<div data-state="delayed-open"><span role="tooltip">Фоновые задачи</span></div>'
  await act(async () => void (await sleep(10)))
  expect(host.hasAttribute("data-occluded")).toBe(false)
  // A popper that is a menu's does
  const menu = document.body.appendChild(document.createElement("div"))
  menu.setAttribute("data-radix-popper-content-wrapper", "")
  menu.innerHTML = '<div role="menu"></div>'
  await act(async () => void (await sleep(10)))
  expect(host.hasAttribute("data-occluded")).toBe(true)
  await act(async () => r.unmount())
})

it("an open menu or dialog marks the overlay host as occluded", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const { useOverlayOcclusion } = await import("./dock-engine")
  function Probe() {
    useOverlayOcclusion(host)
    return null
  }
  const r = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => r.render(<Probe />))
  expect(host.hasAttribute("data-occluded")).toBe(false)
  const dialog = document.body.appendChild(document.createElement("div"))
  dialog.setAttribute("role", "dialog")
  await act(async () => void (await sleep(10)))
  expect(host.hasAttribute("data-occluded")).toBe(true)
  dialog.remove()
  await act(async () => void (await sleep(10)))
  expect(host.hasAttribute("data-occluded")).toBe(false)
  await act(async () => r.unmount())
})

const groupsOf = (a: DockviewApi) => a.groups.map((g) => g.panels.map((p) => p.id))

it("shows the default arrangement of the tabs that apply (the session tab alone) and publishes what is on screen", async () => {
  await mount({ applicable: ["details", ...TABS], items: Object.fromEntries(["details", ...TABS].map((t) => [t, { id: t, label: t }])) })
  expect(api).toBeTruthy()
  // One group with «Сессия»; every other tab is closed (under «+»)
  expect(groupsOf(api!)).toEqual([["details"]])
  expect(store.get(dockV2ShownAtom)[PROJECT]).toEqual(["details"])
  expect(readDockStoreV2().projects[PROJECT]?.closed ?? [...DEFAULT_CLOSED]).toEqual([...DEFAULT_CLOSED])
})

it("a tab body lives in its own stable node and never leaves it when its tab moves to another group", async () => {
  seedTwoGroups()
  await mount()
  const id = dockPortalId(SCOPE, "preview")
  const node = getDockPortalNode(id)
  const layer = document.querySelector(`[data-dock-overlay-layer="${id}"]`)!
  expect(node.parentElement).toBe(layer)
  expect(node.querySelector("[data-body=preview]")).toBeTruthy()

  const removed: Node[] = []
  const observer = new MutationObserver((records) => records.forEach((r) => r.removedNodes.forEach((n) => removed.push(n))))
  observer.observe(document.body, { childList: true, subtree: true })

  // Into the other group, then split off to the right of it
  const tasksGroup = api!.getPanel("tasks")!.group
  await act(async () => api!.getPanel("preview")!.api.moveTo({ group: tasksGroup, position: "center" }))
  expect(groupsOf(api!).find((g) => g.includes("preview"))).toEqual(["changes", "tasks", "preview"])
  await act(async () => api!.getPanel("preview")!.api.moveTo({ group: api!.getPanel("files")!.group, position: "right" }))
  expect(groupsOf(api!).length).toBe(3)
  observer.disconnect()

  expect(removed).not.toContain(node)
  expect(node.isConnected).toBe(true)
  expect(node.parentElement).toBe(layer)
  expect(getDockPortalNode(id)).toBe(node)
  // the content was not re-created either
  expect(node.querySelectorAll("[data-body=preview]").length).toBe(1)
})

it("remembers what the owner did: the moved tab is in the saved layout under its project", async () => {
  seedTwoGroups()
  await mount()
  await act(async () => api!.getPanel("files")!.api.moveTo({ group: api!.getPanel("tasks")!.group, position: "center" }))
  await act(async () => void (await sleep(300)))
  flushDockStoreV2()
  const text = readProfileItem(DOCK_V2_STORAGE_KEY)!
  const saved = JSON.parse(text).projects[PROJECT]
  expect(saved.v).toBe(2)
  const groups = (n: LayoutNode): string[][] => (n.t === "g" ? [n.tabs] : n.items.flatMap((i) => groups(i.n)))
  expect(groups(saved.tree).find((g) => g.includes("tasks"))).toContain("files")
  expect(saved.rev).toBeGreaterThan(0)
})

it("an arrangement written from outside (another window, a reset) is shown without reloading the tab bodies", async () => {
  seedOneGroup()
  await mount()
  const node = getDockPortalNode(dockPortalId(SCOPE, "preview"))
  const body = node.querySelector("[data-body=preview]")
  const tree = split("row", [{ n: group(["preview"], "preview"), size: 1 }, { n: group(["changes", "files", "tasks"], "changes"), size: 2 }])
  await act(async () => void store.set(dockV2UpdateAtom, { projectKey: PROJECT, update: (prev) => withTree(prev, tree) }))
  await act(async () => void (await sleep(20)))
  expect(groupsOf(api!)).toEqual([["preview"], ["changes", "files", "tasks"]])
  expect(node.querySelector("[data-body=preview]")).toBe(body)
})

it("a narrow window shows every tab in one group and leaves the saved layout alone", async () => {
  seedTwoGroups()
  const rerender = await mount()
  const before = JSON.stringify(readDockStoreV2())
  await rerender({ narrow: true })
  await act(async () => void (await sleep(300)))
  // Strip order; the closed tab stays closed
  expect(groupsOf(api!)).toEqual([["preview", "changes", "files", "tasks"]])
  expect(JSON.stringify(readDockStoreV2())).toBe(before)
  await rerender({ narrow: false })
  await act(async () => void (await sleep(20)))
  expect(groupsOf(api!)).toEqual([["preview", "files"], ["changes", "tasks"]])
})

it("a chat without a working copy parks its tabs and gets them back in the same group", async () => {
  seedTwoGroups()
  const rerender = await mount()
  await rerender({ applicable: ["files", "tasks", "goal"] })
  await act(async () => void (await sleep(20)))
  expect(groupsOf(api!)).toEqual([["files"], ["tasks"]])
  await rerender({ applicable: TABS })
  await act(async () => void (await sleep(20)))
  expect(groupsOf(api!)).toEqual([["preview", "files"], ["changes", "tasks"]])
})

it("«Открыть X» brings the tab forward in its group", async () => {
  seedOneGroup()
  await mount()
  expect(api!.getPanel("preview")!.group.activePanel?.id).toBe("preview")
  await act(async () => void store.set(dockV2ActivateAtom, { projectKey: PROJECT, tab: "files", nonce: 1 }))
  await act(async () => void (await sleep(20)))
  expect(api!.getPanel("files")!.group.activePanel?.id).toBe("files")
  expect(store.get(dockV2ShownAtom)[PROJECT]).toEqual(["files"])
})

it("«Открыть X» for a closed tab reopens it in its group and shows it", async () => {
  seedOneGroup()
  await mount()
  expect(api!.getPanel("goal")).toBeUndefined()
  await act(async () => void store.set(dockV2ActivateAtom, { projectKey: PROJECT, tab: "goal", nonce: 1 }))
  await act(async () => void (await sleep(40)))
  expect(groupsOf(api!)).toEqual([["preview", "changes", "files", "tasks", "goal"]])
  expect(api!.getPanel("goal")!.group.activePanel?.id).toBe("goal")
  expect(store.get(dockV2ShownAtom)[PROJECT]).toEqual(["goal"])
  expect(readDockStoreV2().projects[PROJECT].closed).not.toContain("goal")
})

const WITH_ARTIFACT: TabId[] = [...TABS, "artifact"]
const itemsWithArtifact = () => Object.fromEntries(WITH_ARTIFACT.map((t) => [t, { id: t, label: t }]))

it("«Открыть» of the artifact tab before it applies waits for it and then brings it in and forward (the card writes the record a render later)", async () => {
  seedOneGroup()
  const rerender = await mount({ items: itemsWithArtifact() })
  expect(api!.getPanel("artifact")).toBeUndefined()
  await act(async () => void store.set(dockV2ActivateAtom, { projectKey: PROJECT, tab: "artifact", nonce: 1 }))
  await act(async () => void (await sleep(20)))
  expect(api!.getPanel("artifact")).toBeUndefined()
  await rerender({ applicable: WITH_ARTIFACT })
  await act(async () => void (await sleep(60)))
  expect(groupsOf(api!)).toEqual([["preview", "changes", "files", "tasks", "artifact"]])
  expect(api!.getPanel("artifact")!.group.activePanel?.id).toBe("artifact")
  expect(store.get(dockV2ShownAtom)[PROJECT]).toEqual(["artifact"])
  expect(readDockStoreV2().projects[PROJECT].closed).not.toContain("artifact")
  // the record is cleared (× or another chat): the tab leaves the tree, and a later open brings it back and forward again
  await rerender({ applicable: TABS })
  await act(async () => void (await sleep(40)))
  expect(api!.getPanel("artifact")).toBeUndefined()
  await rerender({ applicable: WITH_ARTIFACT })
  await act(async () => void store.set(dockV2ActivateAtom, { projectKey: PROJECT, tab: "artifact", nonce: 2 }))
  await act(async () => void (await sleep(60)))
  expect(api!.getPanel("artifact")!.group.activePanel?.id).toBe("artifact")
})

it("«Открыть» of the artifact tab that already applies reopens it from the closed list at once", async () => {
  seedOneGroup()
  await mount({ items: itemsWithArtifact(), applicable: WITH_ARTIFACT })
  expect(api!.getPanel("artifact")).toBeUndefined()
  await act(async () => void store.set(dockV2ActivateAtom, { projectKey: PROJECT, tab: "artifact", nonce: 1 }))
  await act(async () => void (await sleep(60)))
  expect(api!.getPanel("artifact")!.group.activePanel?.id).toBe("artifact")
})

it("a hidden chat view keeps its content alive but never saves or publishes", async () => {
  seedOneGroup()
  await mount({ active: false })
  await act(async () => api!.getPanel("files")!.api.moveTo({ group: api!.getPanel("files")!.group, position: "right" }))
  await act(async () => void (await sleep(300)))
  // the seeded layout is as it was written (rev 1): nothing was saved by the hidden view
  expect(readDockStoreV2().projects[PROJECT]).toMatchObject({ rev: 1, tree: group(["preview", "changes", "files", "tasks"], "preview") })
  expect(store.get(dockV2ShownAtom)[PROJECT]).toBeUndefined()
})

it("a damaged saved layout starts from the default and tells the owner", async () => {
  writeProfileItem(DOCK_V2_STORAGE_KEY, "{not json")
  resetDockV2ForTests()
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  await mount({ applicable: ["details", ...TABS], items: Object.fromEntries(["details", ...TABS].map((t) => [t, { id: t, label: t }])) })
  expect(groupsOf(api!)).toEqual([["details"]])
  expect(toastMessage).toHaveBeenCalledWith("Раскладка повреждена и сброшена")
  warn.mockRestore()
})

it("a layout from a different generation of dockview data is not trusted: bad trees fall back to the default", async () => {
  const bad = { ...defaultLayoutV2(), tree: { t: "g", tabs: ["files", "files", "ghost"] } as unknown as LayoutNode, closed: ["goal"] }
  writeProfileItem(DOCK_V2_STORAGE_KEY, JSON.stringify({ v: 2, projects: { [PROJECT]: bad } }))
  resetDockV2ForTests()
  await mount()
  // files is there once, the rest of the applicable tabs were placed around it; «Цель» stays closed
  expect(treeTabs(dockviewToTree(api!.toJSON())).sort()).toEqual(["changes", "files", "preview", "tasks"])
})

it("the engine wears no dockview theme of its own: no abyss class, the gora theme class instead", async () => {
  await mount()
  expect(document.querySelector(".dockview-theme-abyss")).toBeNull()
  expect(document.querySelector(".gora-dock-theme")).not.toBeNull()
  expect(GORA_DOCK_THEME.className).toBe("gora-dock-theme")
})

it("the shield ends when the dragged tab leaves the page (a dropped tab is re-rendered: its dragend never arrives)", async () => {
  seedOneGroup()
  await mount()
  const tab = document.querySelector(".dv-tab")!
  await dragStart(tab)
  expect(engineRoot().hasAttribute("data-dock-dragging")).toBe(true)
  await act(async () => void tab.remove())
  await act(async () => void (await sleep(60)))
  expect(engineRoot().hasAttribute("data-dock-dragging")).toBe(false)
})

it("the shield ends at the first pointer, mouse or key event after the grace: a native drag sends none", async () => {
  seedOneGroup()
  await mount()
  await dragStart(document.querySelector(".dv-tab")!)
  // Right after dragstart (Chromium's own pointer events): the shield stays
  await act(async () => void window.dispatchEvent(new Event("pointermove")))
  expect(engineRoot().hasAttribute("data-dock-dragging")).toBe(true)
  await act(async () => void (await sleep(DRAG_SHIELD_GRACE_MS + 40)))
  await act(async () => void window.dispatchEvent(new Event("mousemove")))
  expect(engineRoot().hasAttribute("data-dock-dragging")).toBe(false)

  await dragStart(document.querySelector(".dv-tab")!)
  await act(async () => void (await sleep(DRAG_SHIELD_GRACE_MS + 40)))
  await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })))
  expect(engineRoot().hasAttribute("data-dock-dragging")).toBe(false)
})

it("a drag that nothing reported the end of lets the content back within seconds, not a minute", () => {
  expect(DRAG_SHIELD_MAX_MS).toBeLessThanOrEqual(20_000)
})

it("the dock's own controls come to the group once the boxes settle: measured on size changes, not only on the layout event", async () => {
  seedOneGroup()
  const callbacks: Array<(entries: unknown[]) => void> = []
  class RecordingResizeObserver {
    constructor(cb: (entries: unknown[]) => void) {
      callbacks.push(cb)
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = RecordingResizeObserver
  let groupRight = 40 // the group is not in the corner yet (the frame is still at its old width)
  const rect = (right: number) => ({ top: 0, left: 0, bottom: 100, width: right, height: 100, x: 0, y: 0, right, toJSON: () => ({}) }) as DOMRect
  const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.matches(".dv-groupview") ? rect(groupRight) : rect(100)
  })
  try {
    await mount({ frameActions: <button data-frame-action="" /> })
    const hasMenu = () => document.querySelector("[data-frame-action]") !== null
    // «⋯» is in every group; ⤢ ✕ only in the one in the corner
    expect(document.querySelector("[data-dock-menu]")).not.toBeNull()
    expect(hasMenu()).toBe(false)
    groupRight = 100
    await act(async () => {
      // The size change every observer is told about (dockview reads the entry's contentRect)
      for (const cb of callbacks) cb([{ contentRect: { width: 100, height: 100 }, target: document.body }])
      await sleep(60)
    })
    expect(hasMenu()).toBe(true)
  } finally {
    spy.mockRestore()
  }
})

it("touchesTopRight: within 6 px of the top and right edge of the engine", () => {
  const box = (top: number, right: number) => ({ top, right }) as DOMRect
  expect(touchesTopRight(box(0, 440), box(0, 440))).toBe(true)
  expect(touchesTopRight(box(5, 435), box(0, 440))).toBe(true)
  expect(touchesTopRight(box(0, 300), box(0, 440))).toBe(false)
  expect(touchesTopRight(box(300, 440), box(0, 440))).toBe(false)
})

it("a tab can only leave a group that keeps another, and never in a narrow window", () => {
  expect(canSplitGroup(1, true)).toBe(false)
  expect(canSplitGroup(2, true)).toBe(true)
  expect(canSplitGroup(4, false)).toBe(false)
})

it("«Разделить вправо» in the «⋯» menu moves the active tab to a new group beside it", async () => {
  seedOneGroup()
  await mount()
  const before = api!.groups.length
  const trigger = document.querySelector("[data-dock-menu]")!
  expect(trigger).not.toBeNull()
  // The old separate split and fold buttons are gone
  expect(document.querySelector("[data-dock-split]")).toBeNull()
  expect(document.querySelector("[data-dock-collapse]")).toBeNull()
  await pointerDown(trigger)
  const item = document.querySelector("[data-dock-split-right]") as HTMLElement
  expect(item).not.toBeNull()
  await act(async () => void item.click())
  await act(async () => void (await sleep(30)))
  expect(api!.groups).toHaveLength(before + 1)
  // each group keeps at least one tab and none is lost
  expect(api!.groups.reduce((n, g) => n + g.panels.length, 0)).toBe(TABS.length - 1)
})

it("«Разделить вниз» puts the new group below", async () => {
  seedOneGroup()
  await mount()
  await pointerDown(document.querySelector("[data-dock-menu]")!)
  await act(async () => void (document.querySelector("[data-dock-split-down]") as HTMLElement).click())
  await act(async () => void (await sleep(30)))
  const tree = dockviewToTree(api!.toJSON())!
  expect(tree).toMatchObject({ t: "s", dir: "col" })
})

it("a narrow window offers no split (it is one group): the items are there and disabled", async () => {
  seedOneGroup()
  await mount({ narrow: true })
  await pointerDown(document.querySelector("[data-dock-menu]")!)
  for (const key of ["data-dock-split-right", "data-dock-split-down"]) {
    const item = document.querySelector(`[${key}]`)!
    expect(item.getAttribute("aria-disabled")).toBe("true")
  }
})

// ---------------------------------------------------------------------------------
// Text tabs, ×, «+», the «⋯» menu, the context menu
// ---------------------------------------------------------------------------------

it("a tab is its icon; the active one is a pill with the label and the ×; a count, the blue dot, the full name as its accessible name", async () => {
  seedOneGroup()
  const items = {
    ...Object.fromEntries(TABS.map((t) => [t, { id: t, label: t }])),
    tasks: { id: "tasks", label: "Задачи", title: "Фоновые задачи", count: 3, dot: true, icon: PanelLeft },
  }
  await mount({ items })
  const tab = document.querySelector('[data-dock-tab="tasks"]')!
  // Inactive: the icon only, no label, no ×
  expect(tab.querySelector("[data-tab-label]")).toBeNull()
  expect(document.querySelector('[data-dock-tab-close="tasks"]')).toBeNull()
  expect(tab.querySelector("[data-tab-count]")!.textContent).toBe("3")
  expect(tab.querySelector('[aria-label="Есть новое"]')).not.toBeNull()
  expect(tab.getAttribute("aria-label")).toBe("Фоновые задачи")
  expect(tab.querySelector("[data-tab-icon]")).not.toBeNull()
  // Active: icon + label + ×
  await act(async () => void api!.getPanel("tasks")!.api.setActive())
  const active = document.querySelector('[data-dock-tab="tasks"]')!
  expect(active.querySelector("[data-tab-label]")!.textContent).toBe("Задачи")
  expect(active.querySelector('[data-dock-tab-close="tasks"]')).not.toBeNull()
  // A tab without a count shows none
  expect(document.querySelector('[data-dock-tab="files"] [data-tab-count]')).toBeNull()
})

it("the header of a group: the tab's own action, then «⋯», then ⤢ ✕ (the group in the corner)", async () => {
  seedOneGroup()
  await mount({ tabActions: (tab) => <button data-own-action={tab} />, frameActions: <button data-frame-action="" /> })
  const own = document.querySelector("[data-own-action=preview]")!
  const menu = document.querySelector("[data-dock-menu]")!
  const frame = document.querySelector("[data-frame-action]")!
  expect(own.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(menu.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

it("× closes a tab: it leaves the group, is saved as closed and is listed under «+»; its state is kept", async () => {
  seedOneGroup()
  await mount()
  const id = dockPortalId(SCOPE, "files")
  const node = getDockPortalNode(id)
  // The × is on the active tab only; an inactive tab closes by middle-click
  expect(document.querySelector('[data-dock-tab-close="files"]')).toBeNull()
  const tab = document.querySelector('[data-dock-tab="files"]') as HTMLElement
  await act(async () => void tab.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true })))
  await act(async () => void (await sleep(30)))
  expect(groupsOf(api!)).toEqual([["preview", "changes", "tasks"]])
  expect(readDockStoreV2().projects[PROJECT].closed).toContain("files")
  expect(getDockPortalNode(id)).toBe(node)
  await pointerDown(document.querySelector("[data-dock-add-tab]")!)
  expect(Array.from(document.querySelectorAll("[data-dock-add-item]")).map((n) => n.getAttribute("data-dock-add-item"))).toEqual(["files", "goal"])
})

it("closing the shown tab shows its right neighbour", async () => {
  seedOneGroup()
  await mount()
  expect(api!.getPanel("preview")!.group.activePanel?.id).toBe("preview")
  await act(async () => void (document.querySelector('[data-dock-tab-close="preview"]') as HTMLElement).click())
  await act(async () => void (await sleep(30)))
  expect(api!.getPanel("changes")!.group.activePanel?.id).toBe("changes")
})

it("closing the last tab of the last group hides the dock instead of leaving an empty frame", async () => {
  seedOneGroup()
  const onHideDock = vi.fn()
  await mount({ applicable: ["tasks"], onHideDock })
  await act(async () => void (document.querySelector('[data-dock-tab-close="tasks"]') as HTMLElement).click())
  await act(async () => void (await sleep(30)))
  expect(onHideDock).toHaveBeenCalledTimes(1)
  expect(groupsOf(api!)).toEqual([["tasks"]])
  expect(readDockStoreV2().projects[PROJECT]?.closed ?? []).not.toContain("tasks")
})

it("«+» sits in the group's left actions after the tabs, lists the closed tabs and opens one into the active group", async () => {
  seedOneGroup()
  await mount()
  const add = document.querySelector("[data-dock-add-tab]") as HTMLElement
  expect(add.getAttribute("aria-label")).toBe("Добавить вкладку")
  expect(add.closest(".dv-left-actions-container")).not.toBeNull()
  await pointerDown(add)
  expect(Array.from(document.querySelectorAll("[data-dock-add-item]")).map((n) => n.getAttribute("data-dock-add-item"))).toEqual(["goal"])
  await act(async () => void (document.querySelector('[data-dock-add-item="goal"]') as HTMLElement).click())
  await act(async () => void (await sleep(40)))
  expect(groupsOf(api!)).toEqual([["preview", "changes", "files", "tasks", "goal"]])
  expect(api!.getPanel("goal")!.group.activePanel?.id).toBe("goal")
  expect(readDockStoreV2().projects[PROJECT].closed).not.toContain("goal")
  // Nothing is closed any more: no «+»
  expect(document.querySelector("[data-dock-add-tab]")).toBeNull()
})

it("a closed tab opened from «+» of the second group joins that group", async () => {
  seedTwoGroups()
  await mount()
  const adds = document.querySelectorAll("[data-dock-add-tab]")
  expect(adds.length).toBe(2)
  await pointerDown(adds[1])
  await act(async () => void (document.querySelector('[data-dock-add-item="goal"]') as HTMLElement).click())
  await act(async () => void (await sleep(40)))
  expect(groupsOf(api!)).toEqual([["preview", "files"], ["changes", "tasks", "goal"]])
})

it("there is no «+» while no applicable tab is closed", async () => {
  seedOneGroup()
  const rerender = await mount()
  expect(document.querySelector("[data-dock-add-tab]")).not.toBeNull()
  // The only closed tab does not apply to this chat: it is not offered
  await rerender({ applicable: ["preview", "changes", "files", "tasks"] })
  expect(document.querySelector("[data-dock-add-tab]")).toBeNull()
})

it("the «⋯» menu: split right and down, close tab, fold (only with more than one group), chat side, reset", async () => {
  seedOneGroup()
  await mount()
  await pointerDown(document.querySelector("[data-dock-menu]")!)
  for (const key of ["data-dock-split-right", "data-dock-split-down", "data-dock-close-tab", "data-dock-chat-side", "data-dock-reset"]) {
    expect(document.querySelector(`[${key}]`), key).not.toBeNull()
  }
  // One group cannot fold: the item is not rendered at all
  expect(document.querySelector("[data-dock-fold]")).toBeNull()
  // The order: split, split, close, fold or not, chat side, reset
  const order = Array.from(document.querySelectorAll("[role=menu] [data-dock-split-right], [role=menu] [data-dock-split-down], [role=menu] [data-dock-close-tab], [role=menu] [data-dock-chat-side], [role=menu] [data-dock-reset]"))
  expect(order.map((n) => n.getAttributeNames().find((a) => a.startsWith("data-dock-")))).toEqual([
    "data-dock-split-right",
    "data-dock-split-down",
    "data-dock-close-tab",
    "data-dock-chat-side",
    "data-dock-reset",
  ])
  expect(document.querySelectorAll("[role=menu] [role=separator]").length).toBe(1)
})

it("the «⋯» menu offers fold once there are two groups, and folding takes the group to a rail", async () => {
  seedTwoGroups()
  await mount()
  await pointerDown(document.querySelector("[data-dock-menu]")!)
  expect(document.querySelectorAll("[role=menu] [role=separator]").length).toBe(2)
  const fold = document.querySelector("[data-dock-fold]") as HTMLElement
  expect(fold).not.toBeNull()
  await act(async () => void fold.click())
  await act(async () => void (await sleep(40)))
  const saved = readDockStoreV2().projects[PROJECT]
  expect(saved.rails).toHaveLength(1)
  expect(groupsOf(api!)).toHaveLength(1)
})

it("«Закрыть вкладку» in the «⋯» menu closes the active tab of its group", async () => {
  seedOneGroup()
  await mount()
  await pointerDown(document.querySelector("[data-dock-menu]")!)
  await act(async () => void (document.querySelector("[data-dock-close-tab]") as HTMLElement).click())
  await act(async () => void (await sleep(30)))
  expect(groupsOf(api!)).toEqual([["changes", "files", "tasks"]])
  expect(readDockStoreV2().projects[PROJECT].closed).toContain("preview")
})

it("«Сбросить раскладку» in the «⋯» menu brings back the default one group and the closed tabs", async () => {
  seedTwoGroups()
  await mount({ applicable: ["details", ...TABS], items: Object.fromEntries(["details", ...TABS].map((t) => [t, { id: t, label: t }])) })
  expect(groupsOf(api!)).toHaveLength(2)
  await pointerDown(document.querySelector("[data-dock-menu]")!)
  await act(async () => void (document.querySelector("[data-dock-reset]") as HTMLElement).click())
  await act(async () => void (await sleep(40)))
  // The default is one group with «Сессия» alone; every other tab is closed again
  expect(groupsOf(api!)).toEqual([["details"]])
  expect(readDockStoreV2().projects[PROJECT].closed).toEqual([...DEFAULT_CLOSED])
})

it("the side of the chat is in the «⋯» menu too", async () => {
  seedOneGroup()
  await mount()
  await pointerDown(document.querySelector("[data-dock-menu]")!)
  await act(async () => void (document.querySelector("[data-dock-chat-side]") as HTMLElement).click())
  expect(readDockStoreV2().projects[PROJECT].chatSide).toBe("right")
})

it("right click on a tab: split right and down, close tab and (with more than one group) fold", async () => {
  seedOneGroup()
  await mount()
  await rightClick(document.querySelector('[data-dock-tab="files"]')!)
  for (const key of ["data-dock-split-right", "data-dock-split-down", "data-dock-close-tab"]) {
    expect(document.querySelector(`[role=menu] [${key}]`), key).not.toBeNull()
  }
  expect(document.querySelector("[data-dock-fold]")).toBeNull()
  await act(async () => void (document.querySelector("[role=menu] [data-dock-close-tab]") as HTMLElement).click())
  await act(async () => void (await sleep(30)))
  expect(groupsOf(api!)).toEqual([["preview", "changes", "tasks"]])
})

it("right click on a tab of a layout with two groups offers fold", async () => {
  seedTwoGroups()
  await mount()
  await rightClick(document.querySelector('[data-dock-tab="tasks"]')!)
  expect(document.querySelector("[role=menu] [data-dock-fold]")).not.toBeNull()
})

// ---------------------------------------------------------------------------------
// pickHidden: which tabs the strip hides (pure; jsdom has no layout)
// ---------------------------------------------------------------------------------

it("pickHidden: every tab that fits stays, the rest are hidden", () => {
  expect(pickHidden([80, 80, 80, 80], 0, 250)).toEqual([false, false, false, true])
  expect(pickHidden([80, 80, 80, 80], 0, 1000)).toEqual([false, false, false, false])
  expect(pickHidden([], 0, 100)).toEqual([])
})

it("pickHidden: the active tab is never hidden and has its room first, wherever it is", () => {
  expect(pickHidden([80, 80, 80, 80], 3, 250)).toEqual([false, false, true, false])
  expect(pickHidden([100, 100], 1, 0)).toEqual([true, false])
  expect(pickHidden([100, 100, 100], 1, 50)).toEqual([true, false, true])
})

it("pickHidden: after the first tab that does not fit, the later ones are hidden even when they are narrower", () => {
  expect(pickHidden([100, 200, 50], 0, 200)).toEqual([false, true, true])
})

it("pickHidden: half a pixel of rounding does not hide a tab", () => {
  expect(pickHidden([100.4, 100], 1, 200)).toEqual([false, false])
  expect(pickHidden([101, 100], 1, 200)).toEqual([true, false])
})
