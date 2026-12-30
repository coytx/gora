// Deterministic Figma-like inputs for the golden dump and the benchmark (no Figma file of a real project exists).
import { readCanvas } from "/src/src/main/lib/design/canvas-store"
import { cpSync, mkdirSync, rmSync } from "node:fs"

export function rng(seed: number) {
  let a = seed >>> 0
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const int = (n: number) => Math.floor(next() * n)
  const pick = <T>(l: readonly T[]): T => l[int(l.length)]!
  const chance = (p: number) => next() < p
  return { next, int, pick, chance }
}
type R = ReturnType<typeof rng>

const NAMES = ["Frame", "Экран / Главная", "Button, State=Hover", "Size = L, Kind=primary", "a=b=c, =x, y=", "Фон/Основной", "  Spaces  ", "emoji 🎉 name", "x".repeat(399) + "🎉tail", "Ещё «кавычки»", "tab\tand\nnewline", "__proto__=1", "constructor", "", "-.-", "ÄÖÜ ß", "1:2", "Страница 1", "Page", "Page", "web/1440"]
const num = (r: R): any => r.pick([0, 1, -1, 390, 844, 1440, 12.5, -7.25, 100.00005, 0.1 + 0.2, 1e-7, 1e21, 33.333333333, 600, 600.4, 1024, 1024.6, 2.675, -0])
const loose = (r: R): any => r.pick([null, "12", "x", true, false, {}, [], [1, 2], { x: 1 }, -5, 0, ""])
const color = (r: R): any => r.chance(0.9) ? { r: r.pick([0, 1, 0.5, 0.2, 17 / 255]), g: r.next(), b: r.pick([0, 1, 0.999]), ...(r.chance(0.7) ? { a: r.pick([1, 0.5, 0, 0.999999]) } : {}) } : r.pick(["#ff0000", "#FFF", "$brand", "red", null, 5, { r: 2, g: 0, b: 0 }, { r: "1", g: 0, b: 0 }])
const aliasIds = ["V:1", "V:2", "V:3", "V:9", "V:404"]
const alias = (r: R): any => r.chance(0.85) ? { type: "VARIABLE_ALIAS", id: r.pick(aliasIds) } : r.pick([null, {}, { type: "OTHER", id: "V:1" }, "V:1"])

