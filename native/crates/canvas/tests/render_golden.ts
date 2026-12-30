// Golden dump for tests/render_parity.rs: render, check, lint, load and page lint of the TypeScript over the fixtures, the real project and seeded fuzz boards.
// Run: ts.sh crates/canvas/tests/render_golden.ts   (writes /golden/canvas-render/)
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { renderBoard, boardDocumentHtml, renderNodeRoot } from "/src/src/shared/design-canvas/render"
import { parseBoard, serializeBoard, parseVariables, serializeVariables } from "/src/src/shared/design-canvas/format"
import { checkBoard, applySafeFixes, contrastRatio } from "/src/src/shared/design-canvas/check"
import { lintPage } from "/src/src/shared/design-canvas/lint"
import { modelBoxes } from "/src/src/shared/design-canvas/geometry"
import { CANVAS_ICONS } from "/src/src/shared/design-canvas/canvas-icons"
import { loadFixtures, loadUnknown, fixtureMedia, FIXTURE_IMAGE_REF } from "/src/src/shared/design-canvas/__tests__/fixtures"

const OUT = "/golden/canvas-render"
fs.mkdirSync(OUT, { recursive: true })
const fd = fs.openSync(`${OUT}/cases.jsonl`, "w")
const emit = (o: unknown) => fs.writeSync(fd, JSON.stringify(o) + "\n")
const sha = (s: string) => createHash("sha1").update(Buffer.from(s, "utf8")).digest("hex")

let seed = 20261225
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const int = (n: number) => Math.floor(rnd() * n)
const pick = <T>(a: readonly T[]): T => a[int(a.length)]!
const chance = (p: number) => rnd() < p

interface Doc { id: string; boards: any[]; variables: any; media: (s: string) => string | null }
const counts: Record<string, number> = {}
const count = (k: string) => (counts[k] = (counts[k] ?? 0) + 1)

function renderCases(doc: Doc, i: number, theme: "light" | "dark", fonts: string[], full: boolean) {
  const board = doc.boards[i]
  const opts: any = { theme, doc: { boards: doc.boards, variables: doc.variables }, media: doc.media, fonts }
  const c: any = { k: "render", doc: doc.id, board: i, theme, fonts }
  try {
    const tree = JSON.stringify(renderBoard(board, opts))
    const html = boardDocumentHtml(board, { ...opts, fontCss: "/*f*/" })
    c.tree = sha(tree); c.html = sha(html); c.len = html.length
    if (full) { c.treeText = tree; c.htmlText = html }
  } catch (e) { c.error = String(e); count("renderThrew") }
  emit(c); count("render")
}

function jitter(board: any): { boxes: any; text: any } {
  const boxes: any = {}
  const text: any = {}
  const wild = chance(0.5)
  for (const [id, b] of [...modelBoxes(board)] as [string, any][]) {
    if (wild && chance(0.03)) continue
    const j = (v: number) => (wild && chance(0.15) ? v + (int(121) - 60) + (chance(0.3) ? 0.5 : 0) : v)
    boxes[id] = { x: j(b.x), y: j(b.y), w: j(b.w), h: j(b.h) }
  }
  for (const n of board.nodes) {
    if (n.type !== "TEXT" || !chance(0.7)) continue
    const b = boxes[n.id] ?? { w: 100, h: 20 }
    text[n.id] = { sw: b.w + pick([0, 0, 1, 1.5, 2, 30, -5]), sh: b.h + pick([0, 0, 1, 1.5, 2, 17.5, -3]), cw: b.w, ch: b.h }
  }
  return { boxes, text }
}

function checkCases(doc: Doc, i: number, measured: boolean, fonts: string[], themes?: string[]) {
  const board = doc.boards[i]
  const m = measured ? jitter(board) : null
  const c: any = { k: "check", doc: doc.id, board: i, fonts, boxes: m?.boxes ?? null, text: m?.text ?? null, themes: themes ?? null }
  try {
    const issues = checkBoard({ board, doc: { boards: doc.boards, variables: doc.variables }, ...(m ? { boxes: m.boxes, text: m.text } : {}), ...(themes ? { themes: themes as any } : {}), fonts } as any)
    c.out = JSON.stringify(issues)
    const r = applySafeFixes(structuredClone(board), issues)
    c.fixed = sha(JSON.stringify(r.fixed)); c.after = sha(serializeBoard(r.board))
    for (const x of issues) count(`rule:${x.rule}`)
  } catch (e) { c.error = String(e); count("checkThrew") }
  emit(c); count("check")
}

