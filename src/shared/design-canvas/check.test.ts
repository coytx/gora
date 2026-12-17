import { describe, expect, it } from "vitest"
import { applySafeFixes, checkBoard, contrastRatio } from "./check"
import type { Board, CanvasNode } from "./model"

const root = (over: Partial<CanvasNode> = {}): CanvasNode => ({ id: "r", type: "FRAME", name: "r", w: 390, h: 400, ...over }) as CanvasNode
const board = (...kids: CanvasNode[]): Board => ({ header: { id: "r", name: "r", page: "p", x: 0, y: 0 }, nodes: [root(), ...kids.map((k) => ({ p: "r", ...k }) as CanvasNode)] })
const text = (id: string, color: string, over: Partial<CanvasNode> = {}): CanvasNode => ({ id, type: "TEXT", name: id, x: 0, y: 0, w: 100, h: 20, characters: "Текст", fills: [{ type: "SOLID", color }], style: { fontFamily: "PT Sans", fontSize: 16 }, ...over }) as CanvasNode
const doc = (b: Board) => ({ boards: [b], variables: { collections: [] } })

describe("contrast", () => {
  it("is the WCAG ratio: black on white is 21, grey on white is below 4.5", () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 0)
    expect(contrastRatio([238, 238, 238], [255, 255, 255])).toBeLessThan(1.2)
  })
  it("flags a pale text on the page and on a dark card, in the theme where it fails, and the fix picks a token that passes in both", () => {
    const b = board(text("pale", "#eeeeee"), { id: "card", type: "FRAME", name: "card", x: 0, y: 40, w: 100, h: 40, fills: [{ type: "SOLID", color: "#101010" }] } as CanvasNode, text("on-dark", "#222222", { p: "card" }))
    const issues = checkBoard({ board: b, doc: doc(b) })
    expect(issues.filter((i) => i.rule === "contrast").map((i) => i.id).sort()).toEqual(["on-dark", "pale"])
    const fixed = applySafeFixes(b, issues)
    expect(fixed.fixed.length).toBe(2)
    expect(checkBoard({ board: fixed.board, doc: doc(fixed.board) }).filter((i) => i.rule === "contrast")).toEqual([])
  })
  it("large text needs 3:1 only; a gradient behind makes it unknown, not a failure", () => {
    const b = board(text("big", "#8a8a8a", { style: { fontFamily: "PT Sans", fontSize: 32 } }), { id: "g", type: "FRAME", name: "g", x: 0, y: 40, w: 100, h: 40, fills: [{ type: "GRADIENT_LINEAR", gradientStops: [{ position: 0, color: "#000000" }, { position: 1, color: "#ffffff" }], gradientHandlePositions: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }] }] } as CanvasNode, text("on-grad", "#777777", { p: "g" }))
    expect(checkBoard({ board: b, doc: doc(b), themes: ["light"] }).filter((i) => i.rule === "contrast")).toEqual([])
  })
})

describe("tokens, components, links", () => {
  it("an unknown token gets the nearest known one as a safe fix", () => {
    const b = board({ id: "x", type: "RECTANGLE", name: "x", x: 0, y: 0, w: 10, h: 10, fills: [{ type: "SOLID", color: "$mutd" }], strokes: [{ type: "SOLID", color: "$zzzzzz" }] } as CanvasNode)
    const issues = checkBoard({ board: b, doc: doc(b) }).filter((i) => i.rule === "unknown-token")
    expect(issues).toHaveLength(2)
    expect(issues[0]!.fix?.patch.fills).toEqual([{ type: "SOLID", color: "$muted" }])
    expect(issues[1]!.fix).toBeUndefined()
  })
  it("an instance of a missing component, a pending link and an unknown icon are reported", () => {
    const b = board({ id: "i", type: "INSTANCE", name: "i", componentId: "nope" } as CanvasNode, { id: "g", type: "FRAME", name: "g", x: 0, y: 0, w: 10, h: 10, gora: { go: "screen:web/x", icon: "banana" } } as CanvasNode)
    const rules = checkBoard({ board: b, doc: doc(b) }).map((i) => i.rule)
    expect(rules).toEqual(expect.arrayContaining(["unknown-component", "link", "icon"]))
  })
})