function paint(r: R): any {
  if (r.chance(0.03)) return r.pick([null, "paint", 5, []])
  const type = r.pick(["SOLID", "SOLID", "SOLID", "IMAGE", "GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "EMOJI", "WAT"])
  const p: any = { type }
  if (type === "SOLID" || r.chance(0.05)) p.color = color(r)
  if (type === "IMAGE") { if (r.chance(0.85)) p.imageRef = r.pick(["IMG1", "IMG2", "IMG3", "aaaa", "zz-1", "Юникод", ""]); else if (r.chance(0.5)) p.imageRef = 7; if (r.chance(0.6)) p.scaleMode = r.pick(["FILL", "FIT", "TILE", "STRETCH", "BAD"]) }
  if (type.startsWith("GRADIENT")) { p.gradientStops = [{ position: 0, color: color(r) }, { position: r.pick([0.5, 1, 1.5]), color: color(r) }]; p.gradientHandlePositions = [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }] }
  if (r.chance(0.5)) p.visible = r.pick([true, true, false])
  if (r.chance(0.5)) p.opacity = r.pick([1, 1, 0.5, 0, "1"])
  if (r.chance(0.4)) p.blendMode = r.pick(["NORMAL", "NORMAL", "MULTIPLY", "PASS_THROUGH", "BOGUS"])
  if (r.chance(0.15)) p.boundVariables = { color: alias(r) }
  if (r.chance(0.05)) p.unknownPaintKey = { z: 1, a: [null] }
  return p
}
const paints = (r: R): any => r.chance(0.92) ? Array.from({ length: r.int(3) }, () => paint(r)) : loose(r)
function effect(r: R): any {
  const e: any = { type: r.pick(["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR", "NOPE"]), radius: num(r) }
  if (r.chance(0.6)) e.visible = r.pick([true, false])
  if (r.chance(0.7)) e.color = color(r)
  if (r.chance(0.5)) e.offset = { x: num(r), y: num(r) }
  if (r.chance(0.3)) e.blendMode = r.pick(["NORMAL", "SCREEN"])
  if (r.chance(0.2)) e.spread = num(r)
  return e
}
function textStyle(r: R): any {
  const s: any = {}
  if (r.chance(0.8)) s.fontFamily = r.pick(["Inter", "PT Sans", "Roboto", "PT Serif", "Комик", "", "Ab"])
  if (r.chance(0.7)) s.fontWeight = r.pick([400, 700, 350.5, 1000, 50, 100, 900, "700"])
  if (r.chance(0.7)) s.fontSize = r.pick([12, 16, 24.5, "16"])
  if (r.chance(0.3)) s.italic = r.pick([true, false])
  if (r.chance(0.4)) s.lineHeightPx = num(r)
  if (r.chance(0.2)) s.lineHeightUnit = r.pick(["PIXELS", "AUTO", "FONT_SIZE_%", "INTRINSIC_%", "??"])
  if (r.chance(0.3)) s.letterSpacing = num(r)
  if (r.chance(0.3)) s.textAlignHorizontal = r.pick(["LEFT", "CENTER", "RIGHT", "JUSTIFIED", "MIDDLE"])
  if (r.chance(0.2)) s.textAutoResize = r.pick(["HEIGHT", "NONE", "WIDTH_AND_HEIGHT", "TRUNCATE"])
  if (r.chance(0.2)) s.fills = r.chance(0.85) ? [paint(r)] : "x"
  if (r.chance(0.2)) s.boundVariables = { fontSize: alias(r) }
  if (r.chance(0.2)) s.fontPostScriptName = "Inter-Regular"
  return s
}
function transform(r: R): any {
  if (r.chance(0.08)) return loose(r)
  const a = r.pick([0, 0, 0, 0.2617993877991494, -0.5, 1.5707963267948966, 3.141592653589793, 0.001])
  const c = Math.cos(a), s = Math.sin(a)
  const fx = r.chance(0.08) ? -1 : 1, fy = r.chance(0.08) ? -1 : 1
  const k = r.chance(0.04) ? 0 : 1
  return [[c * fx * k, s * fy, num(r)], [-s * fx * k, c * fy, num(r)]]
}
const box = (r: R): any => r.chance(0.92) ? { x: num(r), y: num(r), width: r.pick([0, 390, 100.5, 1440, 800, 1]), height: r.pick([0, 844, 40, 12.25]) } : r.pick([null, {}, { x: "1", y: null }, { x: 5 }, "box", 0])

export interface Gen { components: string[]; counter: number }
export function node(r: R, g: Gen, depth: number): any {
  if (r.chance(0.01)) return r.pick([null, 5, "node", []])
  const type = r.pick(["FRAME", "FRAME", "FRAME", "RECTANGLE", "RECTANGLE", "TEXT", "TEXT", "GROUP", "BOOLEAN_OPERATION", "VECTOR", "ELLIPSE", "INSTANCE", "INSTANCE", "COMPONENT", "COMPONENT_SET", "SECTION", "STAR", "WEIRD", "SLICE", "LINE", "REGULAR_POLYGON", "UNSUPPORTED"])
  const n: any = {}
  if (r.chance(0.98)) n.id = r.chance(0.04) ? r.pick(["1:1", "1:2", "a b", "I1:2;3:4"]) : r.chance(0.01) ? r.int(100) : `${depth + 1}:${++g.counter}`
  if (r.chance(0.95)) n.name = r.chance(0.9) ? r.pick(NAMES) : loose(r)
  n.type = r.chance(0.995) ? type : loose(r)
  if (r.chance(0.85)) n.absoluteBoundingBox = box(r)
  if (r.chance(0.2)) n.absoluteRenderBounds = box(r)
  if (r.chance(0.5)) n.size = r.chance(0.9) ? { x: num(r), y: num(r) } : loose(r)
  if (r.chance(0.6)) n.relativeTransform = transform(r)
  if (r.chance(0.1)) n.rotation = r.chance(0.9) ? r.pick([0, 0.26, -3.14, 1e-9]) : "1"
  if (r.chance(0.1)) n.visible = r.pick([true, false, false, 0])
  if (r.chance(0.08)) n.locked = r.pick([true, false, 1])
  if (r.chance(0.15)) n.opacity = r.pick([1, 0.5, 0, 0.123456789, "0.5", null, 2])
  if (r.chance(0.3)) n.blendMode = r.pick(["PASS_THROUGH", "NORMAL", "MULTIPLY", "SCREEN", "LINEAR_DODGE", "FOO", "", 4])
  if (r.chance(0.6)) n.fills = paints(r)
  if (r.chance(0.3)) n.strokes = paints(r)
  if (r.chance(0.2)) n.effects = r.chance(0.92) ? Array.from({ length: r.int(3) }, () => r.chance(0.95) ? effect(r) : loose(r)) : loose(r)
  const extra: Array<[string, () => any]> = [
    ["strokeWeight", () => num(r)], ["strokeAlign", () => r.pick(["INSIDE", "OUTSIDE", "CENTER", "MIDDLE"])], ["cornerRadius", () => r.chance(0.9) ? num(r) : loose(r)], ["rectangleCornerRadii", () => r.pick([[1, 2, 3, 4], [1, 2], "4"])],
    ["clipsContent", () => r.pick([true, false, "no"])], ["layoutMode", () => r.pick(["NONE", "HORIZONTAL", "VERTICAL", "GRID", "DIAGONAL"])], ["itemSpacing", () => num(r)], ["paddingLeft", () => num(r)], ["paddingTop", () => num(r)], ["layoutWrap", () => r.pick(["NO_WRAP", "WRAP"])],
    ["primaryAxisSizingMode", () => r.pick(["FIXED", "AUTO"])], ["counterAxisAlignItems", () => r.pick(["MIN", "CENTER", "BASELINE"])], ["layoutSizingHorizontal", () => r.pick(["FIXED", "HUG", "FILL", "X"])], ["layoutGrow", () => r.pick([0, 1])], ["layoutAlign", () => r.pick(["STRETCH", "INHERIT", "MIN"])], ["layoutPositioning", () => r.pick(["AUTO", "ABSOLUTE"])],
    ["constraints", () => r.pick([{ horizontal: "LEFT", vertical: "TOP" }, { horizontal: "MIN", vertical: "MIN" }, { horizontal: "LEFT_RIGHT", vertical: "SCALE", more: 1 }, { horizontal: "?" }])], ["isMask", () => r.pick([true, false])], ["maskType", () => r.pick(["ALPHA", "VECTOR", "NO"])],
    ["strokeDashes", () => r.pick([[4, 4], []])], ["cornerSmoothing", () => num(r)], ["exportSettings", () => [{ suffix: "", format: "PNG" }]], ["scrollBehavior", () => "SCROLLS"], ["devStatus", () => ({ type: "READY_FOR_DEV" })], ["pluginData", () => ({ "10": 1, "2": 2, b: 3, "1.5": 4 })],
    ["gora", () => ({ role: "button" })], ["ext", () => ({ a: 1 })], ["x", () => 5], ["y", () => 6], ["w", () => 7], ["h", () => 8], ["p", () => "zzz"], ["7", () => "seven"], ["variantProperties", () => ({ a: "b" })], ["textTruncation", () => "ENDING"], ["maxLines", () => r.pick([2, "2", -1, 1.5])], ["minWidth", () => r.pick([null, 10])],
  ]
  for (let i = r.int(5); i > 0; i--) { const [k, v] = r.pick(extra); n[k] = v() }
  if (type === "TEXT") {
    if (r.chance(0.9)) n.characters = r.pick(["Привет", "a\nb", "🎉🎉", "", "x".repeat(20), 5])
    if (r.chance(0.85)) n.style = r.chance(0.95) ? textStyle(r) : loose(r)
    if (r.chance(0.3)) n.characterStyleOverrides = r.pick([[0, 1, 1], [], "0"])
    if (r.chance(0.3)) n.styleOverrideTable = r.chance(0.9) ? Object.fromEntries(Array.from({ length: r.int(3) }, (_, i) => [r.pick(["1", "2", "10", "a"]), r.chance(0.97) ? textStyle(r) : r.pick([null, 3, "s"])])) : loose(r)
  }
  if (r.chance(0.08)) n.styles = r.pick([{ fill: "S:1" }, { fill: "S:2", stroke: "S:1", text: "S:3" }, { fills: "S:1" }, "S:1", {}, null])
  if (r.chance(0.08)) n.boundVariables = r.pick([{ fills: [alias(r), alias(r)] }, { strokes: [alias(r)] }, { width: alias(r) }, { fills: alias(r) }, {}, null])
  if (r.chance(0.03)) n.overrides = r.pick([[{ id: "1:2", overriddenFields: ["fills"] }], [], null])
  if (r.chance(0.08)) n.interactions = r.pick([[{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: "1:1", navigation: "NAVIGATE", transition: null }] }], [{ trigger: null, action: { type: "BACK" } }], [{ actions: [] }], [], [{ trigger: { type: "AFTER_TIMEOUT", timeout: 1 } }], [null], "x", [{ trigger: "bad", actions: [1] }]])
  if (r.chance(0.03)) n.reactions = r.pick([[{ trigger: { type: "ON_HOVER" }, actions: [{ type: "URL", url: "https://e.x" }] }], []])
  if (r.chance(0.04)) { n.transitionNodeID = r.pick(["1:1", 5, ""]); if (r.chance(0.6)) n.transitionDuration = r.pick([300, "200", null, "x"]); if (r.chance(0.5)) n.transitionEasing = r.pick(["EASE_IN", null]) }
  if (type === "INSTANCE") {
    if (r.chance(0.9)) n.componentId = g.components.length && r.chance(0.85) ? r.pick(g.components) : r.pick(["9:999", "0:0"])
    if (r.chance(0.3)) n.componentProperties = r.pick([{ "Label#1:2": { type: "TEXT", value: "a" } }, {}, [], "p", 0, true])
  }
  if (type === "COMPONENT" && typeof n.id === "string") g.components.push(n.id)
  if (depth < 4 && r.chance(type === "RECTANGLE" || type === "TEXT" ? 0.05 : 0.7)) n.children = r.chance(0.98) ? Array.from({ length: r.int(depth < 2 ? 5 : 3) }, () => node(r, g, depth + 1)) : loose(r)
  return n
}

