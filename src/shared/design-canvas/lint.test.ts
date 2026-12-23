import { describe, expect, it } from "vitest"
import { checkBoard } from "./check"
import type { Box } from "./geometry"
import { lintBoard, lintPage } from "./lint"
import type { Board, CanvasNode } from "./model"

const n = (o: Partial<CanvasNode> & { id: string }): CanvasNode => ({ type: "FRAME", name: o.id, ...o }) as CanvasNode
const board = (id: string, ...kids: CanvasNode[]): Board => ({ header: { id, name: id, page: "p", x: 0, y: 0 }, nodes: [n({ id, w: 390, h: 844, layoutMode: "VERTICAL" }), ...kids.map((k) => ({ p: id, ...k }) as CanvasNode)] })
const rules = (issues: Array<{ rule: string; id: string }>, rule: string): string[] => issues.filter((i) => i.rule === rule).map((i) => i.id)
const bx = (x: number, y: number, w: number, h: number): Box => ({ x, y, w, h })
const text = (id: string, o: Partial<CanvasNode> = {}): CanvasNode => n({ id, type: "TEXT", characters: "Текст", style: { fontFamily: "PT Sans", fontSize: 16 }, ...o })

describe("lint without a browser (stored fields)", () => {
  it("x,y on a child of an auto-layout is an error; absolute is fine; a floating button in the flow is an error", () => {
    const b = board("r", n({ id: "fab", name: "FAB", x: 318, y: 692, w: 56, h: 56 }), n({ id: "ok", x: 318, y: 692, layoutPositioning: "ABSOLUTE" }), n({ id: "fab2", name: "fab agents", w: 56, h: 56 }), n({ id: "free", x: 5, y: 5 }))
    const l = lintBoard({ board: b })
    expect(l.filter((i) => i.rule === "xy-in-flow").map((i) => [i.id, i.severity])).toEqual([["fab", "error"], ["free", "error"]])
    expect(rules(l, "fab-in-flow")).toEqual(["fab2"])
    expect(l.find((i) => i.id === "fab")!.message).toMatch(/pushes the bar/)
  })
  it("a layout of the free kind takes x,y", () => {
    const b = board("r", n({ id: "free", layoutMode: "NONE" }), n({ id: "c", p: "free", x: 10, y: 10 }))
    expect(rules(lintBoard({ board: b }), "xy-in-flow")).toEqual([])
  })
  it("padding on a text, and the text sizes", () => {
    const b = board("r", text("t1", { paddingLeft: 16 }), text("t2", { style: { fontSize: 11 } }), text("t3", { style: { fontSize: 12 } }), text("t4", { style: { fontSize: 14 } }))
    const l = lintBoard({ board: b })
    expect(rules(l, "pad-on-text")).toEqual(["t1"])
    expect(l.filter((i) => i.rule === "font-size").map((i) => [i.id, i.severity])).toEqual([["t2", "error"], ["t3", "warn"]])
  })
  it("off-scale spacing, radius, font and icon sides are one warning per kind; the scales (and a pill) pass", () => {
    const bad = board("r", n({ id: "a", paddingLeft: 10, paddingTop: 14, itemSpacing: 6, cornerRadius: 11, w: 30, h: 30 }), text("t", { style: { fontSize: 15 } }))
    const l = lintBoard({ board: bad }).filter((i) => i.rule === "off-scale")
    expect(l).toHaveLength(4)
    expect(l.every((i) => i.severity === "warn")).toBe(true)
    expect(l.map((i) => i.message).join("\n")).toMatch(/spacing off the scale: 10.*14.*6|spacing off the scale/)
    const good = board("r", n({ id: "a", paddingLeft: 16, paddingTop: 12, itemSpacing: 8, cornerRadius: 12, w: 32, h: 32 }), n({ id: "pill", cornerRadius: 22, w: 44, h: 44 }), text("t", { style: { fontSize: 14 } }))
    expect(lintBoard({ board: good }).filter((i) => i.rule === "off-scale")).toEqual([])
  })
  it("a button that goes nowhere warns; with a link, a binding or a pressable parent it does not", () => {
    const b = board("r", n({ id: "dead", gora: { role: "button" } }), n({ id: "go", gora: { role: "button", go: "screen:a/b" } }), n({ id: "bind", gora: { role: "button", bind: "POST /x" } }), n({ id: "row", gora: { go: "screen:a/b" } }), n({ id: "in", p: "row", gora: { role: "button" } }))
    expect(rules(lintBoard({ board: b }), "tap-dead")).toEqual(["dead"])
  })
  it("three bare labels in a row are tabs without a target; two, or a role, are not", () => {
    const row = (ids: string[], o: Partial<CanvasNode> = {}) => board("r", n({ id: "row", layoutMode: "HORIZONTAL" }), ...ids.map((id) => text(id, { p: "row", ...o })))
    expect(rules(lintBoard({ board: row(["a", "b", "c"]) }), "touch")).toEqual(["a", "b", "c"])
    expect(rules(lintBoard({ board: row(["a", "b"]) }), "touch")).toEqual([])
    expect(rules(lintBoard({ board: row(["a", "b", "c"], { gora: { role: "tab", go: "x" } }) }), "touch")).toEqual([])
  })
})

