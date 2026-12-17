// @vitest-environment jsdom
import { createStore } from "jotai"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.mock("../../contexts/WindowContext", () => ({ getWindowId: () => "main" }))

import { readProfileItem, writeProfileItem } from "../../lib/profile-storage"
import { dockDispatchAtom } from "./dock-atoms"
import { DOCK_V2_STORAGE_KEY, LAYOUT_GEN, defaultLayoutV2, withChatSide, type ProjectLayoutV2 } from "./dock-layout-v2"
import {
  DOCK_V2_WRITE_DELAY_MS,
  DOCK_V2_WRITE_MAX_WAIT_MS,
  dockV2LayoutAtomFamily,
  dockV2UpdateAtom,
  flushDockStoreV2,
  readDockStoreV2,
  resetDockV2ForTests,
  takeDamagedFlag,
  writeProjectLayoutV2,
} from "./dock-v2-atoms"
import { dockV2ActivateAtom, dockV2ShownAtom, dockV2ShownWriteAtom } from "./dock-v2-runtime"
import { isTabShown, dockReducer, defaultDockState } from "./dock-model"

const stored = () => {
  const text = readProfileItem(DOCK_V2_STORAGE_KEY)
  return text === null ? null : (JSON.parse(text) as { projects: Record<string, ProjectLayoutV2> })
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  resetDockV2ForTests()
})
afterEach(() => {
  vi.useRealTimers()
  resetDockV2ForTests()
  localStorage.clear()
})

it("writes to storage 300 ms after the last change, once for a burst, and not before", () => {
  writeProjectLayoutV2("p", { ...defaultLayoutV2(), rev: 1 })
  vi.advanceTimersByTime(DOCK_V2_WRITE_DELAY_MS - 1)
  expect(stored()).toBeNull()
  writeProjectLayoutV2("p", { ...defaultLayoutV2(), rev: 2 })
  vi.advanceTimersByTime(DOCK_V2_WRITE_DELAY_MS - 1)
  expect(stored()).toBeNull()
  vi.advanceTimersByTime(1)
  expect(stored()!.projects.p.rev).toBe(2)
})

it("a drag that never pauses is still saved within a second", () => {
  for (let t = 0; t < 1500; t += 100) {
    writeProjectLayoutV2("p", { ...defaultLayoutV2(), rev: t / 100 + 1 })
    vi.advanceTimersByTime(100)
    if (t >= DOCK_V2_WRITE_MAX_WAIT_MS) break
  }
  expect(stored()).not.toBeNull()
})

it("flush saves at once (the page is going away)", () => {
  writeProjectLayoutV2("p", { ...defaultLayoutV2(), rev: 1 })
  flushDockStoreV2()
  expect(stored()!.projects.p.rev).toBe(1)
})

it("a storage event from another window with a higher rev replaces the copy and is not written back; a lower one is ignored", () => {
  writeProjectLayoutV2("p", { ...defaultLayoutV2(), rev: 5 })
  flushDockStoreV2()
  const before = localStorage.getItem("local:" + DOCK_V2_STORAGE_KEY)

  const send = (rev: number, chatSide: "left" | "right") => {
    const next = JSON.stringify({ v: 2, projects: { p: { ...defaultLayoutV2(), chatSide, rev } } })
    window.dispatchEvent(new StorageEvent("storage", { key: "local:" + DOCK_V2_STORAGE_KEY, newValue: next, storageArea: localStorage }))
  }
  send(4, "right")
  expect(readDockStoreV2().projects.p.chatSide).toBe("left")
  send(9, "right")
  expect(readDockStoreV2().projects.p).toMatchObject({ chatSide: "right", rev: 9 })
  vi.advanceTimersByTime(2000)
  // nothing was written because of the event
  expect(localStorage.getItem("local:" + DOCK_V2_STORAGE_KEY)).toBe(before)
})

it("a storage event for another key or with garbage is ignored", () => {
  writeProjectLayoutV2("p", { ...defaultLayoutV2(), rev: 1 })
  window.dispatchEvent(new StorageEvent("storage", { key: "other", newValue: "{}", storageArea: localStorage }))
  window.dispatchEvent(new StorageEvent("storage", { key: "local:" + DOCK_V2_STORAGE_KEY, newValue: "{{", storageArea: localStorage }))
  expect(readDockStoreV2().projects.p.rev).toBe(1)
})