/** An instance expanded from a component the way Figma answers: children with `I<instance>;<source>` ids, some of them changed. */
export function expand(r: R, component: any, id: string, name: string, place: { x: number; y: number; w: number; h: number }, change: number): any {
  const copy = (c: any, prefix: string): any => {
    const out: any = { ...c, id: `${prefix};${c.id}` }
    if (r.chance(change)) {
      const k = r.int(8)
      if (k === 0) out.visible = !(c.visible !== false)
      if (k === 1) out.opacity = r.pick([0.5, 1, 0.25])
      if (k === 2) out.fills = paints(r)
      if (k === 3) out.characters = "changed " + r.int(100)
      if (k === 4) out.name = r.pick(NAMES)
      if (k === 5) { out.size = { x: r.int(500), y: r.int(500) }; out.relativeTransform = transform(r) }
      if (k === 6) out.style = textStyle(r)
      if (k === 7) delete out.fills
    }
    if (Array.isArray(c.children)) out.children = c.children.map((x: any) => (x && typeof x === "object" && !Array.isArray(x) ? copy(x, prefix) : x))
    return out
  }
  return { id, name, type: "INSTANCE", componentId: component.id, absoluteBoundingBox: { x: place.x, y: place.y, width: place.w, height: place.h }, size: { x: place.w, y: place.h }, layoutMode: component.layoutMode, fills: component.fills, children: Array.isArray(component.children) ? component.children.map((x: any) => (x && typeof x === "object" && !Array.isArray(x) ? copy(x, `I${id}`) : x)) : undefined }
}