describe("lint on measured boxes", () => {
  it("text and rounded cards on the screen edge are errors; padded content, a centred text and a full-bleed bar are not", () => {
    const b = board("r", text("flush"), text("padded"), text("mid", { style: { fontSize: 16, textAlignHorizontal: "CENTER" } }), n({ id: "card", cornerRadius: 16, fills: [{ type: "SOLID", color: "$surface" }] }), text("inner", { p: "card" }), n({ id: "bar", fills: [{ type: "SOLID", color: "$bg" }] }))
    const l = lintBoard({ board: b, boxes: { r: bx(0, 0, 390, 844), flush: bx(0, 56, 390, 16), padded: bx(16, 80, 358, 16), mid: bx(0, 100, 390, 16), card: bx(0, 120, 390, 80), inner: bx(0, 130, 390, 16), bar: bx(0, 200, 390, 60) } })
    expect(l.filter((i) => i.rule === "edge").map((i) => [i.id, i.severity])).toEqual([["flush", "error"], ["card", "error"]])
    expect(l.find((i) => i.id === "flush")!.message).toMatch(/starts at x=0/)
  })
  it("a node that leaves the screen deep in the tree is an error; the check does not report it twice", () => {
    const b = board("r", n({ id: "p" }), n({ id: "deep", p: "p" }))
    const boxes = { r: bx(0, 0, 390, 844), p: bx(16, 100, 358, 200), deep: bx(300, 100, 200, 40) }
    expect(rules(lintBoard({ board: b, boxes }), "overflow")).toEqual(["deep"])
    expect(rules(checkBoard({ board: b, doc: { boards: [b], variables: { collections: [] } }, boxes }), "overflow")).toEqual(["deep"])
  })
  it("children of one auto-layout lying over each other are an error; an absolute child is not a sibling in the flow", () => {
    const b = board("r", n({ id: "col", layoutMode: "VERTICAL" }), n({ id: "a", p: "col" }), n({ id: "b", p: "col" }), n({ id: "fab", p: "col", layoutPositioning: "ABSOLUTE" }))
    const boxes = { r: bx(0, 0, 390, 844), col: bx(0, 0, 390, 300), a: bx(16, 0, 358, 100), b: bx(16, 80, 358, 100), fab: bx(300, 60, 56, 56) }
    expect(lintBoard({ board: b, boxes }).filter((i) => i.rule === "auto-overlap").map((i) => i.id)).toEqual(["a"])
  })
  it("a button that hugs its text in a column warns", () => {
    const b = board("r", n({ id: "col", layoutMode: "VERTICAL", paddingLeft: 16, paddingRight: 16 }), n({ id: "btn", p: "col", type: "INSTANCE", componentId: "kit:Button", gora: { role: "button", go: "x" } }))
    expect(rules(lintBoard({ board: b, boxes: { r: bx(0, 0, 390, 844), col: bx(0, 0, 390, 200), btn: bx(16, 20, 120, 48) } }), "button-width")).toEqual(["btn"])
    expect(rules(lintBoard({ board: b, boxes: { r: bx(0, 0, 390, 844), col: bx(0, 0, 390, 200), btn: bx(16, 20, 358, 48) } }), "button-width")).toEqual([])
  })
  it("touch: a kit button or a link under 44 is an error now, a text row with no role too (wrapped, it passes)", () => {
    const b = board("r", n({ id: "btn", type: "INSTANCE", componentId: "kit:Chip", w: 80, h: 32 }), n({ id: "lnk", gora: { go: "screen:a/b" }, w: 60, h: 30 }))
    const issues = checkBoard({ board: b, doc: { boards: [b], variables: { collections: [] } }, boxes: { r: bx(0, 0, 390, 844), btn: bx(16, 10, 80, 32), lnk: bx(16, 60, 60, 30) } })
    expect(issues.filter((i) => i.rule === "touch").map((i) => [i.id, i.severity])).toEqual([["btn", "error"], ["lnk", "error"]])
  })
})