it("a damaged store is reported once and the store starts empty", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  writeProfileItem(DOCK_V2_STORAGE_KEY, "not json at all")
  resetDockV2ForTests()
  expect(readDockStoreV2()).toEqual({ v: 2, projects: {} })
  expect(takeDamagedFlag()).toBe(true)
  expect(takeDamagedFlag()).toBe(false)
})

it("a store from the future is not read and never overwritten, and no toast", () => {
  const text = JSON.stringify({ v: 3, projects: { p: {} } })
  writeProfileItem(DOCK_V2_STORAGE_KEY, text)
  resetDockV2ForTests()
  expect(readDockStoreV2().projects).toEqual({})
  expect(takeDamagedFlag()).toBe(false)
  writeProjectLayoutV2("p", { ...defaultLayoutV2(), rev: 1 })
  flushDockStoreV2()
  expect(readProfileItem(DOCK_V2_STORAGE_KEY)).toBe(text)
  // the in-memory layout still works
  expect(readDockStoreV2().projects.p.rev).toBe(1)
})

it("the layout of a project: default when nothing is stored (the old v1 arrangement is not carried over), its own v2 once written", () => {
  const store = createStore()
  expect(store.get(dockV2LayoutAtomFamily("fresh"))).toEqual(defaultLayoutV2())

  // The old dock: «Терминал» expanded in project p. Generation 3 starts from the default whatever v1 holds.
  store.set(dockDispatchAtom, { type: "toggleSection", section: "terminal", open: true, projectKey: "p", ctx: { hasWorktree: true } })
  const fromDefault = store.get(dockV2LayoutAtomFamily("p"))
  expect(fromDefault).toEqual(defaultLayoutV2())
  expect(fromDefault.tree).toMatchObject({ t: "g" })
  expect(fromDefault.rev).toBe(0)
  // reading never wrote v2
  expect(stored()).toBeNull()

  store.set(dockV2UpdateAtom, { projectKey: "p", update: (prev) => withChatSide(prev, "right") })
  expect(store.get(dockV2LayoutAtomFamily("p"))).toMatchObject({ chatSide: "right", rev: 1 })
  // an update that returns the same object writes nothing
  expect(store.set(dockV2UpdateAtom, { projectKey: "p", update: (prev) => prev })).toBe(false)
})

// ---------------------------------------------------------------------------------
// A store of an older generation: replaced by the default and written once, the hint raised once
// ---------------------------------------------------------------------------------

const HINT_KEY = "gora:dock:hint:v3"
const oldStore = () =>
  JSON.stringify({
    v: 2,
    projects: {
      p: { v: 2, tree: { t: "g", tabs: ["details", "files"] }, rails: [], parked: {}, chatSide: "right", rev: 4 },
      q: { v: 2, gen: 2, tree: { t: "g", tabs: ["tasks"] }, rails: [], parked: {}, chatSide: "left", rev: 1 },
    },
  })

it("an old-generation store is replaced by the default, saved once, and the hint is set to pending", () => {
  writeProfileItem(DOCK_V2_STORAGE_KEY, oldStore())
  expect(readProfileItem(HINT_KEY)).toBeNull()
  resetDockV2ForTests()

  const read = readDockStoreV2()
  expect(read.projects.p).toEqual({ ...defaultLayoutV2(), chatSide: "right", rev: 5 })
  expect(read.projects.q).toEqual({ ...defaultLayoutV2(), rev: 2 })
  expect(JSON.parse(readProfileItem(HINT_KEY)!)).toBe("pending")
  // The replacement is written (debounced), not the old text any more
  vi.advanceTimersByTime(DOCK_V2_WRITE_DELAY_MS)
  expect(stored()!.projects.p).toMatchObject({ gen: LAYOUT_GEN, chatSide: "right", rev: 5 })
  expect(stored()!.projects.q).toMatchObject({ gen: LAYOUT_GEN })
})

it("the hint is raised once: a second read of the replaced store, or a hint already shown, leaves it alone", () => {
  writeProfileItem(DOCK_V2_STORAGE_KEY, oldStore())
  resetDockV2ForTests()
  readDockStoreV2()
  vi.advanceTimersByTime(DOCK_V2_WRITE_DELAY_MS)
  // The owner dismisses it
  writeProfileItem(HINT_KEY, JSON.stringify("shown"))
  // Another start: the store is the current generation now, nothing to migrate and nothing to say
  resetDockV2ForTests()
  readDockStoreV2()
  expect(JSON.parse(readProfileItem(HINT_KEY)!)).toBe("shown")

  // An old store met again while the hint was already answered does not bring the hint back
  writeProfileItem(DOCK_V2_STORAGE_KEY, oldStore())
  resetDockV2ForTests()
  readDockStoreV2()
  expect(JSON.parse(readProfileItem(HINT_KEY)!)).toBe("shown")
})

