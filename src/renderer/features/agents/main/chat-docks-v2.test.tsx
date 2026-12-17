// @vitest-environment jsdom
import { createStore, Provider } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../contexts/WindowContext", () => ({ getWindowId: () => "main" }))
vi.mock("sonner", () => ({ toast: { message: () => {} } }))
vi.mock("../../dock/tabs", async () => {
  return {
    DockTabContent: ({ tab, visible }: { tab: string; visible: boolean }) => (
      <div data-testid={`body-${tab}`} data-visible={String(visible)} />
    ),
    BackgroundTasksActions: () => <button data-testid="stop-all">stop all</button>,
    TerminalSectionActions: () => <button data-testid="new-terminal">+</button>,
    useTerminalCount: () => 1,
  }
})

import { TooltipProvider } from "../../../components/ui/tooltip"
import { dockDispatchAtom } from "../../dock/dock-atoms"
import { type LayoutNode, TAB_ORDER, applicableTabs, defaultLayoutV2, group, reconcileTabs, sameArrangement, split, treeTabs, withChatSide } from "../../dock/dock-layout-v2"
import { dockV2LayoutAtomFamily, dockV2UpdateAtom, resetDockV2ForTests } from "../../dock/dock-v2-atoms"
import { dockV2CollapseAtom } from "../../dock/dock-v2-runtime"
import type { DockTabContext } from "../../dock/tabs"
import { ChatDocks, useChatDock, type ChatDock } from "./chat-docks"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A layout with exactly these groups open and every other tab closed (the default opens «Сессия» alone) */
const layoutOf = (tree: LayoutNode, rev: number) => ({ ...defaultLayoutV2(), tree, closed: TAB_ORDER.filter((t) => !treeTabs(tree).includes(t)), rev })

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const CTX: DockTabContext = {
  chatId: "c1",
  worktreePath: "/w",
  activeSubChatId: "s1",
  planPath: null,
  mode: "agent",
  terminalScopeKey: "ws:c1",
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
})

function Harness({ onDock }: { onDock: (d: ChatDock) => void }) {
  const chatDock = useChatDock({ projectId: "p1", chatId: "c1", hasWorktree: true })
  onDock(chatDock)
  return (
    <ChatDocks chatDock={chatDock} visible panes={1} tabContext={CTX}>
      <div data-testid="chat">chat</div>
    </ChatDocks>
  )
}

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))))

async function mount() {
  const store = createStore()
  const out: { dock?: ChatDock } = {}
  root ??= createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () =>
    root!.render(
      <Provider store={store}>
        <TooltipProvider>
          <Harness onDock={(d) => (out.dock = d)} />
        </TooltipProvider>
      </Provider>,
    ),
  )
  await settle()
  return { out, store }
}

const q = (sel: string) => document.querySelector(sel) as HTMLElement | null

