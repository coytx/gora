// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fixtureMedia, loadFixtures } from "../../../../../shared/design-canvas/__tests__/fixtures"
import { bindOf, readLinks, type BindSuggestion } from "../../../../../shared/design-canvas/links"
import type { Board, CanvasDocument } from "../../../../../shared/design-canvas/model"
import { CanvasEditorView, type CanvasEditorViewProps } from "./canvas-editor-view"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Links mode of the editor: arrows on the overview, the transition panel, the data panel (a fake server's endpoint list, findings and proposals). */
describe("canvas editor: links and data", () => {
  let host: HTMLDivElement
  let root: Root
  let doc: CanvasDocument
  let edits: Array<{ id: string; board: Board }>
  beforeEach(() => {
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
    doc = loadFixtures().doc
    edits = []
  })
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals() })

  const suggestion: BindSuggestion = { node: "1:3", board: "1:1", nodeName: "per-corner radii", bind: { kind: "list", endpoint: "endpoint:GET /api/plants", data: "plants", by: "suggest" }, reason: "3 одинаковых элемента: похоже на список" }
  const props = (over: Partial<CanvasEditorViewProps> = {}): CanvasEditorViewProps => ({
    doc, media: { "media/fixture-wide.png": fixtureMedia("media/fixture-wide.png")! }, fontCss: "", readOnly: false, dirty: new Set(), v1: new Set(),
    onEdit: (id, board) => { edits.push({ id, board }); doc = { ...doc, boards: doc.boards.map((b) => (b.header.id === id ? board : b)) } },
    onUndo: vi.fn(), onRedo: vi.fn(), canUndo: false, canRedo: false, theme: "light", onTheme: vi.fn(), initialLinks: true,
    links: { endpoints: [{ key: "endpoint:GET /api/orders", label: "GET /api/orders", inCode: true, inPlan: false }, { key: "endpoint:POST /api/orders", label: "POST /api/orders", inCode: false, inPlan: true }], findings: [{ id: "links.dangling", severity: "warn", board: "1:1", node: "1:3", message: "x", args: { name: "per-corner radii" } }], suggestions: [suggestion] },
    ...over,
  })
  const show = (over: Partial<CanvasEditorViewProps> = {}) => act(() => root.render(<CanvasEditorView {...props(over)} />))
  const q = (sel: string) => host.querySelector(sel) as HTMLElement | null
  const all = (sel: string) => Array.from(host.querySelectorAll(sel)) as HTMLElement[]
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
  const choose = (el: HTMLElement, value: string) => {
    click(el)
    const opt = Array.from(document.body.querySelectorAll("[role=option]")).find((o) => (o as HTMLElement).dataset.value === value)
    if (!opt) throw new Error(`no option ${value}`)
    click(opt)
  }
  // the tree opens short: a deeper layer is reached by unfolding everything
  const selectLayer = (id: string) => {
    const find = () => all("[data-testid=canvas-layer]").find((e) => e.dataset.layerId === id)
    if (!find()) click(q("[data-testid=canvas-layers-unfold]")!)
    click(find()!)
  }

  it("draws an arrow and a label for every transition that has a target board, and none for back or a link", () => {
    show()
    expect(q("[data-testid=links-overlay]")).not.toBeNull()
    const arrows = all("[data-testid=link-arrow]")
    expect(arrows.map((a) => a.dataset.link)).toEqual(["1:2#0", "2:3#0"])
    expect(all("[data-testid=link-label]")).toHaveLength(2)
    // the panel of the selected element lists its transitions
    click(all("[data-testid=canvas-board-chip]").find((e) => e.textContent === "F2 Auto-layout")!)
    selectLayer("2:5")
    expect(all("[data-testid=link-row]").map((r) => r.dataset.link)).toEqual(["2:5#0", "2:5#1"])
    expect(q("[data-testid=link-do]")!.dataset.value).toBe("back")
  })

  it("is off by default and toggles from the toolbar; the properties panel comes back", () => {
    show({ initialLinks: false })
    expect(q("[data-testid=links-overlay]")).toBeNull()
    click(q("[data-testid=canvas-more]")!); click(q("[data-testid=canvas-links-toggle]")!)
    expect(q("[data-testid=links-overlay]")).not.toBeNull()
    selectLayer("1:2")
    expect(q("[data-testid=links-panel]")).not.toBeNull()
    click(q("[data-testid=canvas-more]")!); click(q("[data-testid=canvas-links-toggle]")!)
    expect(q("[data-testid=links-panel]")).toBeNull()
  })

  it("adds a transition by picking a board on the canvas, changes it, removes it", () => {
    show()
    selectLayer("1:4")
    click(q("[data-testid=links-add]")!)
    expect(q("[data-testid=links-picking]")).not.toBeNull()
    const boards = all("[data-testid=link-pick-board]")
    expect(boards.length).toBe(5)
    click(boards.find((b) => b.dataset.board === "3:1")!)
    expect(edits).toHaveLength(1)
    expect(readLinks(doc).find((l) => l.node === "1:4")).toMatchObject({ on: "click", do: "go", toBoard: "3:1" })
    expect(q("[data-testid=links-picking]")).toBeNull()
    show()
    choose(q("[data-testid=link-on]")!, "hover")
    show()
    choose(q("[data-testid=link-do]")!, "overlay")
    show()
    choose(q("[data-testid=link-tr]")!, "DISSOLVE")
    expect(readLinks(doc).find((l) => l.node === "1:4")).toMatchObject({ on: "hover", do: "overlay", tr: "DISSOLVE" })
    show()
    click(q("[data-testid=link-remove]")!)
    expect(readLinks(doc).filter((l) => l.node === "1:4")).toEqual([])
  })

  it("a link edit of an approved board takes the approval back, and a label names the target screen", () => {
    doc = { ...doc, boards: doc.boards.map((b) => (b.header.id === "1:1" ? { ...b, header: { ...b.header, status: "approved" as const } } : b)) }
    show()
    selectLayer("1:2")
    click(q("[data-testid=links-add-back]")!)
    expect(edits.at(-1)!.board.header.status).toBe("draft")
    expect(all("[data-testid=link-label]").every((l) => l.textContent!.includes("→"))).toBe(true)
  })

  it("a read-only editor shows the links and changes nothing", () => {
    show({ readOnly: true })
    selectLayer("1:2")
    expect(q("[data-testid=links-add]")).toBeNull()
    expect((q("[data-testid=link-on]") as HTMLButtonElement).disabled).toBe(true)
  })

  it("binds a list to a request of the server's list, writes a new planned one, and applies a proposal", () => {
    show()
    selectLayer("1:3")
    expect(all("[data-testid=link-finding]").length).toBe(1)
    // the proposal
    expect(q("[data-testid=bind-suggestion]")).not.toBeNull()
    click(q("[data-testid=bind-apply]")!)
    expect(bindOf(doc.boards[0]!.nodes.find((n) => n.id === "1:3")!)).toMatchObject({ kind: "list", endpoint: "endpoint:GET /api/plants", by: "owner" })
    show()
    // pick an existing request: in code, not planned
    choose(q("[data-testid=bind-endpoint]")!, "endpoint:GET /api/orders")
    expect(bindOf(doc.boards[0]!.nodes.find((n) => n.id === "1:3")!)).toMatchObject({ endpoint: "endpoint:GET /api/orders", data: "orders" })
    expect(bindOf(doc.boards[0]!.nodes.find((n) => n.id === "1:3")!)!.planned).toBeUndefined()
    // a request that is only in the server plan is planned
    show({ links: { endpoints: [{ key: "endpoint:GET /api/orders", label: "GET /api/orders", inCode: false, inPlan: true }], findings: [], suggestions: [] } })
    choose(q("[data-testid=bind-endpoint]")!, "endpoint:GET /api/orders")
    expect(bindOf(doc.boards[0]!.nodes.find((n) => n.id === "1:3")!)!.planned).toBe(true)
    // a new request
    show({ links: { endpoints: [], findings: [], suggestions: [] } })
    choose(q("[data-testid=bind-endpoint]")!, "__new__")
    show({ links: { endpoints: [], findings: [], suggestions: [] } })
    const input = q("[data-testid=bind-new-input]") as HTMLInputElement
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "GET /api/plants"); input.dispatchEvent(new Event("input", { bubbles: true })) })
    click(q("[data-testid=bind-new]")!)
    expect(bindOf(doc.boards[0]!.nodes.find((n) => n.id === "1:3")!)).toMatchObject({ endpoint: "endpoint:GET /api/plants", planned: true })
    show({ links: { endpoints: [], findings: [], suggestions: [] } })
    expect(q("[data-testid=bind-planned]")).not.toBeNull()
    // states and clearing
    choose(q("[data-testid=bind-state-empty]")!, "3:1")
    expect(bindOf(doc.boards[0]!.nodes.find((n) => n.id === "1:3")!)!.states).toMatchObject({ empty: "3:1" })
    show({ links: { endpoints: [], findings: [], suggestions: [] } })
    choose(q("[data-testid=bind-kind]")!, "")
    expect(bindOf(doc.boards[0]!.nodes.find((n) => n.id === "1:3")!)).toBeNull()
  })
})