it("a current-generation, empty or damaged store never raises the hint", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  resetDockV2ForTests()
  readDockStoreV2()
  writeProfileItem(DOCK_V2_STORAGE_KEY, JSON.stringify({ v: 2, projects: { p: defaultLayoutV2() } }))
  resetDockV2ForTests()
  readDockStoreV2()
  writeProfileItem(DOCK_V2_STORAGE_KEY, "not json")
  resetDockV2ForTests()
  readDockStoreV2()
  expect(readProfileItem(HINT_KEY)).toBeNull()
  vi.advanceTimersByTime(DOCK_V2_WRITE_DELAY_MS)
})

it("a store from the future is not replaced and raises no hint", () => {
  const text = JSON.stringify({ v: 3, projects: { p: { v: 2 } } })
  writeProfileItem(DOCK_V2_STORAGE_KEY, text)
  resetDockV2ForTests()
  readDockStoreV2()
  vi.advanceTimersByTime(DOCK_V2_WRITE_DELAY_MS)
  expect(readProfileItem(HINT_KEY)).toBeNull()
  expect(readProfileItem(DOCK_V2_STORAGE_KEY)).toBe(text)
})

it("the v1 key is never written by v2", () => {
  const before = localStorage.getItem("local:gora:dock:v1")
  const store = createStore()
  store.set(dockV2UpdateAtom, { projectKey: "p", update: (prev) => withChatSide(prev, "right") })
  flushDockStoreV2()
  expect(localStorage.getItem("local:gora:dock:v1")).toBe(before)
})

// ---------------------------------------------------------------------------------
// The v1 model answers «is it on screen» through the engine's report
// ---------------------------------------------------------------------------------

it("with the engine's report, a tab is on screen when the engine says so and the dock is open", () => {
  const open = dockReducer(defaultDockState(), { type: "open", tab: "files" }, { hasWorktree: true })
  const ctx = { hasWorktree: true, v2Shown: ["files", "tasks"] as const }
  expect(isTabShown(open, "files", ctx)).toBe(true)
  expect(isTabShown(open, "tasks", ctx)).toBe(true)
  expect(isTabShown(open, "changes", ctx)).toBe(false)
  // a closed dock shows nothing, whatever the engine last reported
  expect(isTabShown(dockReducer(defaultDockState(), { type: "close", dock: "right" }, ctx), "files", ctx)).toBe(false)
})

it("with the engine's report, the key of a tab that is on screen hides the whole dock, even for a former section", () => {
  const open = dockReducer(defaultDockState(), { type: "open", tab: "terminal" }, { hasWorktree: true })
  const ctx = { hasWorktree: true, v2Shown: ["terminal"] as const }
  const next = dockReducer(open, { type: "toggle", tab: "terminal" }, ctx)
  expect(next.layout.right.open).toBe(false)
})

it("dispatching open once the engine has reported asks the engine to bring the tab forward, and a toggle of a shown tab does not", () => {
  const store = createStore()
  // The engine of the project is mounted: it has reported (nothing on screen yet)
  store.set(dockV2ShownWriteAtom, { projectKey: "p", tabs: [] })
  const cmd = { projectKey: "p", ctx: { hasWorktree: true } }
  const first = store.set(dockDispatchAtom, { type: "open", tab: "files", ...cmd })
  expect(first.shown).toBe(true)
  expect(store.get(dockV2ActivateAtom)).toMatchObject({ projectKey: "p", tab: "files" })
  const nonce = store.get(dockV2ActivateAtom)!.nonce

  // The engine reports the tab on screen: the next toggle hides the dock and asks for nothing
  store.set(dockV2ShownWriteAtom, { projectKey: "p", tabs: ["files"] })
  expect(store.get(dockV2ShownAtom).p).toEqual(["files"])
  const second = store.set(dockDispatchAtom, { type: "toggle", tab: "files", ...cmd })
  expect(second.shown).toBe(false)
  expect(store.get(dockV2ActivateAtom)!.nonce).toBe(nonce)
})

it("before the engine has reported the model's own view stands in (nothing is asked of an engine)", () => {
  const store = createStore()
  const result = store.set(dockDispatchAtom, { type: "open", tab: "files", projectKey: "p", ctx: { hasWorktree: true } })
  expect(result.shown).toBe(true)
  expect(store.get(dockV2ActivateAtom)).toBeNull()
})