describe("lint across the boards of a page", () => {
  const screen = (id: string, tabY: number, extra: CanvasNode[] = []): { board: Board; boxes: Record<string, Box> } => {
    const items = [1, 2, 3, 4].map((i) => n({ id: `${id}i${i}`, p: `${id}tab` }))
    const b = board(id, n({ id: `${id}tab`, individualStrokeWeights: { top: 1, right: 0, bottom: 0, left: 0 } }), ...items, ...extra)
    const boxes: Record<string, Box> = { [id]: bx(0, 0, 390, 844), [`${id}tab`]: bx(0, tabY, 390, 80) }
    for (const i of items) boxes[i.id] = bx(0, tabY, 97, 80)
    return { board: b, boxes }
  }
  it("the tab bar that stands higher on one board is the error of that board", () => {
    const l = lintPage([screen("a", 764), screen("b", 764), screen("c", 708), screen("d", 764)])
    expect(l.map((i) => [i.board, i.rule, i.severity])).toEqual([["c", "inconsistent", "error"]])
    expect(l[0]!.message).toMatch(/56px above the bottom here and 0 on the other/)
  })
  it("the bottom edge is the place even when most boards have the bar pushed up", () => {
    const l = lintPage([screen("a", 708), screen("b", 708), screen("c", 708), screen("d", 764)])
    expect(l.map((i) => i.board)).toEqual(["a", "b", "c"])
  })
  it("a different height of the bar, and one bar only, are caught or quiet", () => {
    const c = screen("c", 764); c.boxes["ctab"] = bx(0, 744, 390, 100)
    expect(lintPage([screen("a", 764), screen("b", 764), c]).map((i) => i.board)).toEqual(["c"])
    expect(lintPage([screen("a", 764)])).toEqual([])
  })
  it("the buttons of a group stand one way on the page", () => {
    const grp = (id: string, mode: "HORIZONTAL" | "VERTICAL") => ({ board: board(id, n({ id: `${id}g`, layoutMode: mode }), n({ id: `${id}1`, p: `${id}g`, type: "INSTANCE", componentId: "kit:Button" }), n({ id: `${id}2`, p: `${id}g`, type: "INSTANCE", componentId: "kit:Button-secondary" })) })
    const l = lintPage([grp("a", "HORIZONTAL"), grp("b", "HORIZONTAL"), grp("c", "VERTICAL")])
    expect(l.map((i) => [i.board, i.severity])).toEqual([["c", "warn"]])
  })
})

describe("scenery and pages without pictures", () => {
  const img = { fills: [{ type: "IMAGE", imageRef: "media/a.webp", scaleMode: "FILL" }] } as Partial<CanvasNode>
  it("an absolute picture or a giant word may run off the screen; a button may not", () => {
    const b = board("r", n({ id: "pic", type: "RECTANGLE", layoutPositioning: "ABSOLUTE", ...img }), text("word", { layoutPositioning: "ABSOLUTE", style: { fontSize: 180 } }), n({ id: "btn", layoutPositioning: "ABSOLUTE", gora: { role: "button" } }))
    const boxes = { r: bx(0, 0, 390, 844), pic: bx(-60, 0, 600, 500), word: bx(-20, 300, 700, 200), btn: bx(360, 700, 120, 44) }
    expect(rules(lintBoard({ board: b, boxes }), "overflow").concat(rules(checkBoard({ board: b, doc: { boards: [b], variables: { collections: [] } } as never, boxes }), "overflow"))).not.toContain("pic")
    const all = [...lintBoard({ board: b, boxes }), ...checkBoard({ board: b, doc: { boards: [b], variables: { collections: [] } } as never, boxes })].filter((i) => i.rule === "overflow").map((i) => i.id)
    expect([...new Set(all)]).toEqual(["btn"])
  })
  it("three big flat boxes with no picture on the page are reported; one picture is enough to stop it", () => {
    const flat = (id: string): CanvasNode => n({ id, w: 300, h: 180, fills: [{ type: "SOLID", color: "$surface2" }] as never })
    expect(rules(lintBoard({ board: board("r", flat("a"), flat("b"), flat("c")) }), "flat-media")).toEqual(["a"])
    expect(rules(lintBoard({ board: board("r", flat("a"), flat("b"), flat("c"), n({ id: "p", type: "RECTANGLE", w: 300, h: 180, ...img })) }), "flat-media")).toEqual([])
  })
})