export function variables(r: R): any {
  if (r.chance(0.3)) return undefined
  if (r.chance(0.04)) return r.pick([null, { variables: {}, variableCollections: {} }])
  const v = (id: string, name: string, col: string, type: string, values: any) => ({ id, name, key: "k", variableCollectionId: col, resolvedType: type, valuesByMode: values })
  const value = (type: string) => r.chance(0.2) ? alias(r) : type === "COLOR" ? color(r) : r.pick([1, 12.5, "PT Sans", true, null, {}])
  const names = ["Фон/Основной", "Текст/Основной", "color/brand", "Color / Brand", "  ", "a".repeat(90), "a".repeat(90), "Отступы/8", "x-y", "x y"]
  const vars: any = {}
  for (let i = 1; i <= 6; i++) { const type = r.pick(["COLOR", "COLOR", "FLOAT", "STRING", "BOOLEAN"]); vars[`V:${i}`] = v(`V:${i}`, r.pick(names), r.pick(["C:1", "C:2"]), type, { m1: value(type), m2: value(type) }) }
  vars["V:9"] = v("V:9", "nine", "C:1", "COLOR", { m1: { r: 0, g: 0, b: 0 } })
  return { variables: vars, variableCollections: { "C:1": { id: "C:1", name: "Base", defaultModeId: "m1", modes: [{ modeId: "m1", name: "Light", extra: 1 }, { modeId: "m2", name: "Dark" }] }, "C:2": { id: "C:2", name: r.pick(["Size", ""]), defaultModeId: "m2", modes: [{ modeId: "m2", name: "Dark" }] } } }
}

