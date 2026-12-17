// @vitest-environment jsdom
import { createStore, Provider } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../contexts/WindowContext", () => ({ getWindowId: () => "main" }))
// The tab bodies talk to trpc; here only where they are mounted matters
const bodyMounts: Record<string, number> = {}
vi.mock("../../dock/tabs", async () => {
  const { useEffect } = await import("react")
  return {
    DockTabContent: ({ tab, visible }: { tab: string; visible: boolean }) => {
      useEffect(() => {
        bodyMounts[tab] = (bodyMounts[tab] ?? 0) + 1
      }, [tab])
      return <div data-testid={`body-${tab}`} data-visible={String(visible)} />
    },
    BackgroundTasksActions: () => <button data-testid="stop-all">stop all</button>,
    TerminalSectionActions: () => <button data-testid="new-terminal">+</button>,
    useTerminalCount: () => 1,
  }
})

import { TooltipProvider } from "../../../components/ui/tooltip"
import { customHotkeysAtom } from "../../../lib/atoms"
import { dockHintAtom } from "../../dock/dock-atoms"
import { TAB_ORDER, applicableTabs, defaultLayoutV2, group, reconcileTabs, split, treeTabs } from "../../dock/dock-layout-v2"
import { dockV2UpdateAtom, resetDockV2ForTests } from "../../dock/dock-v2-atoms"
import { chatMinFor, defaultDockState, fitLayout, resolveDock, type DockView } from "../../dock/dock-model"
import type { DockTabContext } from "../../dock/tabs"
import {
  ChatDocks,
  DOCK_HOTKEYS,
  DOCK_KEYS_BOUND,
  DOCK_TAB_HOTKEYS,
  OWN_ESCAPE,
  closedDockView,
  dockEscapeAction,
  dockHotkeysFor,
  dockRowLayout,
  dockTabItems,
  hiddenLayerStyle,
  hubFileAbsolutePath,
  hasNewRunningItem,
  isNewPlan,
  useChatDock,
  useDockActivityDots,
  type ChatDock,
} from "./chat-docks"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let root: Root | null = null
beforeEach(() => {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = NoopResizeObserver
  localStorage.clear()
  resetDockV2ForTests()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
  localStorage.clear()
})

const WIDE_VIEW = (over: (v: DockView) => DockView = (v) => v) =>
  over(resolveDock(defaultDockState(), { hasWorktree: true }))

