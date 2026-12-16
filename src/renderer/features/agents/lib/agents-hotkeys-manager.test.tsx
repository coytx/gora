// @vitest-environment jsdom
import { Provider } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../contexts/WindowContext", () => ({ getWindowId: () => "main" }))
// The tab bodies talk to trpc; the hotkeys only need chat-docks' atoms and pure helpers
vi.mock("../../dock/tabs", () => ({ DockTabContent: () => null }))

import { getResolvedHotkey, type CustomHotkeysConfig } from "../../../lib/hotkeys"
import { appStore } from "../../../lib/jotai-store"
import { desktopViewAtom, rootViewAtom } from "../atoms"
import { dockDispatchAtom, dockScopeAtom, dockStateAtomFamily } from "../../dock/dock-atoms"
import { chatMinFor, fitLayout, isTabShown, resolveDock } from "../../dock/dock-model"
import { chatDockFitAtom } from "../main/chat-docks"
import {
  dockKeyAllowed,
  isScreenLevelTarget,
  matchDockShortcut,
  matchesHotkey,
  screenEscapeAction,
  useAgentsHotkeys,
} from "./agents-hotkeys-manager"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CTX = { hasWorktree: true }
let projectSeq = 0
let projectKey = "p0"

const state = () => appStore.get(dockStateAtomFamily(projectKey))
const layout = () => state().layout
const shown = (tab: Parameters<typeof isTabShown>[1]) => isTabShown(state(), tab, CTX)

/** A chat on screen: its scope and the fit its row reported. */
function putChatOnScreen() {
  appStore.set(dockScopeAtom, { projectKey, chatId: "chat-a", ctx: CTX })
  const view = resolveDock(state(), CTX)
  appStore.set(chatDockFitAtom, fitLayout(1400, 900, chatMinFor(1), view))
}

let harnessRenders = 0

function Harness({ config }: { config?: CustomHotkeysConfig }) {
  harnessRenders++
  useAgentsHotkeys({ selectedChatId: "chat-a", customHotkeysConfig: config })
  return null
}

let root: Root | null = null
let host: HTMLDivElement

async function mount(config?: CustomHotkeysConfig) {
  await act(async () => {
    root = createRoot(host)
    root.render(
      <Provider store={appStore}>
        <Harness config={config} />
      </Provider>,
    )
  })
}

interface KeyInit {
  key: string
  code: string
  meta?: boolean
  alt?: boolean
  shift?: boolean
}

function press(target: EventTarget, { key, code, meta = false, alt = false, shift = false }: KeyInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    code,
    metaKey: meta,
    altKey: alt,
    shiftKey: shift,
    bubbles: true,
    cancelable: true,
  })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

const CMD_J: KeyInit = { key: "j", code: "KeyJ", meta: true }
/** ⌘⌥2 on a Mac: ⌥ turns the digit into another character */
const CMD_OPT_2: KeyInit = { key: "™", code: "Digit2", meta: true, alt: true }
const OPT_4: KeyInit = { key: "¢", code: "Digit4", alt: true }
const CMD_SHIFT_ENTER: KeyInit = { key: "Enter", code: "Enter", meta: true, shift: true }
const CMD_SHIFT_BACKSLASH: KeyInit = { key: "|", code: "Backslash", meta: true, shift: true }
const ESC: KeyInit = { key: "Escape", code: "Escape" }

function add<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, parent: HTMLElement = document.body) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  parent.appendChild(el)
  return el
}

beforeEach(() => {
  localStorage.clear()
  projectKey = `p${++projectSeq}`
  appStore.set(rootViewAtom, "workspace")
  appStore.set(desktopViewAtom, null)
  putChatOnScreen()
  host = add("div")
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.innerHTML = ""
  appStore.set(chatDockFitAtom, null)
})