export function file(seed: number): { input: any; options: any } {
  const r = rng(seed)
  const g: Gen = { components: [], counter: 0 }
  const page = (i: number): any => {
    const p: any = { id: r.chance(0.97) ? `0:${i}` : r.pick(["0:1", 7]), type: "CANVAS", name: r.chance(0.9) ? r.pick(["Страница", "Page 1", "Page 1", "components", "v1", "..", "a/b", ""]) : null }
    if (r.chance(0.5)) p.backgroundColor = r.chance(0.9) ? color(r) : loose(r)
    if (r.chance(0.2)) p.flowStartingPoints = r.pick([[{ nodeId: "1:1", name: "Flow" }], [{}], [], "x", [{ nodeId: 5 }]])
    if (r.chance(0.2)) p.prototypeDevice = r.pick([{ type: "NONE" }, "phone", [], null, { type: "PRESET", size: { width: 390, height: 844 } }])
    p.children = Array.from({ length: r.int(5) }, () => node(r, g, 0))
    return p
  }
  const pages = Array.from({ length: 1 + r.int(3) }, (_, i) => page(i + 1))
  // instances of the components that exist, expanded and changed
  const all: any[] = []
  const walk = (n: any) => { if (!n || typeof n !== "object") return; if (n.type === "COMPONENT" && typeof n.id === "string") all.push(n); if (Array.isArray(n.children)) n.children.forEach(walk) }
  pages.forEach((p) => p.children.forEach(walk))
  if (all.length) for (let i = r.int(4); i > 0; i--) r.pick(pages).children.push(expand(r, r.pick(all), `7:${++g.counter}`, r.pick(NAMES), { x: num(r), y: num(r), w: 200, h: 100 }, 0.5))
  let document: any = { id: "0:0", type: "DOCUMENT", name: "Document", children: r.chance(0.97) ? pages : [...pages, { type: "PAGE" }, 5] }
  if (r.chance(0.03)) document = pages[0]
  const input: any = { document }
  if (r.chance(0.8)) input.name = r.pick(["File", "Макет «Кафе»", "", 5])
  if (r.chance(0.5)) input.version = r.pick(["123", "", 9])
  if (r.chance(0.6)) input.components = Object.fromEntries(all.slice(0, 3).map((c) => [c.id, { key: "k1", name: c.name, description: r.pick(["", "d", null]), componentSetId: r.pick([undefined, "9:1"]) }]))
  if (r.chance(0.3)) input.componentSets = { "9:1": { key: "s", name: r.pick(["Set", null]) } }
  if (r.chance(0.6)) input.styles = { "S:1": { styleType: "FILL", name: "Brand/Primary", key: "a" }, "S:2": { styleType: r.pick(["TEXT", "EFFECT", "GRID", "NOPE"]), name: r.pick(["T", null]), description: "x" }, "S:3": r.chance(0.97) ? { styleType: "TEXT" } : null }
  const options: any = {}
  const vars = variables(r)
  if (vars !== undefined) options.variables = vars
  if (r.chance(0.6)) options.fileKey = r.pick(["KEY", ""])
  if (r.chance(0.6)) options.importedAt = r.pick(["2026-12-04T00:00:00Z", ""])
  if (r.chance(0.1)) options.only = r.pick([["1:1", "1:2", "1:3", "0:1"], []])
  return { input, options }
}