function pageCases(doc: Doc, indices: number[]) {
  const boards = indices.map((i) => ({ board: i, boxes: jitterBars(doc.boards[i]) }))
  const c: any = { k: "page", doc: doc.id, boards }
  try {
    const out = lintPage(boards.map((b) => ({ board: doc.boards[b.board], ...(b.boxes ? { boxes: b.boxes } : {}) })) as any)
    c.out = JSON.stringify(out)
    count(`pageIssues`); counts.pageIssues! += out.length - 1
  } catch (e) { c.error = String(e) }
  emit(c); count("page")
}
function jitterBars(board: any): any {
  if (chance(0.05)) return null
  const boxes: any = Object.fromEntries(modelBoxes(board))
  for (const id of Object.keys(boxes)) if (chance(0.08)) { const b = boxes[id]; boxes[id] = { x: b.x, y: b.y + pick([0, 1, -1, 20, 34.5]), w: b.w, h: b.h + pick([0, 0, 4, -4]) } }
  return boxes
}

function emitDoc(id: string, texts: string[], variablesText: string | null, mediaNames: string[] | null, media: (s: string) => string | null, extra: any = {}): Doc {
  const boards = texts.map((t) => parseBoard(t).board).filter(Boolean) as any[]
  emit({ k: "doc", id, ...(extra.files ? { files: extra.files } : { boards: texts }), variables: variablesText, media: mediaNames, ...(extra.mediaMap ? { mediaMap: extra.mediaMap } : {}) })
  count("doc")
  return { id, boards, variables: parseVariables(variablesText), media }
}
const stub = (names: Set<string>) => (s: string) => (names.has(s) ? `data:stub,${s}` : null)

// ---- the fixtures ----
function fixtures() {
  const fx = loadFixtures()
  const map = { [FIXTURE_IMAGE_REF]: fixtureMedia(FIXTURE_IMAGE_REF)! }
  const unknown = loadUnknown()
  for (const [id, d] of [["fixtures", fx.doc], ["unknown", unknown.doc]] as const) {
    const texts = d.boards.map((b: any) => serializeBoard(b))
    const doc = emitDoc(id, texts, serializeVariables(d.variables), null, fixtureMedia, { mediaMap: map })
    doc.boards.forEach((b: any, i: number) => {
      for (const theme of ["light", "dark"] as const) for (const fonts of [[], ["Inter", "Roboto"]]) renderCases(doc, i, theme, fonts, true)
      checkCases(doc, i, false, [])
      for (let r = 0; r < 6; r++) checkCases(doc, i, true, r % 2 ? ["Inter"] : [])
      for (const n of b.nodes) if (n.type === "COMPONENT" || n.type === "COMPONENT_SET" || chance(0.15)) nodeCase(doc, n.id)
    })
    for (let r = 0; r < 4; r++) pageCases(doc, doc.boards.map((_: any, i: number) => i))
  }
}
function nodeCase(doc: Doc, nodeId: string) {
  const theme = chance(0.5) ? "light" : "dark"
  const c: any = { k: "node", doc: doc.id, node: nodeId, theme }
  try {
    const r = renderNodeRoot({ boards: doc.boards, variables: doc.variables }, nodeId, { theme: theme as any, media: doc.media })
    c.tree = r ? sha(JSON.stringify(r.tree)) : null
  } catch (e) { c.error = String(e) }
  emit(c); count("node")
}