describe("layout rules (with measured boxes)", () => {
  const box = (x: number, y: number, w: number, h: number) => ({ x, y, w, h })
  it("overflow: a child outside the screen is an error with the amount; inside is fine", () => {
    const b = board({ id: "a", type: "RECTANGLE", name: "a" } as CanvasNode, { id: "b", type: "RECTANGLE", name: "b" } as CanvasNode)
    const issues = checkBoard({ board: b, doc: doc(b), boxes: { r: box(0, 0, 390, 400), a: box(0, 380, 100, 60), b: box(10, 10, 100, 60) } })
    expect(issues.filter((i) => i.rule === "overflow")).toMatchObject([{ id: "a", severity: "error" }])
    expect(issues[0]!.message).toMatch(/40px below/)
  })
  it("overlap: partial overlap of free siblings is flagged; containment is not", () => {
    const b = board({ id: "a", type: "RECTANGLE", name: "a" } as CanvasNode, { id: "b", type: "RECTANGLE", name: "b" } as CanvasNode, { id: "c", type: "RECTANGLE", name: "c" } as CanvasNode)
    const issues = checkBoard({ board: b, doc: doc(b), boxes: { r: box(0, 0, 390, 400), a: box(0, 0, 100, 100), b: box(60, 60, 100, 100), c: box(10, 10, 20, 20) } })
    expect(issues.filter((i) => i.rule === "overlap").map((i) => i.id)).toEqual(["a"])
  })
  it("touch: a pressable thing under 44 is flagged and gets a min-size fix; text gets none", () => {
    const b = board({ id: "btn", type: "FRAME", name: "btn", gora: { role: "button" } } as CanvasNode, text("lnk", "#000000", { gora: { role: "link" } }))
    const issues = checkBoard({ board: b, doc: doc(b), boxes: { r: box(0, 0, 390, 400), btn: box(0, 0, 30, 40), lnk: box(0, 50, 80, 20) } }).filter((i) => i.rule === "touch")
    expect(issues.map((i) => i.id)).toEqual(["btn", "lnk"])
    expect(issues[0]!.fix?.patch).toEqual({ minWidth: 44, minHeight: 44 })
    expect(issues[1]!.fix).toBeUndefined()
  })
  it("text-overflow: a fixed box shorter than its text; a hugging text is never cut", () => {
    const b = board(text("t", "#000000", { style: { fontFamily: "PT Sans", fontSize: 16, textAutoResize: "NONE" } }), text("u", "#000000", { style: { fontFamily: "PT Sans", fontSize: 16, textAutoResize: "HEIGHT" } }))
    const issues = checkBoard({ board: b, doc: doc(b), boxes: { r: box(0, 0, 390, 400), t: box(0, 0, 100, 20), u: box(0, 30, 100, 43) }, text: { t: { sw: 100, sh: 60, cw: 100, ch: 20 }, u: { sw: 100, sh: 45, cw: 100, ch: 43 } } }).filter((i) => i.rule === "text-overflow")
    expect(issues.map((i) => i.id)).toEqual(["t"])
    expect(issues[0]!.fix?.patch).toMatchObject({ style: { textAutoResize: "HEIGHT" } })
  })
  it("without boxes the layout rules are skipped and the answer says so", () => {
    const b = board({ id: "a", type: "RECTANGLE", name: "a", x: 0, y: 500, w: 10, h: 10 } as CanvasNode)
    const issues = checkBoard({ board: b, doc: doc(b) })
    expect(issues.map((i) => i.rule)).toEqual(["size"])
  })
})

describe("the stand-in hint for fonts", () => {
  const hints = (b: Board, fonts?: string[]) => checkBoard({ board: b, doc: { boards: [b], variables: { collections: [] } }, ...(fonts ? { fonts } : {}) }).filter((i) => i.rule === "font")
  it("PT Sans and Geist are embedded; another family is a hint unless the project carries it", () => {
    const t = (id: string, family: string) => text(id, "#000000", { style: { fontFamily: family, fontSize: 16 } })
    const b = board(t("a", "PT Sans"), t("g", "Geist"), t("i", "Inter"))
    expect(hints(b).map((i) => i.id)).toEqual(["i"])
    expect(hints(b, ["Inter"])).toEqual([])
  })
})
