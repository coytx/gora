import { describe, expect, it } from "vitest"
import { colorResolver } from "./variables"
import { compactNode, compactTree, expandScene, parentOf, tokenizeLine, type CompactCtx, type ExpandCtx } from "./compact"
import { loadFixtures } from "./__tests__/fixtures"
import { nodeLine } from "./format"
import type { CanvasNode } from "./model"

const mk = (): ExpandCtx => {
  const used = new Set<string>()
  const counters: Record<string, number> = {}
  return {
    newId: (p) => { let id: string; do { counters[p] = (counters[p] ?? 0) + 1; id = `${p}${counters[p]}` } while (used.has(id)); used.add(id); return id },
    claimId: (id) => { let r = id, k = 2; while (used.has(r)) r = `${id}-${k++}`; used.add(r); return r },
    boardRef: (ref) => (ref === "screen:web/cart" ? { id: "B2", screen: "screen:web/cart" } : ref === "Каталог" ? { id: "B3" } : null),
    boardRefOf: (id) => (id === "B2" ? "screen:web/cart" : id === "B3" ? "Каталог" : null),
    vars: ["bg", "fg", "muted", "accent"],
  }
}
const cctx: CompactCtx = { boardRef: mk().boardRef, boardRefOf: mk().boardRefOf }

const SCENE = `frame #f1 Каталог 390x844 col pad=56,16,16 gap=12 fill=$bg clip
  text #t1 "Свежий хлеб" font="PT Sans"/700/28
  row #r1 gap=8 wrap
    text "Все" c=$muted
  rect #img1 358x180 r=12 fill=lin(90,#fff,#000)
  rect #b1 w=fill h=48 r=12 fill=$accent shadow=0,4,12,#0003 go=screen:web/cart anim=push-left ms=300 ease=out role=button`

describe("tokenizer", () => {
  it("keeps quotes, brackets and spaces inside values", () => {
    expect(tokenizeLine(`text "a b" label="Все время" fill=lin(90, #fff, #000) raw={"a":1}`).map((t) => `${t.kind}:${t.key ?? ""}:${t.text}`)).toEqual(["word::text", "str::a b", "kv:label:Все время", "kv:fill:lin(90, #fff, #000)", `kv:raw:{"a":1}`])
  })
})

describe("expand", () => {
  it("builds nodes with context defaults", () => {
    const r = expandScene(SCENE, mk())
    expect(r.errors).toEqual([])
    const by = Object.fromEntries(r.nodes.map((n) => [n.id, n]))
    expect(by.f1).toMatchObject({ type: "FRAME", name: "Каталог", w: 390, h: 844, layoutMode: "VERTICAL", paddingTop: 56, paddingLeft: 16, itemSpacing: 12, clipsContent: true })
    expect(by.t1).toMatchObject({ p: "f1", layoutSizingHorizontal: "FILL", style: { fontFamily: "PT Sans", fontWeight: 700, fontSize: 28, textAutoResize: "HEIGHT" } })
    expect(by.r1).toMatchObject({ layoutMode: "HORIZONTAL", layoutWrap: "WRAP", layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG" })
    expect(by.b1!.interactions).toEqual([{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: "B2", navigation: "NAVIGATE", transition: { type: "PUSH", direction: "LEFT", duration: 0.3, easing: { type: "EASE_OUT" } } }] }])
    expect(by.b1!.gora).toEqual({ go: "screen:web/cart", role: "button" })
  })
  it("reports every problem at once with hints, and survives", () => {
    const r = expandScene(`frame 100x100\n  rext 10x10\n  rect 10x10 fil=#fff r=abc fill=#zzz\n  text\n  rect 5x5 fill=$acent`, mk())
    expect(r.errors.map((e) => e.line)).toEqual([2, 3, 3, 4])
    expect(r.errors[0]!.hint).toMatch(/rect/)
    expect(r.warnings.some((w) => w.message.includes("unknown key fil") && /fill/.test(w.hint ?? ""))).toBe(true)
    expect(r.warnings.some((w) => w.hint === "did you mean $accent?")).toBe(true)
  })
  it("accepts forgiving units, colours and Figma names", () => {
    const r = expandScene(`rect #a 10px x 5 w=12px h=8 fill=rgb(255,0,0) layoutPositioning=absolute`, mk())
    expect(r.nodes[0]).toMatchObject({ w: 12, h: 8, layoutPositioning: "ABSOLUTE", fills: [{ type: "SOLID", color: "#ff0000" }] })
  })
  it("renames an id that is taken", () => {
    const ctx = mk()
    expandScene(`frame #a 10x10`, ctx)
    const r = expandScene(`frame #a 10x10`, ctx)
    expect(r.nodes[0]!.id).toBe("a-2")
    expect(r.idMap.a).toBe("a-2")
  })
})