// ---- the real project ----
function real() {
  const root = "/data/sample-design/canvas"
  const files: string[] = []
  for (const page of fs.readdirSync(`${root}/pages`).sort()) for (const f of fs.readdirSync(`${root}/pages/${page}`).sort()) if (f.endsWith(".jsonl")) files.push(`pages/${page}/${f}`)
  const kept = files.filter((f) => parseBoard(fs.readFileSync(`${root}/${f}`, "utf8")).board)
  const names = fs.readdirSync(`${root}/media`).sort().map((n) => `media/${n}`)
  const variablesText = fs.readFileSync(`${root}/variables.json`, "utf8")
  const emitted = emitDoc("sample", kept.map((f) => fs.readFileSync(`${root}/${f}`, "utf8")), variablesText, names, stub(new Set(names)), { files: kept })
  const brand = emitted.variables.collections.find((c: any) => c.id === "gora:brand")
  const fonts = [...new Set((brand?.variables ?? []).filter((v: any) => v.name.startsWith("font.")).map((v: any) => v.values[brand.defaultModeId]))].filter((v) => typeof v === "string") as string[]
  emitted.boards.forEach((b: any, i: number) => {
    renderCases(emitted, i, "light", fonts, false)
    renderCases(emitted, i, "dark", fonts, false)
    if (i % 3 === 0) renderCases(emitted, i, "light", [], false)
    checkCases(emitted, i, true, fonts)
    if (i % 4 === 0) checkCases(emitted, i, false, [])
    if (b.nodes[0].type === "COMPONENT" || (i % 20 === 0 && b.nodes.length > 3)) nodeCase(emitted, b.nodes[1 + int(b.nodes.length - 1)].id)
  })
  const pages = new Map<string, number[]>()
  emitted.boards.forEach((b: any, i: number) => pages.set(b.header.page, [...(pages.get(b.header.page) ?? []), i]))
  for (const list of pages.values()) pageCases(emitted, list)
  counts.sampleBoards = emitted.boards.length
}