describe("ChatDocks with the dock engine", () => {
  it("draws the engine in the dock frame", async () => {
    await mount()
    expect(q("[data-dock-frame=v2]")).not.toBeNull()
    expect(q("[data-dock-engine]")).not.toBeNull()
    expect(q("[data-dock-section]")).toBeNull()
    expect(q("[data-right-dock]")).toBe(q("[data-dock-frame=v2]"))
  })

  it("«Открыть X» opens the dock on that tab, the key again hides the dock", async () => {
    const { out, store } = await mount()
    // the dock is open by default (the session panel); «Файлы» is not on screen yet
    expect(q("[data-dock-frame=v2]")!.getAttribute("data-open")).toBe("true")
    expect(out.dock!.dock.isShown("files")).toBe(false)
    await act(async () => void out.dock!.dock.openPanel("files"))
    await settle()
    expect(q("[data-dock-frame=v2]")!.getAttribute("data-open")).toBe("true")
    expect(q('[data-testid="body-files"]')!.dataset.visible).toBe("true")
    expect(out.dock!.dock.isShown("files")).toBe(true)
    expect(out.dock!.dock.isShown("details")).toBe(false)

    await act(async () => void store.set(dockDispatchAtom, { type: "toggle", tab: "files" }))
    expect(q("[data-dock-frame=v2]")!.getAttribute("data-open")).toBe("false")
    // closed: the body stays mounted, only not shown
    expect(q('[data-testid="body-files"]')!.dataset.visible).toBe("false")
  })

  it("the preview body is mounted from the start (its webview must not wait for a first show)", async () => {
    await mount()
    expect(q('[data-testid="body-preview"]')).not.toBeNull()
  })

  it("the chat can move to the right: the row reverses and the dock's border follows", async () => {
    const { store } = await mount()
    expect(q("[data-dock-row]")!.className).not.toContain("flex-row-reverse")
    expect(q("[data-dock-frame=v2]")!.className).toContain("border-l")
    await act(async () => void store.set(dockV2UpdateAtom, { projectKey: "p1", update: (prev) => withChatSide(prev, "right") }))
    expect(q("[data-dock-row]")!.className).toContain("flex-row-reverse")
    expect(q("[data-dock-frame=v2]")!.className).toContain("border-r")
  })

  it("the tab bodies follow the dock when the chat changes sides (the Превью webview must not stay over the chat)", async () => {
    const { out, store } = await mount()
    await act(async () => void out.dock!.dock.openPanel("files"))
    await settle()
    // jsdom has no layout: a slot sits at the right of a normal row and at the left of a reversed one, the layer at 0,0
    const original = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const reversed = (document.querySelector("[data-dock-row]") as HTMLElement | null)?.className.includes("flex-row-reverse")
      const box = this.hasAttribute("data-dock-portal-slot") ? { left: reversed ? 0 : 700, top: 40, width: 300, height: 400 } : { left: 0, top: 0, width: 1000, height: 600 }
      return { ...box, right: box.left + box.width, bottom: box.top + box.height, x: box.left, y: box.top, toJSON: () => box } as DOMRect
    }
    try {
      const node = document.querySelector('[data-dock-portal="dock:c1:files"]') as HTMLElement
      await act(async () => void store.set(dockV2UpdateAtom, { projectKey: "p1", update: (prev) => withChatSide(prev, "left") }))
      await act(async () => void store.set(dockV2UpdateAtom, { projectKey: "p1", update: (prev) => withChatSide(prev, "right") }))
      await settle()
      expect(node.style.left).toBe("0px")
      await act(async () => void store.set(dockV2UpdateAtom, { projectKey: "p1", update: (prev) => withChatSide(prev, "left") }))
      await settle()
      expect(node.style.left).toBe("700px")
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original
    }
  })

  describe("rails and the peek", () => {
    const layout = (store: ReturnType<typeof createStore>) => store.get(dockV2LayoutAtomFamily("p1"))
    const press = (el: Element, key = "Escape") =>
      act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })))

    const pointerDown = (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })))
    /** Fold the group with the index-th «⋯» through its menu */
    async function fold(index: number) {
      await pointerDown(document.querySelectorAll("[data-dock-menu]")[index])
      await act(async () => void q("[data-dock-fold]")!.click())
      await settle()
    }

    async function openAndFold() {
      const m = await mount()
      // Two groups (the default is one): «Превью», «Изменения» and «Файлы» on top, «Терминал» and «Задачи» under them
      const tree = split("col", [{ n: group(["preview", "changes", "files"], "preview"), size: 7 }, { n: group(["terminal", "tasks"], "terminal"), size: 3 }])
      await act(async () =>
        void m.store.set(dockV2UpdateAtom, {
          projectKey: "p1",
          update: (prev) => reconcileTabs(layoutOf(tree, prev.rev + 1), applicableTabs({ hasWorktree: true })),
        }),
      )
      await act(async () => void m.out.dock!.dock.openPanel("files"))
      await settle()
      return m
    }

    it("a group folds to a rail with its tabs as icons, and the dock keeps the other group", async () => {
      const { store } = await openAndFold()
      // The old fold button is gone; the «⋯» of each of the two groups has the item
      expect(document.querySelectorAll("[data-dock-collapse]").length).toBe(0)
      expect(document.querySelectorAll("[data-dock-menu]").length).toBe(2)
      await fold(1)
      expect(layout(store).rails).toHaveLength(1)
      expect(layout(store).rails[0].tabs).toEqual(["terminal", "tasks"])
      const rail = q("[data-dock-rail]")!
      expect(rail.querySelector('[data-dock-rail-tab="tasks"]')).not.toBeNull()
      expect(rail.querySelector('[data-dock-rail-tab="terminal"]')).not.toBeNull()
      // One group left: nothing more can fold (the item is not in the menu)
      expect(document.querySelectorAll("[data-dock-menu]").length).toBe(1)
      await pointerDown(document.querySelector("[data-dock-menu]")!)
      expect(q("[data-dock-chat-side]")).not.toBeNull()
      expect(q("[data-dock-fold]")).toBeNull()
    })

    it("a click on an icon peeks the tab over the chat; Esc closes only the peek and the focus returns to the icon", async () => {
      const { out, store } = await openAndFold()
      await fold(1)
      const icon = q('[data-dock-rail-tab="terminal"]')!
      await act(async () => void icon.click())
      await settle()
      const peek = q("[data-dock-peek=terminal]")!
      expect(peek).not.toBeNull()
      expect(q("[data-dock-peek-host]")!.contains(peek)).toBe(true)
      expect(document.activeElement).toBe(peek)
      expect(out.dock!.dock.isShown("terminal")).toBe(true)
      // The tab body is the same node it was, laid over the peek's slot, in the layer above the peek
      const node = q('[data-dock-portal="dock:c1:terminal"]')!
      expect(q("[data-dock-overlay-host]")!.contains(node)).toBe(true)
      expect(node.dataset.shown).toBe("true")

      const windowEsc = vi.fn()
      window.addEventListener("keydown", windowEsc)
      await press(peek)
      await settle()
      expect(q("[data-dock-peek]")).toBeNull()
      expect(node.dataset.shown).toBe("false")
      expect(layout(store).rails).toHaveLength(1)
      expect(out.dock!.dock.view.right.open).toBe(true)
      expect(windowEsc).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(q('[data-dock-rail-tab="terminal"]'))
      window.removeEventListener("keydown", windowEsc)
    })

    it("a click outside closes the peek, a second click on the same icon too", async () => {
      await openAndFold()
      await fold(1)
      await act(async () => void q('[data-dock-rail-tab="tasks"]')!.click())
      await settle()
      expect(q("[data-dock-peek=tasks]")).not.toBeNull()
      await act(async () => void q('[data-testid="chat"]')!.dispatchEvent(new Event("pointerdown", { bubbles: true })))
      expect(q("[data-dock-peek]")).toBeNull()
      await act(async () => void q('[data-dock-rail-tab="tasks"]')!.click())
      await settle()
      expect(q("[data-dock-peek=tasks]")).not.toBeNull()
      // A press inside the peek keeps it
      await act(async () => void q("[data-dock-peek=tasks]")!.dispatchEvent(new Event("pointerdown", { bubbles: true })))
      expect(q("[data-dock-peek=tasks]")).not.toBeNull()
      await act(async () => void q('[data-dock-rail-tab="tasks"]')!.click())
      await settle()
      expect(q("[data-dock-peek]")).toBeNull()
    })

    it("«Развернуть» in the peek or on the rail puts the group back where it was", async () => {
      const { store } = await openAndFold()
      const before = layout(store).tree
      await fold(1)
      await act(async () => void q('[data-dock-rail-tab="terminal"]')!.click())
      await settle()
      await act(async () => void q("[data-dock-peek] [aria-label='Развернуть']")!.click())
      await settle()
      expect(q("[data-dock-peek]")).toBeNull()
      expect(q("[data-dock-rail]")).toBeNull()
      expect(layout(store).rails).toEqual([])
      // Same groups in the same places; the active tab is the one that was peeked
      expect(sameArrangement(layout(store).tree, before)).toBe(true)

      await fold(0)
      expect(layout(store).rails).toHaveLength(1)
      await act(async () => void q("[data-dock-rail-pin]")!.click())
      await settle()
      expect(layout(store).rails).toEqual([])
      expect(treeTabsOf(layout(store).tree)).toContain("preview")
    })

    it("the preview node never leaves its layer or its parent across fold, peek and pin", async () => {
      await openAndFold()
      const node = q('[data-dock-portal="dock:c1:preview"]')!
      const parent = node.parentElement
      expect(q("[data-dock-overlay-host]")!.contains(node)).toBe(true)
      const removed = vi.fn()
      new MutationObserver((records) => records.forEach((r) => r.removedNodes.forEach((n) => n === node && removed()))).observe(document.body, { childList: true, subtree: true })
      await fold(0)
      await act(async () => void q('[data-dock-rail-tab="preview"]')!.click())
      await settle()
      expect(node.dataset.shown).toBe("true")
      await act(async () => void q("[data-dock-peek] [aria-label='Развернуть']")!.click())
      await settle()
      expect(node.parentElement).toBe(parent)
      expect(node.isConnected).toBe(true)
      expect(removed).not.toHaveBeenCalled()
    })

    it("the arrow keys walk the rail's icons and wrap", async () => {
      await openAndFold()
      await fold(1)
      const rail = q("[data-dock-rail]")!
      const first = rail.querySelector<HTMLElement>("button")!
      first.focus()
      await press(first, "ArrowDown")
      expect(document.activeElement).toBe(rail.querySelectorAll("button")[1])
      await press(document.activeElement!, "ArrowUp")
      expect(document.activeElement).toBe(first)
      await press(first, "ArrowUp")
      const all = rail.querySelectorAll("button")
      expect(document.activeElement).toBe(all[all.length - 1])
    })

    it("«Открыть X» for a tab on a rail peeks it instead of searching a group", async () => {
      const { out } = await openAndFold()
      await fold(1)
      await act(async () => void out.dock!.dock.openPanel("terminal"))
      await settle()
      expect(q("[data-dock-peek=terminal]")).not.toBeNull()
    })

    it("the collapse key folds the group in front", async () => {
      const { store } = await openAndFold()
      await act(async () => void store.set(dockV2CollapseAtom, { projectKey: "p1", nonce: 1 }))
      await settle()
      expect(layout(store).rails).toHaveLength(1)
      expect(q("[data-dock-rail]")).not.toBeNull()
    })
  })
})

function treeTabsOf(tree: unknown): string[] {
  const node = tree as { t: string; tabs?: string[]; items?: Array<{ n: unknown }> } | null
  if (!node) return []
  return node.t === "g" ? (node.tabs ?? []) : (node.items ?? []).flatMap((i) => treeTabsOf(i.n))
}
