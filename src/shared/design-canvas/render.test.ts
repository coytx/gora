import { describe, expect, it } from "vitest"
import { fixtureMedia, loadFixtures } from "./__tests__/fixtures"
import type { Board, CanvasNode } from "./model"
import { boardDocumentHtml, flattenResolved, nodeToHtml, renderBoard, resolveBoard, safeParts, type RNode } from "./render"
import { gradientCss, translatePath } from "./render-svg"

const fx = loadFixtures()
const opts = { doc: fx.doc, media: fixtureMedia }
const find = (n: RNode | string, id: string): RNode | null => {
  if (typeof n === "string") return null
  if (n.attrs?.["data-id"] === id) return n
  for (const c of n.children ?? []) { const r = find(c, id); if (r) return r }
  return null
}
const mini = (nodes: Array<Partial<CanvasNode> & { id: string; type: CanvasNode["type"] }>): Board => ({ header: { id: "r", name: "r", page: "p", x: 0, y: 0 }, nodes: [{ name: "r", w: 100, h: 100, ...nodes[0] } as CanvasNode, ...nodes.slice(1).map((n) => ({ name: n.id, p: "r", ...n }) as CanvasNode)] })

describe("renderBoard: one tree for the editor and the server", () => {
  it("is deterministic: the same board, theme and document give the same tree", () => {
    for (const id of ["1:1", "2:1", "3:1", "4:1", "5:1"]) expect(JSON.stringify(renderBoard(fx.board(id), opts))).toBe(JSON.stringify(renderBoard(fx.board(id), opts)))
  })
  it.each(["1:1", "2:1", "3:1"])("snapshot of the tree of board %s", (id) => {
    expect(renderBoard(fx.board(id), opts)).toMatchSnapshot()
  })

  it("auto-layout becomes flexbox: direction, wrap, gap, padding, alignment, hug, fill, fixed", () => {
    const t = renderBoard(fx.board("2:1"), opts)
    expect(find(t, "2:1")!.style).toMatchObject({ display: "flex", "flex-direction": "column", padding: "20px 16px 20px 16px", gap: "12px 0px", width: "390px", height: "844px", overflow: "hidden" })
    const header = find(t, "2:2")!.style!
    expect(header).toMatchObject({ display: "flex", "flex-direction": "row", "align-items": "center", gap: "0px 8px", height: "auto", "align-self": "stretch", position: "relative" })
    expect(find(t, "2:3")!.style).toMatchObject({ width: "40px", height: "40px", flex: "0 0 auto", "border-radius": "20px 20px 20px 20px" })
    expect(find(t, "2:4")!.style).toMatchObject({ flex: "1 1 0px", "min-width": "0", height: "24px" })
    const chips = find(t, "2:6")!.style!
    expect(chips).toMatchObject({ "flex-wrap": "wrap", "justify-content": "space-between", "align-content": "flex-start", gap: "8px 8px" })
    expect(find(t, "2:20")!.style).toMatchObject({ display: "grid", "grid-template-columns": "repeat(3,minmax(0,1fr))", "grid-template-rows": "repeat(2,auto)", gap: "8px 8px" })
    expect(find(t, "2:25")!.style).toMatchObject({ "grid-column": "2 / span 1", "grid-row": "2 / span 1", "justify-self": "stretch", height: "40px" })
  })

  it("an absolute child keeps its constraint: right 16, top 8; hug is max-content", () => {
    const t = renderBoard(fx.board("2:1"), opts)
    expect(find(t, "2:18")!.style).toMatchObject({ position: "absolute", right: "16px", top: "8px", width: "24px", height: "24px" })
    const b = mini([{ id: "r", type: "FRAME" }, { id: "a", type: "RECTANGLE", x: 10, y: 20, w: 30, h: 40, constraints: { horizontal: "CENTER", vertical: "STRETCH" } }, { id: "b", type: "RECTANGLE", x: 10, y: 20, w: 30, h: 40, constraints: { horizontal: "SCALE", vertical: "BOTTOM" } }])
    const rt = renderBoard(b)
    expect(find(rt, "a")!.style).toMatchObject({ left: "calc(50% + -40px)", width: "30px", top: "20px", bottom: "40px" })
    expect(find(rt, "b")!.style).toMatchObject({ left: "10%", width: "30%", bottom: "40px", height: "40px" })
  })

  it("paints: per-corner radius, stroke as box-shadow (inside, centre, outside), shadows, rotation, opacity, blur", () => {
    const t = renderBoard(fx.board("1:1"), opts)
    expect(find(t, "1:3")!.style!["border-radius"]).toBe("24px 4px 24px 4px")
    expect(find(t, "1:4")!.style!["box-shadow"]).toBe("inset 0 0 0 2px #111827")
    expect(find(t, "1:5")!.style!["box-shadow"]).toBe("0 0 0 1px #111827,inset 0 0 0 1px #111827")
    expect(find(t, "1:6")!.style!["box-shadow"]).toBe("0 0 0 2px #111827")
    expect(find(t, "1:7")!.style!["box-shadow"]).toBe("inset 0px -4px 8px 0px rgba(255,255,255,0.502),0px 6px 12px 0px rgba(0,0,0,0.349)")
    expect(find(t, "1:8")!.style!.opacity).toBe("0.5")
    expect(find(t, "1:9")!.style).toMatchObject({ transform: "rotate(-15deg)", "transform-origin": "0 0", left: "60px", top: "460px" })
    expect(find(t, "1:2")!.style!.background).toBe("linear-gradient(rgba(59,130,246,0.8),rgba(59,130,246,0.8))")
    expect(find(t, "1:10")!.style!["border-radius"]).toBe("50%")
  })

  it("fills: a linear gradient is exact, a radial one is an ellipse at the handle, images are layers, blur is a filter", () => {
    const t = renderBoard(fx.board("4:1"), opts)
    expect(find(t, "4:2")!.style!.background).toBe("linear-gradient(90deg,#ff0000 0%,#ffff00 50%,#00ff00 100%)")
    expect(find(t, "4:3")!.style!.background).toBe("radial-gradient(ellipse 85px 50px at 85px 50px,#ffffff 0%,#3b82f6 60%,#1e3a8a 100%)")
    // handles (0,0) (1,1) (0,1) on 170 x 100: the isolines are slanted, which CSS cannot say, so the gradient is an SVG layer over the blue
    expect((find(t, "4:4")!.children as RNode[]).slice(0, 2).map((c) => c.attrs!["data-fill"])).toEqual(["SOLID", "gradient-skewed"])
    const img = (find(t, "4:5")!.children![0] as RNode)
    expect(img.attrs!["data-fill"]).toBe("image")
    expect(img.style!["background-size"]).toBe("cover")
    expect(((find(t, "4:6")!.children![1]) as RNode).style!["background-size"]).toBe("contain")
    expect(find(t, "4:10")!.style!.filter).toBe("blur(4px)")
    expect(find(t, "4:11")!.style!["backdrop-filter"]).toBe("blur(6px)")
  })

  it("a diagonal linear gradient keeps its direction in a non-square box (the CSS angle comes from pixels)", () => {
    const css = gradientCss({ type: "GRADIENT_LINEAR", gradientStops: [{ position: 0, color: "#000000" }, { position: 1, color: "#ffffff" }], gradientHandlePositions: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }] }, 200, 100, (c) => c ?? null)!
    expect(css.startsWith("linear-gradient(116.565deg,")).toBe(true) // atan2(200, -100)
    expect(css).toMatch(/#000000 0%,#ffffff 100%\)$/)
  })

  it("masks: a shape mask clips what follows it; an alpha mask with a gradient becomes a mask-image", () => {
    const t = renderBoard(fx.board("4:1"), opts)
    const g1 = find(t, "4:7")!
    const wrap = g1.children!.find((c) => typeof c !== "string" && c.attrs?.["data-mask-group"]) as RNode
    expect(wrap.attrs!["data-mask-group"]).toBe("clip")
    expect(wrap.style!["clip-path"]).toBe("ellipse(40px 40px at 50px 50px)")
    expect(find(wrap, "4:9")).not.toBeNull()
    expect(find(g1, "4:8")).toBeNull() // the mask itself is not drawn
    const g2 = find(t, "4:13")!
    const alpha = g2.children!.find((c) => typeof c !== "string" && c.attrs?.["data-mask-group"]) as RNode
    expect(alpha.attrs!["data-mask-group"]).toBe("alpha")
    expect(alpha.style!["mask-image"]).toMatch(/^url\("data:image\/svg\+xml;base64,/)
  })

  it("text: runs become spans, line height and clamp are set, vertical alignment centres a fixed box", () => {
    const t = renderBoard(fx.board("3:1"), opts)
    const box = find(t, "3:2")!
    const inner = box.children![0] as RNode
    expect(inner.style).toMatchObject({ "font-size": "24px", "line-height": "32px", "text-align": "center", "letter-spacing": "0.5px", "white-space": "pre-wrap" })
    const kids = inner.children!
    expect(kids).toHaveLength(4)
    expect(kids[0]).toBe("Привет, мир! ")
    expect(kids[1]).toMatchObject({ tag: "span", style: { "font-weight": "700" }, children: ["Жирный"] })
    expect(kids[3]).toMatchObject({ tag: "span", style: { color: "#dc2626" }, children: ["цветной"] })
    expect((find(t, "3:4")!.children![0] as RNode).style).toMatchObject({ "-webkit-line-clamp": "2", overflow: "hidden", display: "-webkit-box" })
    expect(find(t, "3:5")!.style).toMatchObject({ display: "flex", "justify-content": "center", height: "100px" })
    expect((find(t, "3:6")!.children![0] as RNode).style!["white-space"]).toBe("pre")
  })

  it("vectors are SVG paths with the file's geometry and winding rule; strokes ride on them", () => {
    const t = renderBoard(fx.board("5:1"), opts)
    const tri = find(t, "5:2")!.children![0] as RNode
    expect(tri.tag).toBe("svg")
    const paths = tri.children!.filter((c): c is RNode => typeof c !== "string" && c.tag === "path")
    expect(paths[0]!.attrs).toMatchObject({ d: "M50 0L100 100L0 100L50 0Z", fill: "#f59e0b", "fill-rule": "nonzero" })
    expect(paths[1]!.attrs).toMatchObject({ stroke: "#92400e", "stroke-width": "4", fill: "none" })
    expect((find(t, "5:3")!.children![0] as RNode).children![0]).toMatchObject({ attrs: { "fill-rule": "evenodd" } })
  })

  it("components: an instance draws its component with the overrides, ids are I<instance>;<id>", () => {
    const t = renderBoard(fx.board("5:1"), opts)
    const label = find(t, "I5:20;5:13")!
    expect(label).not.toBeNull()
    expect(find(t, "I5:20;5:13")!.children).toEqual([expect.objectContaining({ children: ["Заказать"], style: expect.objectContaining({ color: "#fef08a" }) })])
    expect(find(t, "I5:21;5:14")!.children![0]).toMatchObject({ children: ["Оплатить"] })
    expect(find(t, "5:20")!.style).toMatchObject({ display: "flex", "justify-content": "center", "border-radius": "12px 12px 12px 12px" })
    const flat = flattenResolved(resolveBoard(fx.board("5:1"), opts)).map((x) => x.n.id)
    expect(flat).toEqual(expect.arrayContaining(["5:20", "I5:20;5:13", "5:21", "I5:21;5:14"]))
  })

  it("an instance with no stored size or fill takes them from its component; a loop does not hang", () => {
    const board: Board = { header: { id: "i", name: "i", page: "p", x: 0, y: 0 }, nodes: [{ id: "i", type: "FRAME", name: "i", w: 200, h: 200 }, { id: "inst", type: "INSTANCE", name: "inst", p: "i", x: 5, y: 6, componentId: "5:11" }] }
    const t = renderBoard(board, { doc: { boards: [board, fx.board("5:10")], variables: fx.doc.variables } })
    expect(find(t, "inst")!.style).toMatchObject({ width: "160px", height: "48px", left: "5px", top: "6px" })
    expect(find(t, "I" + "inst;5:13")).not.toBeNull()
    const loop: Board = { header: { id: "l", name: "l", page: "p", x: 0, y: 0 }, nodes: [{ id: "l", type: "COMPONENT", name: "l", w: 10, h: 10 }, { id: "li", type: "INSTANCE", name: "li", p: "l", componentId: "l", w: 5, h: 5 }] }
    expect(() => renderBoard(loop, { doc: { boards: [loop], variables: { collections: [] } } })).not.toThrow()
  })

  it("variables: the theme picks the mode, `$accent` of the v1 tokens resolves in both", () => {
    const light = renderBoard(fx.board("5:1"), { ...opts, theme: "light" })
    const dark = renderBoard(fx.board("5:1"), { ...opts, theme: "dark" })
    expect(find(light, "5:1")!.style!.background).toBe("linear-gradient(#ffffff,#ffffff)")
    expect(find(dark, "5:1")!.style!.background).toBe("linear-gradient(#111827,#111827)")
    expect(find(light, "5:30")!.style!.background).toBe("linear-gradient(#2563eb,#2563eb)")
    expect(find(dark, "5:30")!.style!.background).toBe("linear-gradient(#60a5fa,#60a5fa)")
    expect(find(light, "g1")!.style!.background).toBe("linear-gradient(#0034ff,#0034ff)")
    expect(find(dark, "g1")!.style!.background).toBe("linear-gradient(#5c7cff,#5c7cff)")
  })

  it("a hidden node stays (display none), a slice is not drawn, an unsupported node is a dashed box", () => {
    const b = mini([{ id: "r", type: "FRAME" }, { id: "h", type: "RECTANGLE", w: 5, h: 5, visible: false }, { id: "s", type: "SLICE", w: 5, h: 5 }, { id: "u", type: "UNSUPPORTED", w: 5, h: 5, ext: { _type: "WIDGET" } }])
    const t = renderBoard(b)
    expect(find(t, "h")!.style!.display).toBe("none")
    expect(find(t, "s")).toBeNull()
    expect(find(t, "u")!.attrs!["data-unsupported"]).toBe("WIDGET")
  })
})

describe("render safety: nothing from a file reaches a page as markup, script or a request", () => {
  const hostile = mini([
    { id: "r", type: "FRAME", fills: [{ type: "SOLID", color: "red;background:url(https://evil/x)" }] },
    { id: "t", type: "TEXT", w: 50, h: 20, characters: "<script>window.__gora_ran=1</script><img src=x onerror=alert(1)>", style: { fontFamily: "x';}</style><script>1</script>" } },
    { id: "i", type: "RECTANGLE", w: 10, h: 10, fills: [{ type: "IMAGE", imageRef: "https://evil.example/pixel.png" }, { type: "IMAGE", imageRef: "media/missing.png" }] },
    { id: "v", type: "VECTOR", w: 10, h: 10, fills: [{ type: "SOLID", color: "#ff0000" }], fillGeometry: [{ path: "javascript:alert(1)" }, { path: "M0 0L10 10Z" }, { path: "M0 0 </svg><script>1</script>" }] },
    { id: "k", type: "FRAME", w: 10, h: 10, gora: { icon: "<script>" }, effects: [{ type: "DROP_SHADOW", color: "url(javascript:1)", radius: 4 }] },
  ])
  const html = boardDocumentHtml(hostile, { fontCss: "" })
  it("escapes text, drops bad paths, colours, image refs and styles", () => {
    expect(html).not.toMatch(/<script|<img|javascript:|https?:\/\/(?!www\.w3\.org)/i)
    expect(html).not.toContain("url(")
    expect(html).toContain("&lt;script&gt;")
    expect(html).toContain('d="M0 0L10 10Z"')
    expect(html.match(/<path /g)?.length).toBe(1)
  })
  it("safeParts keeps only the allowed attributes and style values", () => {
    const n: RNode = { tag: "div", attrs: { "data-id": "a", onclick: "x()", src: "https://x/y.png", style: "x", id: "ok_1", d: "javascript:1" }, style: { color: "#fff", "background-image": 'url("https://evil")', width: "1px;position:fixed", "x y": "1", behavior: "expression(1)" } }
    expect(safeParts(n)).toEqual({ attrs: { "data-id": "a", id: "ok_1" }, style: { color: "#fff", width: "1pxposition:fixed" } })
    expect(nodeToHtml({ tag: "img", attrs: { src: "data:image/png;base64,AAAA" } })).toBe('<img src="data:image/png;base64,AAAA">')
    expect(nodeToHtml({ tag: "img", attrs: { src: "data:text/html;base64,AAAA" } })).toBe("<img>")
  })
  it("translates path coordinates for a mask and refuses a path with letters it does not know", () => {
    expect(translatePath("M0 0L10 10Z", 5, 7)).toBe("M5 7 L15 17 Z")
    expect(translatePath("M0 0 </svg>", 1, 1)).toBeNull()
  })
})

describe("the renderer draws what the model says", () => {
  const text = (extra: Partial<CanvasNode> = {}, style: Record<string, unknown> = {}) => mini([
    { id: "c", type: "FRAME", name: "c", w: 200, h: 100, layoutMode: "VERTICAL" },
    { id: "t", type: "TEXT", name: "t", p: "c", characters: "Привет", style: { fontSize: 14, textAutoResize: "HEIGHT", ...style }, layoutSizingHorizontal: "FILL", ...extra },
  ])
  it("draws the padding of a text", () => {
    const t = find(renderBoard(text({ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 4 }) as Board), "t")!
    expect(t.style!.padding).toBe("4px 16px 4px 16px")
    expect(find(renderBoard(text() as Board), "t")!.style!.padding).toBeUndefined()
  })
  it("line height by size when none is given: air for small text, less for big", () => {
    const lh = (size: number, st: Record<string, unknown> = {}) => (find(renderBoard(text({}, { fontSize: size, ...st }) as Board), "t")!.children![0] as RNode).style!["line-height"]
    expect(lh(12)).toBe("16px")
    expect(lh(14)).toBe("20.5px")
    expect(lh(16)).toBe("23px")
    expect(lh(18)).toBe("23.5px")
    expect(lh(24)).toBe("29px")
    expect(lh(16, { lineHeightPx: 30 })).toBe("30px")
  })
  it("the font stack is Geist with PT Sans behind it, and older boards that name PT Sans are drawn the same way", () => {
    const f = (family: string) => JSON.stringify(renderBoard(text({}, { fontFamily: family }) as Board)).match(/font-family":"[^"]+/g)
    expect(f("PT Sans")!.every((x) => x === `font-family":"'Geist', 'PT Sans'`)).toBe(true)
    expect(f("Geist")!.every((x) => x === `font-family":"'Geist', 'PT Sans'`)).toBe(true)
  })
  it("an icon's stroke thins with its size, and its own weight wins", () => {
    const icon = (w: number, extra: Partial<CanvasNode> = {}) => mini([{ id: "i", type: "FRAME", name: "i", w, h: w, gora: { icon: "home" }, strokes: [{ type: "SOLID", color: "#000000" }], ...extra }])
    const sw = (b: Board) => JSON.stringify(renderBoard(b)).match(/"stroke-width":"([\d.]+)"/)![1]
    expect(sw(icon(16))).toBe("1.5")
    expect(sw(icon(24))).toBe("1.75")
    expect(sw(icon(40))).toBe("2")
    expect(sw(icon(24, { strokeWeight: 2.5 }))).toBe("2.5")
  })
})