// ---- seeded boards that reach what the real ones do not ----
const ICONS = Object.keys(CANVAS_ICONS)
const WORDS = ["Home", "Каталог", "Войти", "new", "12", "3 200+", "4K", "5м", "live", "новое", "Tab bar", "nav", "таб", "fab", "floating", "Chart", "график", "a b c", "<i>&\"'", "line\nbreak", "😀 face", "\ud800", "x\udc00y", "İstanbul", "ſ K", "segment", "chips", "filter", "banner", "", " ", "A very long label that goes past the limit of the row"]
const COLORS = ["#ff0000", "#16181d", "#ffffff", "#000000", "#88888880", "#3b82f6", "#f5f5f5cc", "$fg", "$bg", "$accent", "$muted", "$accnt", "$brand.primary", "$color/x-1", "$nothing"]
const NUMS = [0, 1, 2, 3, 4, 7, 8, 11, 12, 13, 14, 16, 17, 18, 19, 20, 23, 24, 25, 28, 32, 40, 44, 48, 49, 50, 96, 100, 160, 299.5, 320, 390, 999, 1000, 0.3333, 0.5, 1.0005, 2.675, 1200]
const num = () => (chance(0.1) ? -pick(NUMS) : chance(0.2) ? Math.round(rnd() * 100000) / 100 : pick(NUMS))
const size = () => (chance(0.05) ? 0 : chance(0.6) ? pick([8, 16, 20, 24, 31, 40, 44, 56, 88, 100, 150, 200, 280, 320, 358, 390]) : Math.round(rnd() * 4000) / 10)
const PATHS = ["M0 0L10 10Z", "M 1.5,2 C 3 4 5 6 7 8 S 9 10 11 12 Q1 2 3 4 T 5 6 A 5 5 0 0 1 10 10 H5 V6 h-1 v2 z", "m1 1 2 2 3 3 M4 4 l1 1", "M0 0", "M-1e3 .5.5 1-1", "bad <path>", "", "M1,,2 3", "L 1 2", "M0 0 H 1 2 3 V 4 5"]
const paint = (): any => {
  const type = pick(["SOLID", "SOLID", "SOLID", "GRADIENT_LINEAR", "GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND", "IMAGE", "EMOJI"])
  const p: any = { type }
  if (chance(0.15)) p.visible = chance(0.3)
  if (chance(0.25)) p.opacity = pick([0, 0.5, 1, 0.333, 0.01, 0.98, 2])
  if (chance(0.9)) p.color = pick(COLORS)
  if (type.startsWith("GRADIENT") && chance(0.9)) {
    p.gradientStops = Array.from({ length: int(4) }, () => ({ position: pick([0, 0.25, 0.5, 1, 1.2, -0.1, 0.3333]), color: pick(COLORS) }))
    if (chance(0.85)) p.gradientHandlePositions = Array.from({ length: chance(0.9) ? 3 : int(3) }, () => ({ x: pick([0, 0.5, 1, 0.2, 0.8, 1.3]), y: pick([0, 0.5, 1, 0.2, 0.9, -0.4]) }))
  }
  if (type === "IMAGE") {
    if (chance(0.8)) p.imageRef = pick(["media/yes-a.png", "media/yes-b.svg", "media/no.png", "fig:abc", "media/yes-\"q\".png"])
    if (chance(0.7)) p.scaleMode = pick(["FILL", "FIT", "TILE", "STRETCH"])
  }
  return p
}
const paints = () => Array.from({ length: chance(0.7) ? 1 : int(4) }, paint)
const effect = () => {
  const e: any = { type: pick(["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"]) }
  if (chance(0.1)) e.visible = false
  if (chance(0.7)) e.color = pick(COLORS)
  if (chance(0.7)) e.offset = { x: num(), y: num() }
  if (chance(0.8)) e.radius = num()
  if (chance(0.3)) e.spread = num()
  return e
}
const typeStyle = (): any => {
  const s: any = {}
  const set = (k: string, v: () => unknown, p = 0.3) => { if (chance(p)) s[k] = v() }
  set("fontFamily", () => pick(["Inter", "Roboto", "PT Sans", "Geist", "Unbounded", "Bad'Font<>;", "Шрифт 1", ""]))
  set("fontWeight", () => pick([100, 400, 500, 700, 900]), 0.5)
  set("fontSize", () => pick([8, 10, 11, 12, 12.5, 13, 14, 15, 16, 17, 18, 19, 20, 24, 30, 48, 96, 120, 14.3333]), 0.7)
  set("italic", () => chance(0.5), 0.15)
  set("textCase", () => pick(["ORIGINAL", "UPPER", "LOWER", "TITLE", "SMALL_CAPS", "SMALL_CAPS_FORCED"]), 0.2)
  set("textDecoration", () => pick(["NONE", "STRIKETHROUGH", "UNDERLINE"]), 0.2)
  set("letterSpacing", () => pick([0, -0.5, 0.2, 1.0005]), 0.2)
  set("lineHeightPx", () => pick([0, 12, 18, 20.5, 40]), 0.2)
  set("lineHeightPercentFontSize", () => pick([100, 125, 140.5]), 0.15)
  set("lineHeightUnit", () => pick(["PIXELS", "FONT_SIZE_%", "INTRINSIC_%"]), 0.15)
  set("textAlignHorizontal", () => pick(["LEFT", "RIGHT", "CENTER", "JUSTIFIED"]))
  set("textAlignVertical", () => pick(["TOP", "CENTER", "BOTTOM"]))
  set("textAutoResize", () => pick(["NONE", "WIDTH_AND_HEIGHT", "HEIGHT", "TRUNCATE"]), 0.5)
  set("textTruncation", () => pick(["DISABLED", "ENDING"]), 0.15)
  set("maxLines", () => pick([0, 1, 2, 3.5]), 0.15)
  set("fills", paints, 0.15)
  return s
}
const ROLES = ["button", "input", "link", "tab", "switch", "checkbox", "tabbar", "fab", "header"]
function gora(): any {
  const g: any = {}
  if (chance(0.4)) g.role = pick(ROLES)
  if (chance(0.3)) g.go = pick(["screen:app/home", ""])
  if (chance(0.15)) g.bind = pick(["users.name", "", { kind: "list" }])
  if (chance(0.3)) g.icon = pick([...ICONS, "no-such-icon", ""])
  return g
}
function node(id: string, type: string, p: string | undefined, comps: string[]): any {
  const n: any = { id, type, name: pick(["Frame", "Card", "Tabs", "Chips", "nav", "tab bar", "status bar", "skeleton", "map", "FAB", "my fab", "fabric", "floating action", ...WORDS.slice(0, 6)]) }
  if (p) n.p = p
  const set = (k: string, v: () => unknown, pr = 0.2) => { if (chance(pr)) n[k] = v() }
  set("x", () => (chance(0.5) ? pick([0, 4, 8, 16]) : num()), 0.7); set("y", () => (chance(0.5) ? pick([0, 4, 8, 16]) : num()), 0.7)
  set("w", size, 0.95); set("h", size, 0.95)
  set("rotation", () => pick([0, 15, -90, 180, 0.0001]), 0.06); set("flip", () => pick(["X", "Y"]), 0.05)
  set("visible", () => chance(0.3), 0.08); set("locked", () => chance(0.7), 0.05)
  set("opacity", () => pick([0, 0.5, 1, 0.999]), 0.08); set("blendMode", () => pick(["PASS_THROUGH", "NORMAL", "MULTIPLY", "LINEAR_BURN", "COLOR", "LINEAR_DODGE", "LUMINOSITY", "SOFT_LIGHT"]), 0.08)
  set("isMask", () => true, 0.08); set("maskType", () => pick(["ALPHA", "VECTOR", "LUMINANCE"]), 0.08)
  set("clipsContent", () => chance(0.8), 0.2)
  set("constraints", () => ({ horizontal: pick(["MIN", "MAX", "CENTER", "STRETCH", "SCALE", "LEFT", "RIGHT", "LEFT_RIGHT"]), vertical: pick(["MIN", "MAX", "CENTER", "STRETCH", "SCALE", "TOP", "BOTTOM", "TOP_BOTTOM"]) }), 0.3)
  const container = !["TEXT", "LINE", "SLICE"].includes(type)
  if (container && chance(0.55)) {
    n.layoutMode = pick(["HORIZONTAL", "HORIZONTAL", "VERTICAL", "VERTICAL", "GRID", "NONE"])
    set("layoutWrap", () => "WRAP", 0.2)
    set("primaryAxisSizingMode", () => pick(["FIXED", "AUTO"]), 0.4); set("counterAxisSizingMode", () => pick(["FIXED", "AUTO"]), 0.4)
    set("primaryAxisAlignItems", () => pick(["MIN", "CENTER", "MAX", "SPACE_BETWEEN"]), 0.4); set("counterAxisAlignItems", () => pick(["MIN", "CENTER", "MAX", "BASELINE"]), 0.4)
    set("counterAxisAlignContent", () => pick(["AUTO", "SPACE_BETWEEN"]), 0.2)
    set("itemSpacing", num, 0.5); set("counterAxisSpacing", num, 0.2)
    set("gridColumnCount", () => pick([0, 1, 2, 3, 2.5]), 0.5); set("gridRowCount", () => pick([1, 2, 4]), 0.3); set("gridColumnGap", num, 0.3); set("gridRowGap", num, 0.3)
    set("gridColumnsSizing", () => pick(["1fr 2fr", "repeat(3, 1fr)", "url(x)", "a;b", "", "100px  50%"]), 0.2); set("gridRowsSizing", () => pick(["auto", "x{y}"]), 0.1)
  }
  for (const k of ["paddingLeft", "paddingRight", "paddingTop", "paddingBottom"]) set(k, () => pick([0, 4, 8, 13, 16, 24]), type === "TEXT" ? 0.04 : 0.25)
  set("layoutPositioning", () => pick(["ABSOLUTE", "AUTO"]), 0.12)
  set("layoutAlign", () => pick(["INHERIT", "STRETCH", "MIN", "CENTER", "MAX"]), 0.2); set("layoutGrow", () => pick([0, 1]), 0.2)
  set("layoutSizingHorizontal", () => pick(["FIXED", "HUG", "FILL"]), 0.2); set("layoutSizingVertical", () => pick(["FIXED", "HUG", "FILL"]), 0.2)
  for (const k of ["minWidth", "maxWidth", "minHeight", "maxHeight"]) set(k, num, 0.04)
  set("gridChildHorizontalAlign", () => pick(["AUTO", "MIN", "CENTER", "MAX"]), 0.15); set("gridChildVerticalAlign", () => pick(["AUTO", "MIN", "CENTER", "MAX"]), 0.15)
  for (const k of ["gridRowSpan", "gridColumnSpan", "gridRowAnchorIndex", "gridColumnAnchorIndex"]) set(k, () => pick([0, 1, 2]), 0.08)
  set("fills", paints, 0.6); set("strokes", paints, 0.25)
  set("strokeWeight", () => pick([0, 0.5, 1, 1.5, 2, 6]), 0.25); set("strokeAlign", () => pick(["INSIDE", "OUTSIDE", "CENTER"]), 0.25)
  set("individualStrokeWeights", () => ({ top: pick([0, 1, 2]), right: pick([0, 3]), bottom: pick([0, 1]), left: pick([0, 2]) }), 0.08)
  set("strokeDashes", () => pick([[], [4, 2], [1.0005]]), 0.08); set("strokeCap", () => pick(["NONE", "ROUND", "SQUARE", "LINE_ARROW"]), 0.1); set("strokeJoin", () => pick(["MITER", "BEVEL", "ROUND"]), 0.1)
  set("cornerRadius", () => pick([0, 3, 4, 7, 8, 22, 500, 999, 1000]), 0.25); set("rectangleCornerRadii", () => [pick([0, 8]), pick([0, 5]), pick([0, 8]), pick([0, 2])], 0.08)
  set("effects", () => Array.from({ length: int(4) }, effect), 0.2)
  if (type === "TEXT") {
    n.characters = Array.from({ length: 1 + int(3) }, () => pick(WORDS)).join(pick([" ", ""]))
    if (chance(0.9)) n.style = typeStyle()
    if (chance(0.25)) {
      n.characterStyleOverrides = Array.from({ length: int(n.characters.length + 3) }, () => pick([0, 0, 1, 1, 2, 3]))
      n.styleOverrideTable = { "1": typeStyle(), "2": typeStyle() }
    }
  }
  if (["VECTOR", "BOOLEAN_OPERATION", "STAR", "REGULAR_POLYGON", "LINE", "ELLIPSE", "RECTANGLE", "FRAME", "INSTANCE"].includes(type)) {
    const geo = () => Array.from({ length: int(3) }, () => ({ path: pick(PATHS), ...(chance(0.5) ? { windingRule: pick(["NONZERO", "EVENODD"]) } : {}) }))
    const p = type === "VECTOR" || type === "BOOLEAN_OPERATION" ? 0.8 : 0.12
    set("fillGeometry", geo, p); set("strokeGeometry", geo, p / 2)
    set("arcData", () => ({ startingAngle: pick([0, 0.5, -1.57, 3.1]), endingAngle: pick([0, 1.57, 3.14159, 6.2832, 4]), innerRadius: pick([0, 0.5, 1]) }), type === "ELLIPSE" ? 0.4 : 0)
    set("pointCount", () => pick([0, 1, 3, 5, 8, 2.5, 100]), type === "STAR" || type === "REGULAR_POLYGON" ? 0.5 : 0)
    set("starInnerRadius", () => pick([0, 0.382, 0.7]), type === "STAR" ? 0.5 : 0)
  }
  if (type === "INSTANCE") {
    n.componentId = chance(0.6) && comps.length ? pick(comps) : pick(["kit:Button", "kit:ButtonGhost", "kit:Divider", "kit:ListRow", "kit:Chip", "kit:Input", "9:9", ""])
    if (chance(0.7)) {
      const o: any = {}
      for (let k = int(4); k >= 0; k--) {
        const key = chance(0.7) ? `c${int(14)}` : `c${int(14)};c${int(14)}`
        o[key] = pick([{ characters: pick(WORDS) }, { visible: false }, { fills: paints() }, { w: num(), h: num() }, { style: typeStyle() }, { componentId: comps.length ? pick(comps) : "x" }, { x: "12", opacity: 0.5, gora: { go: "a" }, ext: { q: 1 }, nonsense: 3 }, { w: "wide" }, { overrides: { c1: { characters: "deep" } } }])
      }
      n.overrides = o
    }
  }
  if (chance(0.3)) n.gora = gora()
  if (chance(0.1)) n.interactions = pick([[], [{ trigger: { type: "ON_CLICK" }, actions: [] }], [{ trigger: null, actions: [{ type: "NODE", destinationId: pick(["c1", "n1", "gone"]) }] }], [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "URL" }] }], [{ trigger: { type: "ON_CLICK" } }]])
  if (type === "UNSUPPORTED" && chance(0.7)) n.ext = { _type: pick(["WIDGET", "STICKY", 5, null, ["a", "b"], { k: 1 }]) }
  return n
}
const TYPES = ["FRAME", "FRAME", "FRAME", "FRAME", "GROUP", "SECTION", "RECTANGLE", "RECTANGLE", "ELLIPSE", "LINE", "STAR", "REGULAR_POLYGON", "VECTOR", "BOOLEAN_OPERATION", "TEXT", "TEXT", "TEXT", "TEXT", "COMPONENT", "INSTANCE", "INSTANCE", "SLICE", "UNSUPPORTED"]
function board(id: string, prefix: string, comps: string[], n: number, rootType: string, wide: boolean): string {
  const root = node(id, rootType, undefined, comps)
  root.w = wide ? pick([900, 1200, 1440]) : pick([390, 390, 360])
  root.h = wide ? pick([800, 2000, 4000]) : pick([844, 600])
  if (chance(0.7)) root.layoutMode = "VERTICAL"
  const nodes = [root]
  for (let i = 0; i < n; i++) {
    const nid = `${prefix}${i}`
    const parents = nodes.filter((p) => !["TEXT", "LINE", "SLICE", "INSTANCE"].includes(p.type))
    const parent = chance(0.45) ? root : parents[parents.length - 1 - int(Math.min(parents.length, 4))] ?? root
    const x = node(nid, pick(TYPES), parent.id, comps)
    if (x.type === "COMPONENT") comps.push(nid)
    nodes.push(x)
  }
  const header = { v: 2, kind: "board", id, name: pick(WORDS) || "b", page: "p1", x: 0, y: 0 }
  return [JSON.stringify(header), ...nodes.map((x) => JSON.stringify(x))].join("\n") + "\n"
}
// rows of choices, long menus, bars, button groups: the shapes the load, page and lint rules look for
function shaped(id: string, wide: boolean): string {
  const W = wide ? 1200 : 390
  const H = wide ? pick([900, 2400]) : 844
  const lines: any[] = [{ id, type: "FRAME", name: "screen", w: W, h: H, layoutMode: pick(["VERTICAL", "NONE"]), fills: [{ type: "SOLID", color: "#ffffff" }] }]
  let k = 0
  const add = (p: string, type: string, o: any) => { const nid = `${id}-${k++}`; lines.push({ id: nid, type, name: pick(["box", "tabs", "nav", "chips", "filter", "Menu"]), p, ...o }); return nid }
  const text = (p: string, s: string, fs: number, o: any = {}) => add(p, "TEXT", { characters: s, style: { fontSize: fs }, w: pick([30, 60, 90]), h: fs * 1.3, fills: [{ type: "SOLID", color: pick(COLORS) }], ...o })
  for (let r = int(5); r >= 0; r--) {
    const row = add(id, "FRAME", { w: W - pick([0, 32]), h: pick([20, 32, 44, 56]), y: 60 * r + int(200), layoutMode: "HORIZONTAL", itemSpacing: 8 })
    const n = 2 + int(9)
    const bare = chance(0.4)
    for (let i = 0; i < n; i++) {
      const label = chance(0.85) ? pick(["Все", "Top", "Хиты", "Price", "Sale", "Men", "Kids", "Обувь"]) : pick(["Новое", "12", "new", "A very long label of a tab here"])
      if (bare) text(row, label, pick([13, 14, 24]))
      else { const c = add(row, "FRAME", { w: 70, h: pick([28, 44, 60]), ...(chance(0.4) ? { gora: { role: "tab", go: "s" } } : {}) }); text(c, label, 14); if (chance(0.3)) text(c, "3", 12) }
    }
  }
  if (chance(0.7)) {
    const menu = add(id, "FRAME", { w: pick([200, 320, 400]), h: 600, layoutMode: "VERTICAL" })
    for (let i = int(16); i >= 0; i--) { const row = add(menu, "FRAME", { w: 200, h: 40, layoutMode: "HORIZONTAL" }); text(row, `Place ${i}`, 14) }
  }
  if (chance(0.6)) for (let i = int(6); i >= 0; i--) add(id, chance(0.8) ? "RECTANGLE" : "FRAME", { w: pick([139, 140, 200, 400]), h: pick([89, 90, 200, 700]), x: 16, y: i * 30, fills: [{ type: "SOLID", color: "#eeeeee" }], cornerRadius: pick([0, 8, 13]) })
  if (chance(0.7)) {
    const bar = add(id, "FRAME", { w: W, h: pick([48, 64, 84, 100]), y: pick([H - 64, H - 84, H - 120, H]), layoutPositioning: pick(["ABSOLUTE", "AUTO"]), individualStrokeWeights: { top: pick([0, 1]), right: 0, bottom: 0, left: 0 }, name: "tab bar" })
    for (let i = pick([2, 3, 4, 5]); i > 0; i--) add(bar, "FRAME", { w: 60, h: 48 })
  }
  if (chance(0.7)) add(id, "FRAME", { w: W, h: pick([44, 56, 72, 90]), y: pick([0, 0, 1, 24]), x: 0, layoutPositioning: "ABSOLUTE" })
  if (chance(0.7)) {
    const group = add(id, "FRAME", { w: W - 32, h: 120, layoutMode: pick(["VERTICAL", "VERTICAL", "HORIZONTAL"]), x: 16, y: 300, ...(chance(0.3) ? { paddingLeft: 16, paddingRight: 16, counterAxisAlignItems: "CENTER" } : {}) })
    for (let i = pick([1, 2, 3]); i > 0; i--) add(group, "INSTANCE", { w: pick([100, 200, 358]), h: 44, componentId: pick(["kit:Button", "kit:Button/ghost"]), overrides: { x: { characters: pick(["Buy", "Cancel\ud83d\ude00", "A very long button label indeed yes"]) } } })
  }
  if (wide && chance(0.8)) for (let i = int(5); i >= 0; i--) text(id, "Word ".repeat(1 + int(30)), pick([14, 16, 32, 48, 96]))
  const header = { v: 2, kind: "board", id, name: id, page: "p1", x: 0, y: 0 }
  return [JSON.stringify(header), ...lines.map((x) => JSON.stringify(x))].join("\n") + "\n"
}

