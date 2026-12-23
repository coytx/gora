// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fixtureMedia, loadFixtures } from "../../../../../shared/design-canvas/__tests__/fixtures"
import type { Board } from "../../../../../shared/design-canvas/model"
import { nodeToHtml, renderBoard, type RNode } from "../../../../../shared/design-canvas/render"
import { CanvasEditorView, type CanvasEditorViewProps } from "./canvas-editor-view"
import { RNodeView, reactAttrName } from "./rnode-react"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const fx = loadFixtures()
const opts = { doc: fx.doc, media: fixtureMedia }

interface Sig { tag: string; attrs: Record<string, string>; style: Record<string, string>; kids: Array<Sig | string> }
function signature(el: Element): Sig {
  const style: Record<string, string> = {}
  const s = (el as HTMLElement).style
  for (let i = 0; i < s.length; i++) style[s[i]!] = s.getPropertyValue(s[i]!)
  const attrs: Record<string, string> = {}
  for (const a of Array.from(el.attributes)) if (a.name !== "style") attrs[a.name] = a.value
  const kids = Array.from(el.childNodes).flatMap((c): Array<Sig | string> => (c.nodeType === 3 ? [c.textContent ?? ""] : c.nodeType === 1 ? [signature(c as Element)] : []))
  return { tag: el.tagName.toLowerCase(), attrs, style, kids }
}
const parse = (html: string): Element => { const d = document.createElement("div"); d.innerHTML = html; return d.firstElementChild! }

describe("one tree, two drawings: the editor's React and the server's HTML", () => {
  it.each(["1:1", "2:1", "3:1", "4:1", "5:1"])("board %s gives the same DOM through React and through the HTML string", (id) => {
    const tree = renderBoard(fx.board(id), opts)
    const react = parse(renderToStaticMarkup(<RNodeView node={tree} />))
    const html = parse(nodeToHtml(tree))
    expect(signature(react)).toEqual(signature(html))
  })
  it("builds nothing the server would refuse: a hostile tree is cleaned the same way on both sides", () => {
    const hostile: RNode = { tag: "div", attrs: { "data-id": "x", onclick: "alert(1)", src: "javascript:1" }, style: { color: "red", "background-image": "url(https://evil/x)" }, children: ["<b>t</b>", { tag: "svg", attrs: { viewBox: "0 0 1 1", "stroke-width": "2", d: "javascript:1" }, children: [{ tag: "path", attrs: { d: "M0 0L1 1", "fill-rule": "evenodd" } }] }] }
    const react = renderToStaticMarkup(<RNodeView node={hostile} />)
    expect(react).not.toMatch(/onclick|evil|javascript/)
    expect(react).toContain("&lt;b&gt;")
    expect(signature(parse(react))).toEqual(signature(parse(nodeToHtml(hostile))))
  })
  it("attribute names are React's: stroke-width becomes strokeWidth, data-* stays", () => {
    expect(reactAttrName("stroke-width")).toBe("strokeWidth")
    expect(reactAttrName("stop-color")).toBe("stopColor")
    expect(reactAttrName("data-id")).toBe("data-id")
    expect(reactAttrName("viewBox")).toBe("viewBox")
  })
})

