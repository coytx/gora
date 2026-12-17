// @vitest-environment jsdom
/**
 * Opening a plugin's detail panel from the catalog: a click anywhere on the card outside its own buttons (the description
 * included), or Enter on the focused card; the buttons keep doing their own thing.
 */
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { bundledPluginCatalog } from "../../../../../shared/plugin-catalog"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const catalog = bundledPluginCatalog()
const pick = (id: string) => catalog.entries.find((entry) => entry.id === id)!
const mutate = vi.hoisted(() => ({ install: vi.fn() }))
const data: Record<string, unknown> = {
  "plugins.catalog": { generatedAt: catalog.generatedAt, marketplaceCommit: null, items: ["claude:hookify", "memory", "claude:commit-commands"].map((id) => ({ entry: pick(id) })) },
  "plugins.overview": { status: { "claude:commit-commands": { state: "installed" } }, installed: [] },
}
vi.mock("../../../../lib/trpc", () => {
  const node = (path: string[]): unknown => new Proxy({}, {
    get: (_t, key: string) =>
      key === "useQuery" ? () => ({ data: data[path.join(".")], isLoading: false, refetch: async () => ({}) })
      : key === "useMutation" ? () => ({ mutate: path.join(".") === "plugins.catalogInstall" ? mutate.install : () => undefined, isPending: false })
      : key === "useUtils" ? () => node([])
      : node([...path, key]),
  })
  return { trpc: node([]) }
})
vi.mock("../../../ui/confirm-dialog", () => ({ confirmDialog: async () => true }))

import { TooltipProvider } from "../../../ui/tooltip"
import { PluginCatalogView } from "../plugin-catalog-view"

let root: Root
let host: HTMLDivElement
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); mutate.install.mockReset() })
afterEach(() => { act(() => root.unmount()); host.remove() })

const render = async (onOpenInstalled?: (source: string) => void) => { await act(async () => { root.render(<TooltipProvider><PluginCatalogView runtimeReady onOpenInstalled={onOpenInstalled} /></TooltipProvider>) }) }
const card = (id: string) => host.querySelector(`[data-plugin-id="${id}"]`) as HTMLElement
const click = async (element: Element) => { await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })) }) }

describe("opening the detail from a card", () => {
  it("opens on a click on the description, the title or the contents line, and the card can be reached from the keyboard", async () => {
    await render()
    expect(host.querySelector("[data-plugin-detail]")).toBeNull()
    expect(card("memory").getAttribute("tabindex")).toBe("0")
    await click(card("claude:hookify").querySelector(".plugin-card-description")!)
    expect(host.querySelector('[data-plugin-detail="claude:hookify"]')).not.toBeNull()
    await click(host.querySelector(".plugin-detail-back")!)
    expect(host.querySelector("[data-plugin-detail]")).toBeNull()
    await click(card("memory").querySelector(".plugin-card-name")!)
    expect(host.querySelector('[data-plugin-detail="memory"]')).not.toBeNull()
    await click(host.querySelector(".plugin-detail-back")!)
    await act(async () => { card("claude:hookify").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    expect(host.querySelector('[data-plugin-detail="claude:hookify"]')).not.toBeNull()
  })

  it("does not open on a click on the card's own buttons: Установить installs, the card stays a card", async () => {
    await render()
    const install = Array.from(card("memory").querySelectorAll("button")).find((button) => button.textContent?.includes("Установить"))!
    await click(install)
    expect(host.querySelector("[data-plugin-detail]")).toBeNull()
    await vi.waitFor(() => expect(mutate.install).toHaveBeenCalledWith({ id: "memory" }))
  })

  it("shows in the detail what the card leaves out: the limits, the source and commit, and the actions; an installed plugin leads to its settings", async () => {
    const opened: string[] = []
    await render((source) => opened.push(source))
    await click(card("claude:hookify").querySelector(".plugin-card-description")!)
    const detail = host.querySelector('[data-plugin-detail="claude:hookify"]')!
    expect(detail.textContent).toContain("У ACP-агентов хук до инструмента срабатывает только там, где агент спрашивает разрешение")
    expect(detail.textContent).toContain("transcript")
    expect(detail.textContent).toContain(pick("claude:hookify").repo)
    expect(detail.textContent).toContain(pick("claude:hookify").commit.slice(0, 12))
    expect(Array.from(detail.querySelectorAll("button")).some((button) => button.textContent?.includes("Установить"))).toBe(true)
    await click(host.querySelector(".plugin-detail-back")!)
    await click(card("claude:commit-commands").querySelector(".plugin-card-description")!)
    // «Установлен» is the way into its row of «Установленные».
    const installed = host.querySelector('[data-plugin-detail] [data-plugin-action="installed"]')!
    expect(installed.textContent).toContain("Установлен")
    await click(installed)
    expect(opened).toEqual(["plugin:claude-plugins-official:commit-commands"])
  })
})