describe("pure helpers", () => {
  it("matches digits by their physical key, so ⌥ does not hide them", () => {
    const e = new KeyboardEvent("keydown", { key: "¡", code: "Digit1", metaKey: true, altKey: true })
    expect(matchesHotkey(e, "cmd+opt+1")).toBe(true)
    expect(matchesHotkey(e, "opt+1")).toBe(false)
    expect(matchesHotkey(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", metaKey: true, shiftKey: true }), "cmd+shift+enter")).toBe(true)
  })

  it("reads the dock keys through the registry, custom bindings first", () => {
    const e = new KeyboardEvent("keydown", { key: "™", code: "Digit2", metaKey: true, altKey: true })
    expect(matchDockShortcut(e, (id) => getResolvedHotkey(id, { version: 1, bindings: {} }))).toBe("open-diff")
    // Remapped away: ⌘⌥2 is free again
    expect(matchDockShortcut(e, (id) => getResolvedHotkey(id, { version: 1, bindings: { "open-diff": "cmd+opt+9" } }))).toBeNull()
  })

  it("dock keys work in fields, the terminal and Monaco, never in CodeMirror", () => {
    const cm = add("div", { class: "cm-editor" })
    const cmContent = add("div", { contenteditable: "true" }, cm)
    const textarea = add("textarea")
    const plain = add("button")
    expect(dockKeyAllowed("toggle-terminal", textarea)).toBe(true)
    expect(dockKeyAllowed("dock-files", textarea)).toBe(true)
    expect(dockKeyAllowed("dock-files", plain)).toBe(true)
    expect(dockKeyAllowed("toggle-terminal", cmContent)).toBe(false)
  })

  it("screen-level Esc: un-maximize, then show the chat, otherwise leave it to the chat", () => {
    expect(screenEscapeAction({ rightMaximized: true, columnHidden: true })).toBe("unmaximize")
    expect(screenEscapeAction({ rightMaximized: false, columnHidden: true })).toBe("showChat")
    expect(screenEscapeAction({ rightMaximized: false, columnHidden: false })).toBeNull()
  })

  it("the page and the headers are screen level, a dock and the chat are not", () => {
    const header = add("header")
    const headerButton = add("button", {}, header)
    const dock = add("div", { "data-right-dock": "" })
    const dockHeader = add("header", {}, dock)
    const chat = add("div", { "data-dock-chat": "" })
    expect(isScreenLevelTarget(document.body)).toBe(true)
    expect(isScreenLevelTarget(headerButton)).toBe(true)
    expect(isScreenLevelTarget(dockHeader)).toBe(false)
    expect(isScreenLevelTarget(chat)).toBe(false)
  })
})

describe("dock keys", () => {
  it("⌘J toggles the «Терминал» section from the chat input, the terminal and Monaco", async () => {
    await mount()
    const input = add("div", { contenteditable: "true" })
    press(input, CMD_J)
    expect(layout().sections.terminal.open).toBe(true)

    const xterm = add("div", { class: "xterm" })
    const xtermTextarea = add("textarea", { class: "xterm-helper-textarea" }, xterm)
    const event = press(xtermTextarea, CMD_J)
    expect(event.defaultPrevented).toBe(true)
    expect(layout().sections.terminal.open).toBe(false)

    const monaco = add("div", { class: "monaco-editor" })
    press(add("textarea", {}, monaco), CMD_J)
    expect(layout().sections.terminal.open).toBe(true)
  })

  it("never intercepts inside CodeMirror", async () => {
    await mount()
    const cm = add("div", { class: "cm-editor" })
    const content = add("div", { contenteditable: "true" }, cm)
    const event = press(content, CMD_J)
    expect(event.defaultPrevented).toBe(false)
    expect(layout().sections.terminal.open).toBe(false)
  })

  it("follows a remapped key", async () => {
    await mount({ version: 1, bindings: { "toggle-terminal": "cmd+shift+j" } })
    press(document.body, CMD_J)
    expect(layout().sections.terminal.open).toBe(false)
    press(document.body, { ...CMD_J, key: "J", shift: true })
    expect(layout().sections.terminal.open).toBe(true)
  })

  it("⌘⇧\\ toggles the right dock, also from a text field", async () => {
    await mount()
    // the dock starts open (the session panel): the key closes it, from a text field too, and brings it back
    expect(layout().right.open).toBe(true)
    press(add("textarea"), CMD_SHIFT_BACKSLASH)
    expect(layout().right.open).toBe(false)
    press(document.body, CMD_SHIFT_BACKSLASH)
    expect(layout().right.open).toBe(true)
  })

  it("⌘⌥2 shows «Изменения», again hides the dock (rule 4); ⌘D is not a dock key", async () => {
    await mount()
    press(add("textarea"), CMD_OPT_2)
    expect(shown("changes")).toBe(true)
    press(document.body, CMD_OPT_2)
    expect(layout().right.open).toBe(false)
    const cmdD = press(document.body, { key: "d", code: "KeyD", meta: true })
    expect(cmdD.defaultPrevented).toBe(false)
    expect(layout().right.open).toBe(false)
  })

  it("⌥ + digit is no dock key any more: it types its character", async () => {
    await mount()
    const event = press(document.body, OPT_4)
    expect(event.defaultPrevented).toBe(false)
    expect(shown("tasks")).toBe(false)
  })

  it("⌘⇧↩ maximizes the open dock and brings it back", async () => {
    await mount()
    press(document.body, CMD_OPT_2)
    press(document.body, CMD_SHIFT_ENTER)
    expect(state().maximized).toBe("right")
    press(document.body, CMD_SHIFT_ENTER)
    expect(state().maximized).toBeNull()
  })

  it("does nothing without a chat on screen or over Settings", async () => {
    await mount()
    act(() => appStore.set(chatDockFitAtom, null))
    press(document.body, CMD_J)
    expect(layout().sections.terminal.open).toBe(false)
    act(() => putChatOnScreen())
    act(() => appStore.set(desktopViewAtom, "settings"))
    press(document.body, CMD_OPT_2)
    expect(shown("changes")).toBe(false)
  })
})

describe("re-renders", () => {
  it("a new fit of the row (a resize frame) does not re-render the layout; a chat leaving the screen does", async () => {
    await mount()
    const before = harnessRenders
    const view = resolveDock(state(), CTX)
    act(() => appStore.set(chatDockFitAtom, fitLayout(1300, 880, chatMinFor(1), view)))
    act(() => appStore.set(chatDockFitAtom, fitLayout(1250, 870, chatMinFor(1), view)))
    expect(harnessRenders).toBe(before)
    act(() => appStore.set(chatDockFitAtom, null))
    expect(harnessRenders).toBeGreaterThan(before)
  })
})

describe("Esc on the page (rule 12)", () => {
  it("brings a maximized dock back before anything else sees the key", async () => {
    await mount()
    press(document.body, CMD_OPT_2)
    press(document.body, CMD_SHIFT_ENTER)
    expect(state().maximized).toBe("right")
    act(() => putChatOnScreen())
    const bubbled = vi.fn()
    window.addEventListener("keydown", bubbled)
    const event = press(document.body, ESC)
    window.removeEventListener("keydown", bubbled)
    expect(state().maximized).toBeNull()
    expect(event.defaultPrevented).toBe(true)
    // The chat's stream stop listens in the bubble phase on window: it never gets this Esc
    expect(bubbled).not.toHaveBeenCalled()
    expect(layout().right.open).toBe(true)
  })

  it("leaves Esc alone when nothing is maximized, and inside a dock", async () => {
    await mount()
    expect(press(document.body, ESC).defaultPrevented).toBe(false)
    press(document.body, CMD_OPT_2)
    press(document.body, CMD_SHIFT_ENTER)
    act(() => putChatOnScreen())
    const dock = add("div", { "data-right-dock": "" })
    const inDock = press(add("button", {}, dock), ESC)
    expect(inDock.defaultPrevented).toBe(false)
    expect(state().maximized).toBe("right")
    // «Превью» is laid over the right dock from the row's layer: the dock's own Esc handles it, not the page
    const overlay = add("div", { "data-right-dock-overlay": "" })
    const header = add("header", {}, overlay)
    expect(isScreenLevelTarget(add("button", {}, header))).toBe(false)
  })

  it("reads the row's fit at the moment of the key, not the one it had when it subscribed", async () => {
    await mount()
    press(document.body, CMD_OPT_2)
    press(document.body, CMD_SHIFT_ENTER)
    expect(state().maximized).toBe("right")
    // A narrower row after the maximize: the handler still sees a fit and brings the dock back
    act(() => appStore.set(chatDockFitAtom, fitLayout(1200, 860, chatMinFor(1), resolveDock(state(), CTX))))
    expect(press(document.body, ESC).defaultPrevented).toBe(true)
    expect(state().maximized).toBeNull()
  })
})

const keyEvent = (init: KeyboardEventInit & { code?: string }) => new KeyboardEvent("keydown", init)

describe("cmd hotkeys off the Mac", () => {
  it("fire on Ctrl on Windows and Linux", () => {
    for (const platform of ["win32", "linux"]) {
      expect(matchesHotkey(keyEvent({ key: "f", code: "KeyF", ctrlKey: true }), "cmd+f", platform)).toBe(true)
      expect(matchesHotkey(keyEvent({ key: "j", code: "KeyJ", ctrlKey: true }), "cmd+j", platform)).toBe(true)
      expect(matchesHotkey(keyEvent({ key: "\\", code: "Backslash", ctrlKey: true }), "cmd+\\", platform)).toBe(true)
      expect(matchesHotkey(keyEvent({ key: "K", code: "KeyK", ctrlKey: true, shiftKey: true }), "cmd+shift+k", platform)).toBe(true)
      expect(matchesHotkey(keyEvent({ key: ",", code: "Comma", ctrlKey: true }), "cmd+,", platform)).toBe(true)
    }
  })

  it("do not fire on the Windows key (meta) or without the modifier", () => {
    expect(matchesHotkey(keyEvent({ key: "f", code: "KeyF", metaKey: true }), "cmd+f", "linux")).toBe(false)
    expect(matchesHotkey(keyEvent({ key: "f", code: "KeyF" }), "cmd+f", "win32")).toBe(false)
    expect(matchesHotkey(keyEvent({ key: "f", code: "KeyF", ctrlKey: true, shiftKey: true }), "cmd+f", "win32")).toBe(false)
  })

  it("keep explicit ctrl, alt and shift as they are", () => {
    expect(matchesHotkey(keyEvent({ key: "Tab", code: "Tab", ctrlKey: true }), "ctrl+tab", "linux")).toBe(true)
    expect(matchesHotkey(keyEvent({ key: "Tab", code: "Tab", ctrlKey: true, altKey: true }), "opt+ctrl+tab", "linux")).toBe(true)
    expect(matchesHotkey(keyEvent({ key: "e", code: "KeyE", ctrlKey: true, altKey: true }), "opt+cmd+e", "win32")).toBe(true)
  })

  it("stay ⌘ on the Mac, and on an unknown platform", () => {
    expect(matchesHotkey(keyEvent({ key: "f", code: "KeyF", metaKey: true }), "cmd+f", "darwin")).toBe(true)
    expect(matchesHotkey(keyEvent({ key: "f", code: "KeyF", ctrlKey: true }), "cmd+f", "darwin")).toBe(false)
    expect(matchesHotkey(keyEvent({ key: "f", code: "KeyF", metaKey: true }), "cmd+f", undefined)).toBe(true)
  })
})