describe("the editor view", () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => {
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  })
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); window.localStorage.removeItem("gora.canvasPanels") })

  const base = (over: Partial<CanvasEditorViewProps> = {}): CanvasEditorViewProps => ({
    doc: fx.doc, media: { "media/fixture-wide.png": fixtureMedia("media/fixture-wide.png")! }, fontCss: "", readOnly: false, dirty: new Set(), v1: new Set(),
    onEdit: vi.fn(), onUndo: vi.fn(), onRedo: vi.fn(), canUndo: false, canRedo: false, onSave: vi.fn(), theme: "light", onTheme: vi.fn(), ...over,
  })
  const show = (props: CanvasEditorViewProps) => act(() => root.render(<CanvasEditorView {...props} />))
  const q = (sel: string) => host.querySelector(sel) as HTMLElement | null
  const all = (sel: string) => Array.from(host.querySelectorAll(sel)) as HTMLElement[]
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
  // the tree opens short (the screen's own children): a deeper layer is reached by unfolding everything
  const layer = (id: string): HTMLElement => {
    const find = () => all("[data-testid=canvas-layer]").find((e) => e.dataset.layerId === id)
    if (!find()) click(q("[data-testid=canvas-layers-unfold]")!)
    return find()!
  }
  // the rare actions are rows of the «⋯» menu, by their words
  const more = (id: string) => { click(q("[data-testid=canvas-more]")!); click(q(`[data-testid=${id}]`)!) }
  const pickBoard = (name: string) => click(all("[data-testid=canvas-board-chip]").find((e) => e.textContent === name)!)
  const setValue = (el: HTMLInputElement | HTMLTextAreaElement, v: string) => act(() => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, v)
    el.dispatchEvent(new Event("input", { bubbles: true }))
  })

  it("far out a board is a flat picture; a press draws it whole and picks what was pressed", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100, toJSON: () => ({}) } as DOMRect)
    Object.assign(HTMLElement.prototype, { setPointerCapture: () => {}, hasPointerCapture: () => false })
    try {
      show(base({ initialView: { x: 0, y: 0, zoom: 0.1 } }))
      for (let i = 0; i < 40 && all("[data-testid=canvas-far]").length < 5; i++) await act(() => new Promise((r) => setTimeout(r, 30)))
      expect(all("[data-testid=canvas-far]")).toHaveLength(5)
      expect(q("[data-id='2:18']")).toBeNull()
      const picture = q("[data-board-wrap='2:1'] [data-testid=canvas-far]")!
      document.elementFromPoint = () => q("[data-id='2:18']") ?? picture
      act(() => { picture.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })) })
      expect(q("[data-board-wrap='2:1'] [data-testid=canvas-far]")).toBeNull()
      expect(q("[data-testid=canvas-selection]")).not.toBeNull()
    } finally {
      vi.restoreAllMocks()
      delete (document as { elementFromPoint?: unknown }).elementFromPoint
    }
  })

  it("draws the boards of the first page, with the layers and the board chips", () => {
    show(base())
    expect(all("[data-board-wrap]").map((e) => e.dataset.boardWrap)).toEqual(["1:1", "2:1", "3:1", "4:1", "5:1"])
    expect(all("[data-testid=canvas-board-chip]").map((e) => e.textContent)).toEqual(["F1 Basic", "F2 Auto-layout", "F3 Text", "F4 Fills", "F5 Vector and component"])
    expect(q("[data-id='2:18']")).not.toBeNull()
    expect(q("[data-id='I5:20;5:13']")).not.toBeNull()
    // nothing picked: the panel is the screen's own (name, size, its checks)
    expect(q("[data-testid=canvas-board-panel]")!.textContent).toContain("F1 Basic")
    expect(q("[data-testid=canvas-board-qa-none]")).not.toBeNull()
  })

  it("the left panel is one list: the pages, then the screens of the page, the picked screen unfolded into its layers", () => {
    show(base())
    // no tabs and no menu: the pages and the screens are both on screen
    expect(q("[data-testid=canvas-tab-screens]")).toBeNull()
    expect(all("[data-testid=canvas-page]").length).toBeGreaterThan(0)
    expect(all("[data-testid=canvas-page]").filter((e) => e.getAttribute("aria-selected") === "true")).toHaveLength(1)
    // the layers stand under the row of their screen, inside the same list
    const rows = all("[data-testid=canvas-board-row]")
    expect(rows).toHaveLength(5)
    expect(rows[0]!.dataset.active).toBe("1")
    expect(rows[0]!.querySelector("[data-testid=canvas-layer-tree]")).not.toBeNull()
    expect(rows[1]!.querySelector("[data-testid=canvas-layer-tree]")).toBeNull()
    // the chevron of the picked screen folds its layers away; another screen's chevron opens that screen
    click(rows[0]!.querySelector("[data-testid=canvas-board-fold]")!)
    expect(q("[data-testid=canvas-layer-tree]")).toBeNull()
    click(all("[data-testid=canvas-board-row]")[1]!.querySelector("[data-testid=canvas-board-fold]")!)
    expect(all("[data-testid=canvas-board-row]")[1]!.querySelector("[data-testid=canvas-layer-tree]")).not.toBeNull()
  })

  it("the inspector has two tabs: the properties, and the checks of the screen", () => {
    show(base())
    expect(q("[data-testid=canvas-tab-props]")!.getAttribute("aria-selected")).toBe("true")
    expect(q("[data-testid=canvas-tab-props]")!.textContent).toBe("Свойства")
    expect(q("[data-testid=canvas-tab-checks]")!.textContent).toContain("Проверки")
    click(q("[data-testid=canvas-tab-checks]")!)
    expect(q("[data-testid=canvas-board-checks]")!.textContent).toContain("F1 Basic")
    expect(q("[data-testid=canvas-board-panel]")).toBeNull()
    // picking an element brings the properties back
    click(layer("1:2"))
    expect(q("[data-testid=canvas-tab-props]")!.getAttribute("aria-selected")).toBe("true")
  })

  it("the layers open short and a kit element is one named row", () => {
    const kitDoc = { ...fx.doc, boards: fx.doc.boards.map((b) => (b.header.id === "2:1" ? { ...b, nodes: b.nodes.map((n) => (n.id === "2:3" ? { ...n, gora: { ...(n.gora ?? {}), kit: 'comp ListRow "Склад" icon=folder' } } : n)) } : b)) }
    show(base({ doc: kitDoc }))
    pickBoard("F2 Auto-layout")
    const rows = () => all("[data-testid=canvas-layer]")
    const depthOf = new Map(kitDoc.boards.find((b) => b.header.id === "2:1")!.nodes.map((n) => [n.id, n.p] as const))
    // only the screen and its own children at first
    expect(rows().every((r) => r.dataset.layerId === "2:1" || depthOf.get(r.dataset.layerId!) === "2:1")).toBe(true)
    const kit = layer("2:3").querySelector("[data-testid=canvas-layer-name]") as HTMLElement
    expect(kit.dataset.kit).toBe("1")
    expect(kit.textContent).toBe("ListRowСклад")
  })

  it("one strip of words over the canvas: the zoom and the rare actions are menus with text rows, the only bare glyphs are undo, redo and «⋯», each with a tooltip", () => {
    show(base({ onApprove: vi.fn(), onBack: vi.fn() }))
    const bar = q("[data-testid=canvas-toolbar]")!
    expect(q("[data-testid=canvas-approve]")!.textContent).toBe("Утверждён") // the first screen of the fixture is approved; the button is always words
    pickBoard("F2 Auto-layout")
    expect(q("[data-testid=canvas-approve]")!.textContent).toBe("Утвердить")
    expect(q("[data-testid=canvas-progress]")!.getAttribute("title")).toMatch(/^Утверждено \d из 5$/)
    const bare = Array.from(bar.querySelectorAll("button")).filter((b) => (b.textContent ?? "").trim() === "")
    expect(bare.map((b) => b.dataset.testid)).toEqual(["canvas-undo", "canvas-redo", "canvas-more"])
    expect(bare.every((b) => !!b.getAttribute("title"))).toBe(true)
    click(q("[data-testid=canvas-more]")!)
    expect(Array.from(q("[data-testid=canvas-more-menu]")!.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Экраны и слои", "Свойства", "Карта экранов", "Связи экранов", "Тёмная тема макета"])
    click(q("[data-testid=canvas-zoom-menu]")!)
    expect(Array.from(q("[data-testid=canvas-zoom-menu-menu]")!.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Вписать всё", "Экран целиком", "100%", "Приблизить", "Отдалить"])
  })

  it("both side panels fold away and come back", () => {
    show(base())
    more("canvas-toggle-left")
    expect(q("[data-testid=canvas-layers]")).toBeNull()
    more("canvas-toggle-right")
    expect(q("[data-testid=canvas-panel]")).toBeNull()
    more("canvas-toggle-left")
    more("canvas-toggle-right")
    expect(q("[data-testid=canvas-layers]")).not.toBeNull()
    expect(q("[data-testid=canvas-panel]")).not.toBeNull()
  })

  it("picking a layer fills the panel; a number field commits a change of that node", () => {
    const onEdit = vi.fn()
    show(base({ onEdit }))
    click(q("[data-layer-id='1:1']")!)
    click(layer("1:2"))
    expect(q("[data-testid=canvas-panel]")!.textContent).toContain("radius 12")
    const x = q("[data-testid='canvas-field-X']") as HTMLInputElement
    expect(x.value).toBe("20")
    setValue(x, "44")
    act(() => { x.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    expect(onEdit).toHaveBeenCalledTimes(1)
    const [id, board] = onEdit.mock.calls[0] as [string, Board]
    expect(id).toBe("1:1")
    expect(board.nodes.find((n) => n.id === "1:2")).toMatchObject({ x: 44, y: 20 })
  })

  it("text of an instance's child is edited into the instance's overrides", () => {
    const onEdit = vi.fn()
    show(base({ onEdit }))
    pickBoard("F5 Vector and component")
    click(layer("I5:20;5:13"))
    expect(q("[data-testid=canvas-panel]")!.textContent).toContain("переопределения")
    setValue(q("[data-testid='canvas-field-text']") as HTMLTextAreaElement, "Купить")
    const board = (onEdit.mock.calls.at(-1) as [string, Board])[1]
    expect(board.nodes.find((n) => n.id === "5:20")!.overrides!["5:13"]).toMatchObject({ characters: "Купить" })
    expect((q("[data-testid='canvas-field-X']") as HTMLInputElement).disabled).toBe(true)
  })

  it("a child of an auto-layout cannot be moved by number: x and y are disabled and say why", () => {
    show(base())
    pickBoard("F2 Auto-layout")
    click(layer("2:3"))
    expect((q("[data-testid='canvas-field-X']") as HTMLInputElement).disabled).toBe(true)
    expect(q("[data-testid=canvas-panel]")!.textContent).toContain("авто-раскладка")
    click(layer("2:18"))
    expect((q("[data-testid='canvas-field-X']") as HTMLInputElement).disabled).toBe(false) // an absolute child can be moved
  })

  it("a section is one thing: picked in the list, renamed, put in order and taken away in the inspector; read only it is only shown", () => {
    const named: Record<string, string> = { "1:1": "Главная", "2:1": "Главная", "3:1": "Вход" }
    const doc = { ...fx.doc, boards: fx.doc.boards.map((b) => (named[b.header.id] ? { ...b, header: { ...b.header, section: named[b.header.id] } } : b)) }
    const onPlace = vi.fn()
    show(base({ doc, onPlace }))
    expect(all("[data-testid=canvas-section]").map((e) => e.dataset.section).sort()).toEqual(["Вход", "Главная"])
    // the screens of a section stand under its name, the others after them
    const row = all("[data-testid=canvas-section-row]").find((e) => e.dataset.sectionRow === "Главная")!
    expect(row.querySelectorAll("[data-testid=canvas-board-row]")).toHaveLength(2)
    expect(all("[data-testid=canvas-board-row]")).toHaveLength(5)
    click(row.querySelector("[data-testid=canvas-section-fold]")!)
    expect(all("[data-testid=canvas-board-row]")).toHaveLength(3)
    click(row.querySelectorAll("button")[1]!)
    expect(q("[data-testid=canvas-section-panel]")).not.toBeNull()
    setValue(q("[data-testid=canvas-section-rename]") as HTMLInputElement, "Вход")
    act(() => { q("[data-testid=canvas-section-rename]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    // a name that is taken does not melt two sections into one
    expect(onPlace.mock.calls[0]![0]).toEqual([expect.objectContaining({ id: "1:1", section: "Вход 2" }), expect.objectContaining({ id: "2:1", section: "Вход 2" })])
    click(row.querySelectorAll("button")[1]!)
    click(q("[data-testid=canvas-section-dissolve]")!)
    expect(onPlace.mock.calls[1]![0]).toEqual([expect.objectContaining({ id: "1:1", section: null }), expect.objectContaining({ id: "2:1", section: null })])
    show(base({ doc, readOnly: true }))
    expect(all("[data-testid=canvas-section]")).toHaveLength(2)
    expect(q("[data-testid=canvas-arrange]")).toBeNull()
  })

  it("a board without a device key is known by its width", () => {
    const wide = { ...fx.doc, boards: fx.doc.boards.map((b) => (b.header.id === "1:1" ? { ...b, header: { ...b.header, dev: undefined }, nodes: b.nodes.map((n, i) => (i === 0 ? { ...n, w: 1440 } : n)) } : { ...b, header: { ...b.header, dev: "m390" } })) } as typeof fx.doc
    show(base({ doc: wide }))
    expect(q("[data-testid=canvas-devices]")!.querySelectorAll("button")).toHaveLength(2)
  })

  it("read only: nothing can be edited and saving is off", () => {
    const onEdit = vi.fn()
    show(base({ readOnly: true, onEdit, dirty: new Set(["1:1"]) }))
    click(layer("1:2"))
    expect((q("[data-testid='canvas-field-X']") as HTMLInputElement).disabled).toBe(true)
    expect(q("[data-testid=canvas-panel]")!.textContent).toContain("Правит только владелец")
    expect(q("[data-testid=canvas-save]")).toBeNull() // nothing to offer to somebody who cannot save
    expect(onEdit).not.toHaveBeenCalled()
  })

  it("save is on for the owner with unsaved boards; undo, redo and the theme call their handlers", () => {
    const h = { onSave: vi.fn(), onUndo: vi.fn(), onRedo: vi.fn(), onTheme: vi.fn() }
    show(base({ ...h, dirty: new Set(["1:1"]), canUndo: true, canRedo: true }))
    click(q("[data-testid=canvas-save]")!)
    expect(h.onSave).toHaveBeenCalled()
    click(q("button[aria-label='Отменить']")!)
    click(q("button[aria-label='Вернуть']")!)
    more("canvas-theme")
    expect(h.onUndo).toHaveBeenCalled(); expect(h.onRedo).toHaveBeenCalled(); expect(h.onTheme).toHaveBeenCalledWith("dark")
  })

  it("the dark theme draws the variable colours of the dark mode", () => {
    show(base({ theme: "dark" }))
    expect(q("[data-board-wrap='5:1'] [data-board]")!.style.background).toContain("rgb(17, 24, 39)")
    show(base({ theme: "light" }))
    expect(q("[data-board-wrap='5:1'] [data-board]")!.style.background).toContain("rgb(255, 255, 255)")
  })

  it("the pages of the document are a list over the screens; a hidden node stays in the layers", () => {
    const page2 = { ...fx.doc, boards: fx.doc.boards.map((b) => (b.header.id === "1:1" ? { ...b, nodes: b.nodes.map((n) => (n.id === "1:2" ? { ...n, visible: false } : n)) } : b)) }
    show(base({ doc: page2 }))
    expect(all("[data-testid=canvas-page]").map((e) => e.firstElementChild!.textContent)).toEqual(["Экраны", "UI-кит"])
    expect(q("[data-id='1:2']")!.style.display).toBe("none")
    click(all("[data-testid=canvas-page]")[1]!)
    expect(all("[data-board-wrap]").map((e) => e.dataset.boardWrap)).toEqual(["5:10"])
  })
})
