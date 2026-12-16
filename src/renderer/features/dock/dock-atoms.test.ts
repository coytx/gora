// @vitest-environment jsdom
import { createStore } from "jotai"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../contexts/WindowContext", () => ({ getWindowId: () => "main" }))

type Atoms = typeof import("./dock-atoms")

/** dock-atoms reads storage when the module is created (getOnInit): import it after seeding localStorage. */
async function load(): Promise<Atoms> {
  vi.resetModules()
  return import("./dock-atoms")
}

beforeEach(() => {
  localStorage.clear()
})

describe("dock atoms", () => {
  it("remembers the layout per project, Hub separately", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c1", ctx: { hasWorktree: true } })
    store.set(a.dockDispatchAtom, { type: "open", tab: "files" })
    store.set(a.dockDispatchAtom, { type: "open", tab: "terminal" })
    expect(store.get(a.dockStateAtomFamily("p1")).layout.right).toMatchObject({ open: true, activeUpper: "files" })
    // a project nobody touched starts from the default: the session panel is open
    expect(store.get(a.dockStateAtomFamily("p2")).layout.right.open).toBe(true)
    expect(store.get(a.dockStateAtomFamily("hub")).layout.sections.terminal.open).toBe(false)
    const saved = JSON.parse(localStorage.getItem("local:gora:dock:v1")!)
    expect(Object.keys(saved.projects)).toEqual(["p1"])
    expect(saved.projects.p1.sections.terminal.open).toBe(true)
  })

  it("an explicit projectKey and ctx override the scope", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockDispatchAtom, { type: "open", tab: "tasks", projectKey: "hub", ctx: { hub: true } })
    expect(store.get(a.dockStateAtomFamily("hub")).layout.right.open).toBe(true)
    expect(store.get(a.dockStateAtomFamily("none")).layout.right.open).toBe(true)
  })

  it("does not persist maximize or the level-C side", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: null, ctx: {} })
    store.set(a.dockDispatchAtom, { type: "toggleMaximize", dock: "right" })
    expect(store.get(a.dockStateAtomFamily("p1")).maximized).toBe("right")
    const saved = JSON.parse(localStorage.getItem("local:gora:dock:v1")!)
    expect(saved?.projects?.p1?.maximized).toBeUndefined()
    expect(saved?.projects?.p1?.narrowSide).toBeUndefined()
    const fresh = await load()
    expect(createStore().get(fresh.dockStateAtomFamily("p1")).maximized).toBeNull()
    expect(createStore().get(fresh.dockStateAtomFamily("p1")).layout.right.open).toBe(true)
  })

  it("open requests focus and applies the reveal to the chat's content; toggling off does not", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c1", ctx: { hasWorktree: true } })
    const res = store.set(a.dockDispatchAtom, { type: "open", tab: "changes", reveal: { kind: "change", path: "a.ts" } })
    expect(res).toEqual({ changed: true, shown: true })
    const req = store.get(a.dockFocusRequestAtom)!
    expect(req).toMatchObject({ tab: "changes", chatId: "c1", reveal: { kind: "change", path: "a.ts" } })
    expect(store.get(a.dockChatContentAtomFamily("c1")).changes?.selectedFile).toBe("a.ts")
    expect(store.get(a.dockChatContentAtomFamily("c2"))).toEqual({})
    const off = store.set(a.dockDispatchAtom, { type: "toggle", tab: "changes" })
    expect(off.shown).toBe(false)
    expect(store.get(a.dockFocusRequestAtom)!.nonce).toBe(req.nonce)
    expect(JSON.parse(localStorage.getItem("local:gora:dock:chat:v1")!).order).toEqual(["c1"])
  })

  it("dots light up and clear when the tab is opened", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c1", ctx: {} })
    store.set(a.dockDotWriteAtom, { tab: "tasks", on: true })
    expect(store.get(a.dockDotsAtomFamily("p1"))).toEqual({ tasks: true })
    store.set(a.dockDispatchAtom, { type: "open", tab: "tasks" })
    expect(store.get(a.dockDotsAtomFamily("p1"))).toEqual({})
  })

  it("a section's dot clears whenever it comes on screen: its header, or the dock coming back", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c1", ctx: { hasWorktree: true } })
    store.set(a.dockDispatchAtom, { type: "open", tab: "terminal" })
    store.set(a.dockDispatchAtom, { type: "toggleSection", section: "terminal", open: false })
    store.set(a.dockDotWriteAtom, { tab: "terminal", on: true })
    store.set(a.dockDispatchAtom, { type: "toggleSection", section: "terminal" })
    expect(store.get(a.dockDotsAtomFamily("p1"))).toEqual({})
    store.set(a.dockDispatchAtom, { type: "toggleDock", dock: "right" })
    store.set(a.dockDotWriteAtom, { tab: "terminal", on: true })
    expect(store.get(a.dockDotsAtomFamily("p1"))).toEqual({ terminal: true })
    store.set(a.dockDispatchAtom, { type: "toggleDock", dock: "right" })
    expect(store.get(a.dockDotsAtomFamily("p1"))).toEqual({})
  })

  it("the sections' open state and height are remembered per project", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c1", ctx: { hasWorktree: true } })
    store.set(a.dockDispatchAtom, { type: "toggleSection", section: "tasks", open: true })
    store.set(a.dockDispatchAtom, { type: "resize", sections: { tasks: 333 } })
    const saved = JSON.parse(localStorage.getItem("local:gora:dock:v1")!)
    expect(saved.projects.p1.sections.tasks).toEqual({ open: true, height: 333 })
    // A restart (the module and the store anew) reads the same layout back
    const b = await load()
    const again = createStore()
    expect(again.get(b.dockStateAtomFamily("p1")).layout.sections.tasks).toEqual({ open: true, height: 333 })
    expect(again.get(b.dockStateAtomFamily("p2")).layout.sections.tasks).toEqual({ open: false, height: 240 })
  })

  it("keeps the measured level when the scope is set again without one", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c1", ctx: {} })
    store.set(a.dockLevelWriteAtom, "C")
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c2", ctx: { hasWorktree: true } })
    expect(store.get(a.dockScopeAtom).ctx).toEqual({ hasWorktree: true, level: "C" })
  })

  it("migrates the old window keys on first read and removes them after the write", async () => {
    localStorage.setItem("main:local:overview:sidebarOpen", "true")
    localStorage.setItem("main:local:backgroundTasks:open", "true")
    localStorage.setItem("overview:sidebarWidth", "555")
    localStorage.setItem("agents:diffViewDisplayMode", JSON.stringify("full-page"))
    const a = await load()
    const store = createStore()
    const layout = store.get(a.dockStateAtomFamily("any-project")).layout
    expect(layout.right).toMatchObject({ open: true, width: 555 })
    expect(layout.sections.tasks.open).toBe(true)
    expect(a.DOCK_REMOVE_LEGACY_KEYS).toBe(true)
    expect(localStorage.getItem("main:local:overview:sidebarOpen")).toBeNull()
    expect(localStorage.getItem("overview:sidebarWidth")).toBeNull()
    expect(localStorage.getItem("agents:diffViewDisplayMode")).toBeNull()
  })

  it("the migrated seed goes to the first project that shows a dock, later projects start from the default", async () => {
    localStorage.setItem("main:local:overview:sidebarOpen", "true")
    localStorage.setItem("main:local:backgroundTasks:open", "true")
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "hub", chatId: null, ctx: { hub: true } })
    // Hub never takes it
    expect(store.get(a.dockStoreAtom).seed).toBeDefined()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c1", ctx: { hasWorktree: true } })
    expect(store.get(a.dockStoreAtom).seed).toBeUndefined()
    expect(store.get(a.dockStateAtomFamily("p1")).layout).toMatchObject({ right: { open: true }, sections: { tasks: { open: true } } })
    expect(store.get(a.dockStateAtomFamily("p2")).layout).toMatchObject({ right: { open: true }, sections: { tasks: { open: false } } })
    expect(JSON.parse(localStorage.getItem("local:gora:dock:v1")!).seed).toBeUndefined()
  })

  it("narrowing into level C with the dock open keeps the chat side unless the focus is in the dock", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c1", ctx: { hasWorktree: true } })
    store.set(a.dockDispatchAtom, { type: "open", tab: "changes" })
    store.set(a.dockLevelWriteAtom, { level: "A", rightOpen: true })
    expect(store.get(a.dockStateAtomFamily("p1")).narrowSide).toBe("dock")
    // A window drag: the owner types in the chat
    store.set(a.dockLevelWriteAtom, { level: "C", rightOpen: true })
    expect(store.get(a.dockStateAtomFamily("p1")).narrowSide).toBe("chat")
    // Back to A and again into C with the focus in the dock
    store.set(a.dockLevelWriteAtom, { level: "A", rightOpen: true })
    store.set(a.dockLevelWriteAtom, { level: "C", rightOpen: true, focusSide: "dock" })
    expect(store.get(a.dockStateAtomFamily("p1")).narrowSide).toBe("dock")
  })

  it("opening the dock in a narrow row shows the dock side", async () => {
    const a = await load()
    const store = createStore()
    store.set(a.dockScopeAtom, { projectKey: "p1", chatId: "c1", ctx: { hasWorktree: true } })
    store.set(a.dockLevelWriteAtom, { level: "A", rightOpen: false })
    store.set(a.dockDispatchAtom, { type: "open", tab: "files" })
    store.set(a.dockLevelWriteAtom, { level: "C", rightOpen: true })
    expect(store.get(a.dockStateAtomFamily("p1")).narrowSide).toBe("dock")
  })

  it("focusedNarrowSide: the dock only when the focus is inside the right dock", async () => {
    const a = await load()
    document.body.innerHTML = '<aside data-right-dock=""><button id="in">x</button></aside><button id="out">y</button>'
    ;(document.getElementById("out") as HTMLButtonElement).focus()
    expect(a.focusedNarrowSide()).toBe("chat")
    ;(document.getElementById("in") as HTMLButtonElement).focus()
    expect(a.focusedNarrowSide()).toBe("dock")
    document.body.innerHTML = ""
  })

  it("focusedNarrowSide: the «Превью» overlay layer is the dock side too", async () => {
    const a = await load()
    document.body.innerHTML = '<div data-right-dock-overlay=""><input id="url" /></div>'
    ;(document.getElementById("url") as HTMLInputElement).focus()
    expect(a.focusedNarrowSide()).toBe("dock")
    document.body.innerHTML = ""
  })

  it("the hint has its own key (v3) and a v1 migration alone does not raise it: only the layout generation reset does", async () => {
    localStorage.setItem("main:local:overview:sidebarOpen", "true")
    const a = await load()
    expect(a.DOCK_HINT_STORAGE_KEY).toBe("gora:dock:hint:v3")
    a.ensureDockMigration()
    expect(createStore().get(a.dockHintAtom)).toBe("none")
    // Once the owner dismissed it, later runs (another session) do not bring it back
    const store = createStore()
    store.set(a.dockHintAtom, "shown")
    const again = await load()
    again.ensureDockMigration()
    expect(createStore().get(again.dockHintAtom)).toBe("shown")
    expect(localStorage.getItem("local:gora:dock:hint:v3")).toBe(JSON.stringify("shown"))
  })

  it("a fresh profile gets no hint", async () => {
    const a = await load()
    a.ensureDockMigration()
    expect(createStore().get(a.dockHintAtom)).toBe("none")
  })

  it("the browser IO removes a window key from every window of the profile only", async () => {
    localStorage.setItem("main:local:overview:sidebarOpen", "true")
    localStorage.setItem("w2:local:overview:sidebarOpen", "false")
    localStorage.setItem("w3:overview:sidebarOpen", "false")
    localStorage.setItem("main:srv/p:overview:sidebarOpen", "true")
    const a = await load()
    a.browserDockMigrationIO(localStorage).removeLegacy({ key: "overview:sidebarOpen", scope: "window" })
    expect(localStorage.getItem("main:local:overview:sidebarOpen")).toBeNull()
    expect(localStorage.getItem("w2:local:overview:sidebarOpen")).toBeNull()
    expect(localStorage.getItem("w3:overview:sidebarOpen")).toBeNull()
    expect(localStorage.getItem("main:srv/p:overview:sidebarOpen")).toBe("true")
  })
})