/** The boards of a real project turned back into Figma's REST shape: a large realistic export. */
export async function bigExport(): Promise<any> {
  const root = "/tmp/rtsrc"
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root + "/.gora/design/canvas", { recursive: true })
  cpSync("/data/sample-design/canvas/pages", root + "/.gora/design/canvas/pages", { recursive: true })
  for (const f of ["index.json", "variables.json", "components.json"]) cpSync("/data/sample-design/canvas/" + f, root + "/.gora/design/canvas/" + f)
  const loaded = await readCanvas(root)
  const r = rng(424242)
  const rgb = (v: unknown): any => { const m = typeof v === "string" ? /^#([0-9a-f]{6})/i.exec(v) : null; const h = m ? parseInt(m[1]!, 16) : r.int(0xffffff); return { r: (h >> 16) / 255, g: ((h >> 8) & 255) / 255, b: (h & 255) / 255, a: 1 } }
  const images: string[] = []
  const paintOf = (p: any): any => {
    if (p.type === "IMAGE") { const ref = "img" + r.int(120); images.push(ref); return { type: "IMAGE", imageRef: ref, scaleMode: p.scaleMode ?? "FILL", visible: true, opacity: 1, blendMode: "NORMAL" } }
    const { color, ...rest } = p
    return { ...rest, blendMode: "NORMAL", visible: true, ...(color !== undefined ? { color: rgb(color) } : {}), ...(p.gradientStops ? { gradientStops: p.gradientStops.map((s: any) => ({ position: s.position, color: rgb(s.color) })) } : {}) }
  }
  let next = 0
  const components: Record<string, any> = {}
  const componentNodes: any[] = []
  const boards: any[] = []
  for (const b of loaded.doc.boards) {
    const ids = new Map(b.nodes.map((n) => [n.id, `${boards.length + 1}:${++next}`]))
    const made = new Map<string, any>()
    let root0: any = null
    for (const n of b.nodes as any[]) {
      const parent = n.p ? made.get(n.p) : null
      const x = n.x ?? 0, y = n.y ?? 0, w = typeof n.w === "number" ? n.w : 100, h = typeof n.h === "number" ? n.h : 20
      const ax = parent ? parent.absoluteBoundingBox.x + x : b.header.x, ay = parent ? parent.absoluteBoundingBox.y + y : b.header.y
      const f: any = { id: ids.get(n.id), name: n.name, type: n.type === "INSTANCE" || n.type === "UNSUPPORTED" ? "FRAME" : n.type, scrollBehavior: "SCROLLS", blendMode: "PASS_THROUGH",
        absoluteBoundingBox: { x: ax, y: ay, width: w, height: h }, size: { x: w, y: h }, relativeTransform: [[1, 0, x], [0, 1, y]], constraints: { horizontal: "LEFT", vertical: "TOP" } }
      for (const [k, v] of Object.entries(n)) {
        if (["id", "type", "name", "p", "x", "y", "w", "h", "gora", "ext", "overrides", "componentId", "interactions"].includes(k)) continue
        if (k === "fills" || k === "strokes") f[k] = (v as any[]).map(paintOf)
        else if (k === "style") { const s = { ...(v as any) }; if (Array.isArray(s.fills)) s.fills = s.fills.map(paintOf); f[k] = s }
        else f[k] = v
      }
      if (n.type === "TEXT") { f.characterStyleOverrides = []; f.styleOverrideTable = {} }
      if (n.gora?.go) f.transitionNodeID = "1:1"
      if (f.type === "COMPONENT") { components[f.id] = { key: "k" + next, name: f.name, description: "" }; componentNodes.push(f) }
      made.set(n.id, f)
      if (parent) (parent.children ??= []).push(f)
      else root0 ??= f
    }
    if (root0) boards.push(root0)
  }
  // instances, expanded and partly changed
  for (const board of boards) {
    if (!componentNodes.length || !r.chance(0.8)) continue
    for (let i = 1 + r.int(3); i > 0; i--) {
      const c = r.pick(componentNodes)
      if (c === board) continue
      const id = `9000:${++next}`
      ;(board.children ??= []).push(expand(r, c, id, c.name, { x: board.absoluteBoundingBox.x + 10, y: board.absoluteBoundingBox.y + 10, w: c.size.x, h: c.size.y }, 0.15))
    }
  }
  const pageOf = new Map<string, any[]>()
  loaded.doc.boards.forEach((b, i) => { const l = pageOf.get(b.header.page) ?? []; if (boards[i]) l.push(boards[i]); pageOf.set(b.header.page, l) })
  const document = { id: "0:0", type: "DOCUMENT", children: loaded.doc.index.pages.map((p, i) => ({ id: `0:${i + 1}`, type: "CANVAS", name: p.name, backgroundColor: rgb("#ffffff"), children: pageOf.get(p.id) ?? [] })) }
  rmSync(root, { recursive: true, force: true })
  const refs = [...new Set(images)].sort()
  const vars = { variables: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`V:${i}`, { id: `V:${i}`, name: `Цвет/${i}`, variableCollectionId: "C:1", resolvedType: "COLOR", valuesByMode: { m1: rgb(null) } }])), variableCollections: { "C:1": { id: "C:1", name: "Base", defaultModeId: "m1", modes: [{ modeId: "m1", name: "Light" }] } } }
  return { name: "sample", version: "1", document, components, componentSets: {}, styles: {},
    gora: { format: "gora-figma-export", formatVersion: 1, exportedAt: "2026-12-04T10:15:00Z", fileKey: "SAMPLEKEY000", variables: vars,
      images: Object.fromEntries(refs.map((ref) => [ref, { file: `media/${ref}.png`, mimeType: "image/png" }])), renders: {}, report: { warnings: [] } } }
}

/** A small valid PNG-looking picture: the importer only sniffs the header. */
export const picture = (key: string, size = 2000): Buffer => {
  const r = rng([...key].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7))
  const out = Buffer.alloc(size)
  for (let i = 0; i < size; i++) out[i] = r.int(256)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out)
  return out
}