describe("compact is the inverse of expand", () => {
  it("a normalised scene expands and compacts to itself", () => {
    const n = expandScene(SCENE, mk()).nodes
    const text = compactTree(n, { ...cctx, lossless: false })
    const again = compactTree(expandScene(text, mk()).nodes, { ...cctx, lossless: false })
    expect(again).toBe(text)
    expect(text.split("\n")).toHaveLength(6)
  })
  it("expand(compact(node)) == node for every node of the fixtures (lossless)", () => {
    const fx = loadFixtures()
    let count = 0
    for (const b of fx.doc.boards) {
      const byId = new Map(b.nodes.map((n) => [n.id, n]))
      for (const n of b.nodes) {
        const p = n.p ? byId.get(n.p) : undefined
        const parent = p ? parentOf(p) : null
        const line = compactNode(n, cctx, parent)
        const back = expandScene(line, { newId: () => n.id, claimId: (id) => id, boardRef: cctx.boardRef, boardRefOf: cctx.boardRefOf }, { parent })
        expect(back.errors, line).toEqual([])
        const node = back.nodes[0] as CanvasNode
        const want = { ...n } as Record<string, unknown>
        delete want.p
        const got = { ...node } as unknown as Record<string, unknown>
        delete got.p
        // compare through the canonical parser so key order and defaults do not matter
        const norm = (o: Record<string, unknown>) => nodeLine(o as unknown as CanvasNode)
        expect(norm(got), line).toBe(norm(want))
        count++
      }
    }
    expect(count).toBeGreaterThan(70)
  })
})

describe("the engine does not swallow what it is given", () => {
  const expand = (scene: string, parent?: { type: "FRAME"; layout: "VERTICAL" | "HORIZONTAL" | null }) => expandScene(scene, mk(), parent ? { parent } : {})
  it("x,y inside an auto-layout parent make the node absolute, and say so", () => {
    const r = expand(`frame #f col 390x800\n  frame #fab 318,692 56x56 r=28\n  frame #ok abs 10,10 20x20\n  text #t "Привет"`)
    expect(r.errors).toEqual([])
    expect(r.nodes.find((n) => n.id === "fab")).toMatchObject({ layoutPositioning: "ABSOLUTE", x: 318, y: 692 })
    expect(r.nodes.find((n) => n.id === "t")!.layoutPositioning).toBeUndefined()
    expect(r.warnings.filter((w) => /x,y inside an auto-layout parent/.test(w.message))).toHaveLength(1)
    // a frame that is not auto-layout keeps plain coordinates
    expect(expand(`frame #f 390x800\n  rect #r 10,10 20x20`).nodes[1]!.layoutPositioning).toBeUndefined()
  })
  it("the node that was made absolute prints with abs and its coordinates and expands to the same node", () => {
    const r = expand(`frame #f col 390x800\n  frame #fab 318,692 56x56 r=28`)
    const line = compactNode(r.nodes[1]!, {}, { type: "FRAME", layout: "VERTICAL" })
    expect(line).toContain("abs")
    expect(line).toContain("318,692")
    expect(line).not.toMatch(/raw=/)
  })
  it("a text takes the default font Geist; pad on a text stays in the node (the renderer draws it)", () => {
    const r = expand(`frame #f col 390x800\n  text #t "Привет" pad=0,16`)
    expect(r.nodes[1]).toMatchObject({ paddingLeft: 16, paddingRight: 16, paddingTop: 0, style: { fontFamily: "Geist" } })
  })
  it("says what the renderer cannot do: pad and gap on a frame without a direction, a stroke on a text, a font that is not on the page", () => {
    const warn = (scene: string, fonts?: string[]) => expandScene(scene, { ...mk(), ...(fonts ? { fonts } : {}) }).warnings.map((w) => w.message)
    expect(warn(`frame #f 390x800 pad=16 gap=8`).some((m) => /without a direction/.test(m))).toBe(true)
    expect(warn(`frame #f col 390x800 pad=16`).some((m) => /without a direction/.test(m))).toBe(false)
    expect(warn(`frame #f col 390x800\n  text "a" stroke=$border/1/in`).some((m) => /no stroke or radius/.test(m))).toBe(true)
    expect(warn(`frame #f col 390x800\n  text "a" font=Lobster/400/16`, ["Inter"]).some((m) => /Lobster is not on the page/.test(m))).toBe(true)
    expect(warn(`frame #f col 390x800\n  text "a" font=Inter/400/16`, ["Inter"]).some((m) => /not on the page/.test(m))).toBe(false)
    expect(warn(`frame #f col 390x800\n  text "a" font=Lobster/400/16`).some((m) => /not on the page/.test(m))).toBe(false)
  })
})