describe("pure helpers", () => {
  it("dockTabItems names the tabs, shows counts above zero, dots and the ⌘⌥ digits", () => {
    const items = dockTabItems(["details", "changes", "tasks"], { counts: { changes: 7, tasks: 0 }, dots: { tasks: true } })
    // The label is short («Задачи»); the full name is the title (tooltip, «+», the overflow menu)
    expect(items.map((t) => t.label)).toEqual(["Сессия", "Изменения", "Задачи"])
    expect(items.map((t) => t.title)).toEqual([undefined, undefined, "Фоновые задачи"])
    expect(items.map((t) => t.description)).toEqual([
      "Среда, контекст и коннекторы чата",
      "Что изменилось в рабочей копии",
      "Фоновая работа агентов и процессов",
    ])
    expect(items[1].count).toBe(7)
    expect(items[2].count).toBeUndefined()
    expect(items[2].dot).toBe(true)
    // The ⌘⌥ digits are promised only once they are bound (the registry writes them)
    expect(items[0].hotkey).toBe(DOCK_KEYS_BOUND ? "⌘⌥1" : undefined)
    expect(items[2].hotkey).toBe(DOCK_KEYS_BOUND ? "⌘⌥4" : undefined)
    expect(dockTabItems(["terminal"])[0].hotkey).toBe("⌘J")
  })

  it("the tooltips write the registry's default keys (section 4; ⌘D stays the Hub's)", () => {
    expect(DOCK_KEYS_BOUND).toBe(true)
    expect(DOCK_TAB_HOTKEYS).toMatchObject({
      details: "⌘⌥1",
      changes: "⌘⌥2",
      files: "⌘⌥3",
      tasks: "⌘⌥4",
      preview: "⌘⌥5",
      plan: "⌘⌥6",
      terminal: "⌘J",
    })
    expect(DOCK_HOTKEYS).toEqual({ maximize: "⌘⇧↵", right: "⌘⇧\\" })
  })

  it("dockHotkeysFor writes the owner's own bindings, not the defaults", () => {
    const keys = dockHotkeysFor({
      version: 1,
      bindings: { "open-diff": "cmd+shift+d", "toggle-details": "cmd+b", "dock-maximize": "cmd+m", "toggle-terminal": null },
    })
    expect(keys.tabs.changes).toBe("⌘⇧D")
    expect(keys.tabs.files).toBe("⌘⌥3")
    expect(keys.right).toBe("⌘B")
    expect(keys.maximize).toBe("⌘M")
    // An unbound key promises nothing
    expect(keys.tabs.terminal).toBe("")
    expect(dockTabItems(["changes", "terminal"], {}, keys.tabs).map((t) => t.hotkey)).toEqual(["⌘⇧D", undefined])
    expect(dockHotkeysFor()).toEqual({ tabs: DOCK_TAB_HOTKEYS, ...DOCK_HOTKEYS })
  })

  it("only the terminal keeps its own Esc; the editors give it back unless they used it (rule 12)", () => {
    expect(OWN_ESCAPE).toBe(".xterm")
  })

  it("no tooltip promises a key that is not bound yet", () => {
    if (DOCK_KEYS_BOUND) return
    expect(DOCK_TAB_HOTKEYS.changes).toBeUndefined()
    expect(DOCK_HOTKEYS.maximize).toBeUndefined()
    expect(DOCK_TAB_HOTKEYS.terminal).toBe("⌘J")
  })

  it("dockEscapeAction: un-maximize first, then the chat side, then the input; the terminal keeps its Esc", () => {
    const base = { inDock: true, inOwnEscape: false, maximized: false, chatOutOfSight: false }
    expect(dockEscapeAction({ ...base, inDock: false })).toBeNull()
    // A peeked rail is the top layer: it closes first, whatever else is true
    expect(dockEscapeAction({ ...base, maximized: true, peekOpen: true })).toBe("closePeek")
    expect(dockEscapeAction({ ...base, inOwnEscape: true, peekOpen: true })).toBeNull()
    expect(dockEscapeAction({ ...base, inOwnEscape: true, maximized: true })).toBeNull()
    expect(dockEscapeAction({ ...base, maximized: true, chatOutOfSight: true })).toBe("unmaximize")
    expect(dockEscapeAction({ ...base, chatOutOfSight: true })).toBe("showChat")
    expect(dockEscapeAction(base)).toBe("focusInput")
  })

  it("hubFileAbsolutePath: absolute as is, relative under the project folder", () => {
    expect(hubFileAbsolutePath("/a/b.ts", "/p")).toBe("/a/b.ts")
    expect(hubFileAbsolutePath("src/b.ts", "/p/")).toBe("/p/src/b.ts")
    expect(hubFileAbsolutePath("./src/b.ts", "/p")).toBe("/p/src/b.ts")
    expect(hubFileAbsolutePath("src/b.ts", null)).toBeNull()
  })

  it("hiddenLayerStyle pins a hidden part at its last size, never the whole row", () => {
    expect(hiddenLayerStyle(false, { width: 660, height: 800 })).toBeUndefined()
    expect(hiddenLayerStyle(true, { width: 660, height: 800 })).toEqual({ width: 660, height: 800 })
    expect(hiddenLayerStyle(true, { width: 0, height: 0 })).toEqual({ right: 0, bottom: 0 })
  })

  it("closedDockView keeps sizes and tabs but closes everything", () => {
    const view = WIDE_VIEW((v) => ({ ...v, maximized: "right", right: { ...v.right, open: true } }))
    const closed = closedDockView(view)
    expect(closed.right.open).toBe(false)
    expect(closed.right.sections).toEqual(view.right.sections)
    expect(closed.maximized).toBeNull()
    expect(closed.right.width).toBe(view.right.width)
  })

  it("dockRowLayout: a maximized right dock hides the chat column", () => {
    const right = WIDE_VIEW((v) => ({ ...v, maximized: "right", right: { ...v.right, open: true } }))
    const r = dockRowLayout(right, fitLayout(1100, 800, 400, right))
    expect(r.columnHidden).toBe(true)
    expect(r.rightMaximized).toBe(true)
  })

  it("dockRowLayout: level C shows one side, the other keeps its place invisible", () => {
    const open = WIDE_VIEW((v) => ({ ...v, right: { ...v.right, open: true } }))
    const chatSide = { ...open, narrowSide: "chat" as const }
    const fitC = fitLayout(600, 800, 400, chatSide)
    expect(fitC.level).toBe("C")
    const c = dockRowLayout(chatSide, fitC)
    expect(c.rightSuspended).toBe(true)
    expect(c.columnHidden).toBe(false)

    const dockSide = { ...open, narrowSide: "dock" as const }
    const d = dockRowLayout(dockSide, fitLayout(600, 800, 400, dockSide))
    expect(d.columnHidden).toBe(true)
    expect(d.rightSuspended).toBe(false)
    expect(d.rightWidth).toBe(600)
  })

  it("dockRowLayout: the drawn width is the clamped one, the drag stops at R − chatMin", () => {
    const view = WIDE_VIEW((v) => ({ ...v, right: { ...v.right, open: true, width: 880 } }))
    const r = dockRowLayout(view, fitLayout(1100, 800, 400, view))
    expect(r.rightWidth).toBe(700)
    expect(r.rightMaxWidth).toBe(700)
    // The saved width is untouched
    expect(view.right.width).toBe(880)
  })

  it("dockRowLayout: chatMin per split pane narrows the dock, or goes to level C, instead of squeezing the panes", () => {
    const view = WIDE_VIEW((v) => ({ ...v, right: { ...v.right, open: true, width: 600 } }))
    const two = fitLayout(1100, 800, chatMinFor(2), view)
    expect(dockRowLayout(view, two).rightWidth).toBe(500)
    expect(two.chat.w).toBe(600)
    // Three panes need 900 + 320: one side at a time
    const three = fitLayout(1100, 800, chatMinFor(3), { ...view, narrowSide: "chat" })
    expect(three.level).toBe("C")
    expect(three.chat.w).toBe(1100)
  })

  it("hasNewRunningItem lights only for an id not seen before, never on the first look", () => {
    expect(hasNewRunningItem(null, ["a"])).toBe(false)
    expect(hasNewRunningItem(new Set(["a"]), ["a"])).toBe(false)
    expect(hasNewRunningItem(new Set(["a"]), [])).toBe(false)
    expect(hasNewRunningItem(new Set(["a"]), ["a", "b"])).toBe(true)
  })

  it("isNewPlan: a plan that appears in the same sub-chat, not a sub-chat switch", () => {
    expect(isNewPlan(null, { subChatId: "s", planPath: "/p.md" })).toBe(false)
    expect(isNewPlan({ subChatId: "s", planPath: null }, { subChatId: "s", planPath: "/p.md" })).toBe(true)
    expect(isNewPlan({ subChatId: "s", planPath: "/p.md" }, { subChatId: "s", planPath: "/p.md" })).toBe(false)
    expect(isNewPlan({ subChatId: "a", planPath: null }, { subChatId: "b", planPath: "/p.md" })).toBe(false)
    expect(isNewPlan({ subChatId: "s", planPath: "/p.md" }, { subChatId: "s", planPath: null })).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------------------------

const CTX: DockTabContext = {
  chatId: "c1",
  worktreePath: "/w",
  activeSubChatId: "s1",
  planPath: null,
  mode: "agent",
  terminalScopeKey: "ws:c1",
}

interface HarnessProps {
  hub?: boolean
  ready?: boolean
  panes?: number
  running?: string[]
  planPath?: string | null
  onDock: (dock: ChatDock) => void
}

function Harness({ hub = false, ready = true, panes = 1, running = [], planPath = null, onDock }: HarnessProps) {
  const chatDock = useChatDock({ projectId: "p1", chatId: "c1", hub, hasWorktree: !hub, hasPlan: !!planPath, ready })
  onDock(chatDock)
  useDockActivityDots({ dock: chatDock.dock, enabled: true, chatId: "c1", runningIds: running, subChatId: "s1", planPath })
  return (
    <ChatDocks chatDock={chatDock} visible panes={panes} tabContext={hub ? { ...CTX, worktreePath: null } : CTX}>
      <div data-testid="chat">
        chat
        <div data-testid="composer" contentEditable suppressContentEditableWarning tabIndex={0} />
      </div>
    </ChatDocks>
  )
}

async function mount(props: Omit<HarnessProps, "onDock">, store = createStore()) {
  const out: { dock?: ChatDock } = {}
  root ??= createRoot(document.body.appendChild(document.createElement("div")))
  const render = async (next: Omit<HarnessProps, "onDock">) =>
    act(async () =>
      root!.render(
        <Provider store={store}>
          <TooltipProvider>
            <Harness {...next} onDock={(d) => (out.dock = d)} />
          </TooltipProvider>
        </Provider>,
      ),
    )
  await render(props)
  return { out, store, render }
}

const q = (sel: string) => document.querySelector(sel) as HTMLElement | null

describe("ChatDocks", () => {
  it("the dock is the engine beside the chat; the chat column holds only the chat", async () => {
    const { out, store } = await mount({})
    // Two groups (the default is one group, which shows one tab): files on top, the terminal under it
    const tree = split("col", [{ n: group(["preview", "files"], "files"), size: 7 }, { n: group(["terminal", "tasks"], "terminal"), size: 3 }])
    await act(async () =>
      void store.set(dockV2UpdateAtom, {
        projectKey: "p1",
        update: (prev) => reconcileTabs({ ...defaultLayoutV2(), tree, closed: TAB_ORDER.filter((t) => !treeTabs(tree).includes(t)), rev: prev.rev + 1 }, applicableTabs({ hasWorktree: true })),
      }),
    )
    await act(async () => {
      // the terminal group is already on screen (the dock starts open): only «Файлы» is brought forward
      out.dock!.dock.openPanel("files")
    })
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))))
    const column = q("[data-dock-chat-column]")!
    const right = q("[data-right-dock]")!
    expect(q("[data-bottom-dock]")).toBeNull()
    expect(column.contains(right)).toBe(false)
    expect(right.getAttribute("data-open")).toBe("true")
    expect(right.querySelector("[data-dock-engine]")).not.toBeNull()
    expect(q('[data-testid="body-files"]')!.dataset.visible).toBe("true")
    expect(q('[data-testid="body-terminal"]')!.dataset.visible).toBe("true")
  })

  it("the terminal key with the dock closed opens it on the terminal; the key again hides the dock", async () => {
    const { out, store } = await mount({})
    const { dockDispatchAtom } = await import("../../dock/dock-atoms")
    await act(async () => void store.set(dockDispatchAtom, { type: "toggle", tab: "terminal" }))
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))))
    expect(q("[data-right-dock]")!.getAttribute("data-open")).toBe("true")
    expect(out.dock!.dock.isShown("terminal")).toBe(true)
    await act(async () => void store.set(dockDispatchAtom, { type: "toggle", tab: "terminal" }))
    expect(q("[data-right-dock]")!.getAttribute("data-open")).toBe("false")
    // Hidden, not unmounted: the xterm keeps its scrollback
    expect(q('[data-testid="body-terminal"]')).not.toBeNull()
  })

  it("keeps the docks closed until the chat has loaded", async () => {
    const store = createStore()
    const { out, render } = await mount({ ready: false }, store)
    await act(async () => {
      out.dock!.dock.openPanel("details")
    })
    expect(q("[data-right-dock]")!.getAttribute("data-open")).toBe("false")
    await render({ ready: true })
    expect(q("[data-right-dock]")!.getAttribute("data-open")).toBe("true")
  })

  it("Hub: the dock holds the session panel and «Фоновые задачи», with «Остановить все» in the tasks header", async () => {
    const { out } = await mount({ hub: true })
    await act(async () => {
      out.dock!.dock.openPanel("tasks")
    })
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))))
    const right = q("[data-right-dock]")!
    expect(right.getAttribute("data-open")).toBe("true")
    expect(Array.from(right.querySelectorAll("[data-dock-tab]")).map((el) => el.getAttribute("data-dock-tab"))).toEqual(["details", "tasks"])
    expect(right.querySelector("[data-testid=stop-all]")).not.toBeNull()
    expect(q('[data-testid="body-tasks"]')).not.toBeNull()
  })

  it("maximizing the right dock hides the chat column without unmounting it", async () => {
    const { out } = await mount({})
    await act(async () => {
      out.dock!.dock.openPanel("details")
      out.dock!.dock.maximize("right")
    })
    const column = q("[data-dock-chat-column]")!
    expect(column.className).toContain("invisible")
    expect(q('[data-testid="chat"]')).not.toBeNull()
    expect(q("[data-right-dock]")!.getAttribute("data-maximized")).toBe("true")
    await act(async () => {
      out.dock!.dock.maximize(null)
    })
    expect(q("[data-dock-chat-column]")!.className).not.toContain("invisible")
  })

  it("a new running background item lights «Фоновые задачи», the first look does not", async () => {
    const { out, render } = await mount({ running: ["run:a"] })
    expect(out.dock!.dock.dots.tasks).toBeUndefined()
    await render({ running: ["run:a", "run:b"] })
    expect(out.dock!.dock.dots.tasks).toBe(true)
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))))
    // Nothing was brought forward by itself (the dock itself is open by default)
    expect(out.dock!.dock.isShown("tasks")).toBe(false)
    await act(async () => {
      out.dock!.dock.openPanel("tasks")
    })
    expect(out.dock!.dock.dots.tasks).toBeUndefined()
  })

  it("a new plan lights «План» without opening it", async () => {
    const { out, render } = await mount({ planPath: null })
    await render({ planPath: "/w/.claude/plans/a.md" })
    expect(out.dock!.dock.dots.plan).toBe(true)
    expect(out.dock!.dock.isShown("plan")).toBe(false)
  })

  it("Esc in a dock: un-maximizes first, then returns the focus to the input, and never reaches the window", async () => {
    const { out } = await mount({})
    await act(async () => {
      out.dock!.dock.openPanel("details")
      out.dock!.dock.maximize("right")
    })
    const windowEsc = vi.fn()
    window.addEventListener("keydown", windowEsc)
    const panel = q('[data-testid="body-details"]')!
    const press = (el: Element) =>
      act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })))
    await press(panel)
    expect(out.dock!.dock.view.maximized).toBeNull()
    expect(document.activeElement?.getAttribute("data-testid")).not.toBe("composer")
    await press(panel)
    expect(document.activeElement?.getAttribute("data-testid")).toBe("composer")
    // The dock stays open: Esc closes nothing
    expect(out.dock!.dock.view.right.open).toBe(true)
    expect(windowEsc).not.toHaveBeenCalled()
    // Esc in the chat is the chat's (the stream stop listens on the window)
    await press(q('[data-testid="composer"]')!)
    expect(windowEsc).toHaveBeenCalledTimes(1)
    window.removeEventListener("keydown", windowEsc)
  })

  it("the one-time hint is one line with no keys in it (they are the owner's own, the line does not promise any)", async () => {
    const store = createStore()
    store.set(customHotkeysAtom, { version: 1, bindings: { "open-diff": "cmd+shift+d", "dock-maximize": "cmd+m" } })
    store.set(dockHintAtom, "pending")
    await mount({}, store)
    const hint = q("[data-dock-hint]")!
    expect(hint.textContent).toContain("закрытые вкладки лежат под «+»")
    expect(hint.textContent).not.toContain("⌘")
    // Dismissing it hides it for good
    const button = Array.from(hint.querySelectorAll("button")).find((b) => b.textContent === "Понятно")!
    await act(async () => void button.click())
    expect(q("[data-dock-hint]")).toBeNull()
  })

  it("no hint unless it is pending", async () => {
    await mount({})
    expect(q("[data-dock-hint]")).toBeNull()
  })

  it("Esc in Monaco («Файлы») restores a maximized dock, unless Monaco used it", async () => {
    const { out } = await mount({})
    await act(async () => {
      out.dock!.dock.openPanel("files")
      out.dock!.dock.maximize("right")
    })
    const editor = document.createElement("div")
    editor.className = "monaco-editor"
    const textarea = document.createElement("textarea")
    editor.appendChild(textarea)
    q('[data-testid="body-files"]')!.appendChild(editor)
    textarea.focus()
    const esc = () => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })

    // The find widget or the suggest list takes the Esc: Monaco prevents its default, the dock stays maximized
    const consume = (e: Event) => e.preventDefault()
    textarea.addEventListener("keydown", consume)
    await act(async () => void textarea.dispatchEvent(esc()))
    expect(out.dock!.dock.view.maximized).toBe("right")
    textarea.removeEventListener("keydown", consume)

    await act(async () => void textarea.dispatchEvent(esc()))
    expect(out.dock!.dock.view.maximized).toBeNull()
    // Then the next Esc gives the focus back to the input
    await act(async () => void textarea.dispatchEvent(esc()))
    expect(document.activeElement?.getAttribute("data-testid")).toBe("composer")
  })

  it("Esc in «Превью» (laid over the dock from the row's layer) restores a maximized dock", async () => {
    const { out } = await mount({})
    await act(async () => {
      out.dock!.dock.openPanel("preview")
      out.dock!.dock.maximize("right")
    })
    const layer = q("[data-right-dock-overlay]")!
    expect(layer).not.toBeNull()
    expect(q("[data-right-dock]")!.contains(layer)).toBe(false)
    const url = document.createElement("input")
    layer.appendChild(url)
    url.focus()
    await act(async () => void url.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })))
    expect(out.dock!.dock.view.maximized).toBeNull()
  })

  it("Esc in the terminal stays with the terminal: no focus change, no un-maximize", async () => {
    const { out } = await mount({})
    await act(async () => {
      out.dock!.dock.togglePanel("terminal")
      out.dock!.dock.maximize("right")
    })
    const xterm = document.createElement("div")
    xterm.className = "xterm"
    const textarea = document.createElement("textarea")
    textarea.className = "xterm-helper-textarea"
    xterm.appendChild(textarea)
    q('[data-testid="body-terminal"]')!.appendChild(xterm)
    textarea.focus()
    await act(async () => void textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })))
    expect(out.dock!.dock.view.maximized).toBe("right")
    expect(document.activeElement).toBe(textarea)
  })
})