function fuzzVariables(): string {
  const v = (name: string, type: string, a: unknown, b?: unknown) => ({ id: `v:${name}`, name, type, values: { l: a, ...(b === undefined ? {} : { d: b }) } })
  const col = (id: string, name: string, variables: unknown[]) => ({ id, name, modes: [{ modeId: "l", name: pick(["Light", "Default"]) }, { modeId: "d", name: "Dark" }], defaultModeId: "l", variables })
  const collections: unknown[] = []
  if (chance(0.7)) collections.push(col("c1", "Colors", [v("accent", "COLOR", pick(["#ff0000", "#777777"]), "#00ff00"), v("muted", "COLOR", "#9ca3af80"), v("fg", "COLOR", "#111111", "#eeeeee")]))
  if (chance(0.7)) collections.push(col("gora:brand", "Brand", [v("font.display", "STRING", pick(["Unbounded", "Inter", "Bad'Font<>;"])), ...(chance(0.6) ? [v("font.body", "STRING", pick(["Roboto", "Inter"]))] : []), v("brand.primary", "COLOR", "#123456")]))
  return JSON.stringify({ collections })
}

function fuzz() {
  const names = ["media/yes-a.png", "media/yes-b.svg", "media/yes-\"q\".png"]
  const media = stub(new Set(names))
  const fontSets = [[], ["Inter", "Roboto", "Unbounded"], ["Bad'Font<>;", "Шрифт 1", "Inter"]]
  for (let d = 0; d < 900; d++) {
    const comps: string[] = []
    const shapes = d % 3 === 0
    const texts = shapes
      ? Array.from({ length: 2 + int(3) }, (_, i) => shaped(`s${d}-${i}`, d % 6 === 0))
      : [board("k0", "c", comps, 4 + int(14), pick(["FRAME", "COMPONENT"]), false), board("n0", "n", comps, 3 + int(22), pick(["FRAME", "FRAME", "FRAME", "COMPONENT", "SECTION", "TEXT", "SLICE"]), chance(0.2))]
    const doc = emitDoc(`fuzz${d}`, texts, fuzzVariables(), names, media)
    doc.boards.forEach((b: any, i: number) => {
      if (!shapes || chance(0.4)) renderCases(doc, i, chance(0.5) ? "light" : "dark", pick(fontSets), d < 150 || d % 25 === 0)
      checkCases(doc, i, chance(0.85), pick(fontSets), chance(0.15) ? pick([["light"], ["dark"], ["dark", "light"]]) : undefined)
      if (chance(0.1) && b.nodes.length > 1) nodeCase(doc, b.nodes[int(b.nodes.length)].id)
    })
    if (shapes) pageCases(doc, doc.boards.map((_: any, i: number) => i))
  }
}

fixtures()
real()
fuzz()
const lin: number[] = []
for (let v = 0; v < 256; v++) lin.push(contrastRatio([v, v, v], [0, 0, 0]), contrastRatio([v, 0, 0], [0, v, 255 - v]))
emit({ k: "lin", out: lin })
fs.closeSync(fd)
console.log(JSON.stringify(counts))
console.log("bytes", fs.statSync(`${OUT}/cases.jsonl`).size)