describe("size words", () => {
  const first = (scene: string) => expandScene(scene, mk()).nodes
  it("pad, gap and r take words and numbers together", () => {
    const f = first(`frame #f col 100x100 pad=m,l gap=s r=xl`)[0]!
    expect(f).toMatchObject({ paddingTop: 12, paddingRight: 16, paddingBottom: 12, paddingLeft: 16, itemSpacing: 8, cornerRadius: 18 })
    expect(first(`rect #r 10x10 r=full`)[0]!.cornerRadius).toBe(999)
    expect(first(`frame #f col 100x100 pad=24,xs,0,8`)[0]).toMatchObject({ paddingTop: 24, paddingRight: 4, paddingBottom: 0, paddingLeft: 8 })
  })
  it("an unknown word is an error that lists the words", () => {
    const r = expandScene(`frame #f col 100x100 pad=huge`, mk())
    expect(r.errors[0]!.message).toMatch(/"huge" is not a size word/)
    expect(r.errors[0]!.hint).toMatch(/xs s m l xl/)
    expect(expandScene(`frame #f col 100x100 shadow=deep`, mk()).errors[0]!.hint).toMatch(/soft\|float/)
  })
  it("shadow=soft|float write drop shadows", () => {
    const e = first(`rect #r 10x10 shadow=float`)[0]!.effects!
    expect(e).toHaveLength(2)
    expect(e.every((x) => x.type === "DROP_SHADOW")).toBe(true)
  })
  it("t= is a text style: Geist, size, weight, line height, and the muted colour for sub and cap; a later c= wins; t= as text still works", () => {
    const sub = first(`frame #f col 100x100\n  text #t "Подпись" t=sub`)[1]!
    expect(sub.style).toMatchObject({ fontFamily: "Geist", fontSize: 14, fontWeight: 400, lineHeightPx: 20, lineHeightUnit: "PIXELS" })
    expect(sub.fills).toEqual([{ type: "SOLID", color: "$muted" }])
    const over = first(`frame #f col 100x100\n  text #t "X" c=$accent t=title`)[1]!
    expect(over.fills).toEqual([{ type: "SOLID", color: "$accent" }])
    expect(over.style).toMatchObject({ fontSize: 24, fontWeight: 600 })
    expect(first(`frame #f col 100x100\n  text #t t=hello`)[1]!.characters).toBe("hello")
    expect(expandScene(`frame #f col 100x100\n  text #t "x" t=nope`, mk()).errors).toEqual([])
  })
  it("a node with a named style prints as t=name, the muted colour is not printed twice, and it expands back to the same node", () => {
    const r = expandScene(`frame #f col 390x800\n  text #t "Подпись" t=sub\n  text #u "Заголовок" t=title c=$accent`, mk())
    const p = { type: "FRAME" as const, layout: "VERTICAL" as const }
    const a = compactNode(r.nodes[1]!, cctx, p), b = compactNode(r.nodes[2]!, cctx, p)
    expect(a).toContain("t=sub")
    expect(a).not.toContain("c=$muted")
    expect(b).toContain("t=title")
    expect(b).toContain("c=$accent")
    for (const [n, line] of [[r.nodes[1]!, a], [r.nodes[2]!, b]] as const) {
      const back = expandScene(line, { ...mk(), newId: () => n.id, claimId: (i) => i }, { parent: p }).nodes[0] as CanvasNode
      expect({ ...back, p: undefined }).toEqual({ ...n, p: undefined })
    }
  })
})

describe("gradient stops with an opacity", () => {
  it("a token keeps following the theme, a hex becomes #rrggbbaa", () => {
    const used = new Set<string>()
    let i = 0
    const r = expandScene("frame #s 390x800\n  rect #x abs 0,0 10x10 fill=lin(180,$bg/0,$bg)\n  rect #y abs 0,0 10x10 fill=rad(#ffb36b,#ffb36b/0)", { newId: (p: string) => `${p}${++i}`, claimId: (id: string) => { used.add(id); return id } } as never)
    expect(r.errors).toEqual([])
    const stops = (id: string) => (r.nodes.find((n) => n.id === id)!.fills![0] as { gradientStops: Array<{ color: string }> }).gradientStops.map((s) => s.color)
    expect(stops("x")).toEqual(["$bg/0", "$bg"])
    expect(stops("y")).toEqual(["#ffb36b", "#ffb36b00"])
    expect(colorResolver(undefined, "dark").hex("$bg/0.5")).toMatch(/^#[0-9a-f]{6}80$/)
  })
})
