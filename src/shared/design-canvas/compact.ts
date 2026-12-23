/**
 * The compact layer for AI agents (spec-model.md section 13, layer В): a text scene of one line per node, indentation = nesting,
 * that expands into nodes of the canvas model and compacts back. Nothing is stored in this form; it is the input and the output view of
 * the `canvas` tool.
 *
 *   frame #f1 Каталог 390x844 col pad=56,16,16 gap=12 fill=$bg
 *     text #t1 "Свежий хлеб" font="PT Sans"/700/28
 *     comp Button label="Заказать" w=fill go=screen:web/cart
 *
 * Forgiving on purpose: a unit may carry `px`, a colour is `#abc`/`rgb()`/a name/`$token`, a full Figma field (`layoutMode=HORIZONTAL`) is a
 * key too, a mistyped key is a warning with the nearest real one, and every problem of a scene is reported at once.
 * `expand` and `compact` are inverse: a node compacted (lossless) and expanded again is the same node; a normalised scene expanded and
 * compacted again is the same text. The check is built in: a short form is printed only if expanding it gives the field back, otherwise
 * the field goes to `raw={...}`.
 * Pure TypeScript: no disk, no browser.
 */
import { nodeLine, sortKeys } from "./format"
import { FIELD_DEFAULTS, FIELD_ORDER, FIELD_SCHEMAS, normalizeColor, TOKEN_RE, type CanvasNode, type FieldName, type NodeType, type Paint } from "./model"
import { CANVAS_ICON_NAMES } from "./canvas-icons"
import { suggestToken } from "./tokens"
import { tokenBase } from "./variables"
import { BUILTIN_FONT, RADIUS, SHADOWS, SHADOW_NAMES, SPACE, TEXT_STYLES, TEXT_STYLE_NAMES } from "./scales"

export interface SceneIssue { line: number; message: string; hint?: string }

// ---------------------------------------------------------------------------------------------------------------------------------
// tokenizer
// ---------------------------------------------------------------------------------------------------------------------------------
export interface Tok { kind: "word" | "str" | "kv"; text: string; key?: string }

function readQuoted(s: string, start: number): { value: string; end: number } {
  let i = start + 1
  let v = ""
  while (i < s.length) {
    const c = s[i]!
    if (c === "\\" && i + 1 < s.length) { const e = s[i + 1]!; v += e === "n" ? "\n" : e; i += 2; continue }
    if (c === "\"") return { value: v, end: i + 1 }
    v += c
    i++
  }
  return { value: v, end: i }
}
/** `"a b"` -> `a b`; a value with a quote only inside (`"PT Sans"/700`) keeps its quotes for the key's own parser. */
function unquote(v: string): string {
  if (v.startsWith("\"")) {
    const q = readQuoted(v, 0)
    if (q.end === v.length) return q.value
  }
  return v
}

/** One line into tokens: `word`, `"string"`, `key=value` (the value may hold quotes, brackets and spaces inside them). */
export function tokenizeLine(s: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  const n = s.length
  while (i < n) {
    const c = s[i]!
    if (c === " " || c === "\t") { i++; continue }
    if (c === "\"") {
      const { value, end } = readQuoted(s, i)
      out.push({ kind: "str", text: value })
      i = end
      continue
    }
    let j = i
    let depth = 0
    while (j < n) {
      const d = s[j]!
      if (d === "\"") { j = readQuoted(s, j).end; continue }
      if (d === "(" || d === "[" || d === "{") depth++
      else if (d === ")" || d === "]" || d === "}") depth = Math.max(0, depth - 1)
      else if ((d === " " || d === "\t") && depth === 0) break
      j++
    }
    const run = s.slice(i, j)
    i = j
    const m = /^([A-Za-z_][A-Za-z0-9_.-]*)=([\s\S]*)$/.exec(run)
    if (m) out.push({ kind: "kv", key: m[1]!, text: unquote(m[2]!) })
    else out.push({ kind: "word", text: run })
  }
  return out
}

const quoteIf = (s: string): string => (s === "" || /[\s"]/.test(s) ? JSON.stringify(s) : s)

// ---------------------------------------------------------------------------------------------------------------------------------
// scene tree
// ---------------------------------------------------------------------------------------------------------------------------------
export interface SceneNode { no: number; toks: Tok[]; children: SceneNode[] }

/** Lines with indentation into a tree. Any deeper indentation is a child; blank lines and `//` comments are skipped. */
export function parseSceneTree(text: string): SceneNode[] {
  const roots: SceneNode[] = []
  const stack: Array<{ indent: number; node: SceneNode }> = []
  text.replace(/\r/g, "").split("\n").forEach((raw, idx) => {
    if (raw.trim() === "" || raw.trim().startsWith("//")) return
    const expanded = raw.replace(/^\t+/, (t) => "  ".repeat(t.length))
    const indent = expanded.length - expanded.trimStart().length
    const node: SceneNode = { no: idx + 1, toks: tokenizeLine(expanded.trim()), children: [] }
    if (node.toks.length === 0) return
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop()
    if (stack.length) stack[stack.length - 1]!.node.children.push(node)
    else roots.push(node)
    stack.push({ indent, node })
  })
  return roots
}

// ---------------------------------------------------------------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------------------------------------------------------------
type TypeSpec = NodeType | "comp" | "inst"
const TYPE_WORDS: Record<string, TypeSpec> = {
  frame: "FRAME", f: "FRAME", row: "FRAME", col: "FRAME", column: "FRAME", grid: "FRAME", box: "FRAME", stack: "FRAME",
  rect: "RECTANGLE", rectangle: "RECTANGLE", ellipse: "ELLIPSE", circle: "ELLIPSE", oval: "ELLIPSE", line: "LINE",
  poly: "REGULAR_POLYGON", polygon: "REGULAR_POLYGON", star: "STAR", vec: "VECTOR", vector: "VECTOR", path: "VECTOR",
  bool: "BOOLEAN_OPERATION", boolean: "BOOLEAN_OPERATION", text: "TEXT", t: "TEXT", label: "TEXT",
  img: "RECTANGLE", image: "RECTANGLE", pic: "RECTANGLE", group: "GROUP", g: "GROUP", section: "SECTION",
  component: "COMPONENT", componentset: "COMPONENT_SET", slice: "SLICE", unsupported: "UNSUPPORTED", comp: "comp", inst: "inst", instance: "comp",
}
const TYPE_LAYOUT: Record<string, "HORIZONTAL" | "VERTICAL" | "GRID"> = { row: "HORIZONTAL", col: "VERTICAL", column: "VERTICAL", grid: "GRID", stack: "VERTICAL" }
const ID_PREFIX: Record<string, string> = { FRAME: "f", RECTANGLE: "r", ELLIPSE: "e", LINE: "l", REGULAR_POLYGON: "p", STAR: "s", VECTOR: "v", BOOLEAN_OPERATION: "o", TEXT: "t", GROUP: "g", SECTION: "x", COMPONENT: "c", COMPONENT_SET: "k", SLICE: "z", UNSUPPORTED: "u", INSTANCE: "i" }
export const TYPE_LABEL: Record<string, string> = { FRAME: "Frame", RECTANGLE: "Rectangle", ELLIPSE: "Ellipse", LINE: "Line", REGULAR_POLYGON: "Polygon", STAR: "Star", VECTOR: "Vector", BOOLEAN_OPERATION: "Boolean", TEXT: "Text", GROUP: "Group", SECTION: "Section", COMPONENT: "Component", COMPONENT_SET: "Component set", SLICE: "Slice", UNSUPPORTED: "Unsupported", INSTANCE: "Instance" }
const PRINT_WORD: Record<string, string> = { FRAME: "frame", RECTANGLE: "rect", ELLIPSE: "ellipse", LINE: "line", REGULAR_POLYGON: "poly", STAR: "star", VECTOR: "vec", BOOLEAN_OPERATION: "bool", TEXT: "text", GROUP: "group", SECTION: "section", COMPONENT: "component", COMPONENT_SET: "componentset", SLICE: "slice", UNSUPPORTED: "unsupported", INSTANCE: "comp" }

const FLAGS = new Set(["row", "col", "column", "wrap", "abs", "grow", "clip", "noclip", "hide", "lock", "mask", "u", "underline", "strike", "italic", "i", "back", "on", "stack", "wide", "switch", "chev", "dot", "disabled", "loading", "pressed", "selected", "focus", "line", "status", "inset", "web"])

const NAMED: Record<string, string> = { white: "#ffffff", black: "#000000", red: "#e5484d", green: "#30a46c", blue: "#0034ff", gray: "#8b8d98", grey: "#8b8d98", orange: "#f76b15", yellow: "#ffc53d", transparent: "#00000000", purple: "#8e4ec6", pink: "#d6409f" }
const WEIGHTS: Record<string, number> = { thin: 100, light: 300, regular: 400, normal: 400, medium: 500, semibold: 600, bold: 700, extrabold: 800, black: 900 }

// ---------------------------------------------------------------------------------------------------------------------------------
// context
// ---------------------------------------------------------------------------------------------------------------------------------
export type CompHook = (name: string, kvs: Array<[string, string]>, flags: Set<string>, parent?: SceneParent | null) =>
  | { kind: "macro"; scene: string; /** keys and flags of the line the macro uses up (not passed on to its first node) */ drop?: string[] }
  | { kind: "instance"; componentId: string; overrides?: Record<string, Record<string, unknown>>; rest: Array<[string, string]>; own?: Partial<Record<FieldName, unknown>> }
  | { kind: "error"; message: string; hint?: string }
  | null

export interface ExpandCtx {
  /** A new id, unique in the whole document (components are looked up by id across boards) and reserved. */
  newId(prefix: string): string
  /** An id the agent chose: the same when free, else a renamed one (`x-2`). Reserved. */
  claimId(id: string): string
  /** A board by screen key, id, `#id` or name. */
  boardRef?(ref: string): { id: string; screen?: string } | null
  /** The text a board is named by in `go=`: its screen key or `board:<id>`. */
  boardRefOf?(id: string): string | null
  /** Families the page carries besides the built-in Geist and PT Sans (downloaded fonts): any other family is drawn in Geist, and the scene says so. */
  fonts?: readonly string[]
  /** Size words the project adds to the built-in ones (`space.m`, `radius.card` variables of the brand): `pad=` and `r=` read them first. */
  scales?: { space?: Record<string, number>; radius?: Record<string, number> }
  /** Token names that exist (for hints on `$unknown`). */
  vars?: readonly string[]
  comp?: CompHook
}

export interface ExpandResult { nodes: CanvasNode[]; errors: SceneIssue[]; warnings: SceneIssue[]; idMap: Record<string, string> }

export interface SceneParent { type: NodeType; layout: "HORIZONTAL" | "VERTICAL" | "GRID" | null }
export const parentOf = (n: CanvasNode): SceneParent => ({ type: n.type, layout: n.layoutMode === "HORIZONTAL" || n.layoutMode === "VERTICAL" || n.layoutMode === "GRID" ? n.layoutMode : null })

// ---------------------------------------------------------------------------------------------------------------------------------
// value parsers
// ---------------------------------------------------------------------------------------------------------------------------------
class Bad extends Error { constructor(msg: string, readonly hint?: string) { super(msg) } }

const num = (v: string, what = "a number"): number => {
  const m = /^(-?\d*\.?\d+)(?:px)?$/.exec(v.trim())
  if (!m) throw new Bad(`${JSON.stringify(v)} is not ${what}`, "numbers are plain: 12, -4, 0.5 (px is allowed)")
  return Number(m[1])
}
const nums = (v: string, min: number, max: number, what: string, words?: Readonly<Record<string, number>>): number[] => {
  const parts = v.split(",").map((s) => s.trim()).filter((s) => s !== "")
  if (parts.length < min || parts.length > max) throw new Bad(`${what} takes ${min === max ? min : `${min}-${max}`} numbers, got ${parts.length}`)
  return parts.map((p) => {
    const w = words?.[p.toLowerCase()]
    if (w !== undefined) return w
    if (words && /^[a-z][a-z0-9]*$/i.test(p)) throw new Bad(`${what}=${v}: "${p}" is not a size word`, `${what} words: ${Object.keys(words).join(" ")}; or a number`)
    return num(p)
  })
}

function colorOf(v: string): string {
  const s = v.trim()
  if (s.startsWith("$")) { if (!TOKEN_RE.test(s)) throw new Bad(`${s} is not a token name`); return s }
  const rgb = /^rgba?\(\s*(-?[\d.]+%?)\s*[, ]\s*(-?[\d.]+%?)\s*[, ]\s*(-?[\d.]+%?)\s*(?:[,/]\s*(-?[\d.]+%?)\s*)?\)$/i.exec(s)
  if (rgb) {
    const ch = (t: string): number => Math.min(255, Math.max(0, Math.round(t.endsWith("%") ? (parseFloat(t) / 100) * 255 : parseFloat(t))))
    const a = rgb[4] === undefined ? 255 : Math.min(255, Math.max(0, Math.round((rgb[4].endsWith("%") ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4])) * 255)))
    const h = (n: number): string => n.toString(16).padStart(2, "0")
    return `#${h(ch(rgb[1]!))}${h(ch(rgb[2]!))}${h(ch(rgb[3]!))}${a === 255 ? "" : h(a)}`
  }
  const named = NAMED[s.toLowerCase()]
  if (named) return named
  const nc = normalizeColor(s)
  if (typeof nc === "string" && /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/.test(nc)) return nc
  throw new Bad(`${JSON.stringify(v)} is not a colour`, "use #rrggbb, #rgb, rgb(r,g,b), a name (white, black, red ...) or a token like $accent")
}

/** Split on top-level separators (not inside parentheses or quotes). */
function splitTop(v: string, sep = ","): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ""
  let q = false
  for (const c of v) {
    if (c === "\"") q = !q
    if (!q) { if (c === "(" || c === "[" || c === "{") depth++; else if (c === ")" || c === "]" || c === "}") depth-- }
    if (c === sep && depth === 0 && !q) { out.push(cur); cur = "" } else cur += c
  }
  out.push(cur)
  return out
}

const GRADIENTS: Record<string, Paint["type"]> = { lin: "GRADIENT_LINEAR", linear: "GRADIENT_LINEAR", rad: "GRADIENT_RADIAL", radial: "GRADIENT_RADIAL", ang: "GRADIENT_ANGULAR", angular: "GRADIENT_ANGULAR", dia: "GRADIENT_DIAMOND", diamond: "GRADIENT_DIAMOND" }
const r4 = (n: number): number => Math.round(n * 10000) / 10000

/** A colour of a gradient stop, with an opacity after a slash: `$bg/0` (the token follows the theme), `#ffb36b/0.4`. */
function stopColorOf(v: string): string {
  const m = /^(.*)\/(\d*\.?\d+%?)$/.exec(v.trim())
  if (!m || /^rgba?\(/i.test(v.trim())) return colorOf(v)
  const o = Math.min(1, m[2]!.endsWith("%") ? parseFloat(m[2]!) / 100 : Number(m[2]))
  const c = colorOf(m[1]!)
  return c.startsWith("$") ? `${c}/${r4(o)}` : `${c.slice(0, 7)}${Math.round(o * 255).toString(16).padStart(2, "0")}`
}

function gradientOf(kind: string, body: string): Paint {
  const type = GRADIENTS[kind]!
  const parts = splitTop(body).map((s) => s.trim()).filter((s) => s !== "")
  let angle = 180
  if (type === "GRADIENT_LINEAR" && parts.length && /^-?\d*\.?\d+(?:deg)?$/.test(parts[0]!)) angle = num(parts.shift()!.replace("deg", ""))
  if (parts.length < 2) throw new Bad("a gradient needs at least two colours", "lin(90,#fff,#000)")
  const stops = parts.map((p, i) => {
    const at = /^(.*)@(\d*\.?\d+%?)$/.exec(p)
    const pos = at ? (at[2]!.endsWith("%") ? parseFloat(at[2]!) / 100 : Number(at[2])) : i / (parts.length - 1)
    return { position: r4(pos), color: stopColorOf(at ? at[1]! : p) }
  })
  let handles: Array<{ x: number; y: number }>
  if (type === "GRADIENT_LINEAR") {
    const t = (angle * Math.PI) / 180
    const dx = Math.sin(t), dy = -Math.cos(t)
    const k = (Math.abs(dx) + Math.abs(dy)) / 2
    const sx = 0.5 - dx * k, sy = 0.5 - dy * k, ex = 0.5 + dx * k, ey = 0.5 + dy * k
    handles = [{ x: sx, y: sy }, { x: ex, y: ey }, { x: sx - dy * k, y: sy + dx * k }]
  } else handles = [{ x: 0.5, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0.5, y: 1 }]
  return { type, gradientStops: stops, gradientHandlePositions: handles.map((h) => ({ x: r4(h.x), y: r4(h.y) })) }
}

const SCALE: Record<string, "FILL" | "FIT" | "TILE" | "STRETCH"> = { cover: "FILL", fill: "FILL", contain: "FIT", fit: "FIT", tile: "TILE", stretch: "STRETCH" }
function paintOf(v: string): Paint {
  const s = v.trim()
  const g = /^([a-z]+)\(([\s\S]*)\)$/i.exec(s)
  if (g && GRADIENTS[g[1]!.toLowerCase()]) return gradientOf(g[1]!.toLowerCase(), g[2]!)
  if (/^img:/i.test(s)) {
    const body = s.slice(4)
    const slash = body.lastIndexOf("/")
    const mode = slash > 0 ? SCALE[body.slice(slash + 1).toLowerCase()] : undefined
    return { type: "IMAGE", scaleMode: mode ?? "FILL", imageRef: mode ? body.slice(0, slash) : body }
  }
  const op = /^(.*)\/(\d*\.?\d+%?)$/.exec(s)
  if (op) {
    const o = op[2]!.endsWith("%") ? parseFloat(op[2]!) / 100 : Number(op[2])
    return { type: "SOLID", color: colorOf(op[1]!), opacity: r4(o) }
  }
  return { type: "SOLID", color: colorOf(s) }
}
const paintsOf = (v: string): Paint[] => (v.trim() === "none" || v.trim() === "" ? [] : splitTop(v).map((p) => paintOf(p)))

const ALIGN_MAIN: Record<string, string> = { start: "MIN", min: "MIN", left: "MIN", top: "MIN", center: "CENTER", mid: "CENTER", middle: "CENTER", end: "MAX", max: "MAX", right: "MAX", bottom: "MAX", between: "SPACE_BETWEEN", "space-between": "SPACE_BETWEEN", spread: "SPACE_BETWEEN" }
const ALIGN_CROSS: Record<string, string> = { start: "MIN", min: "MIN", left: "MIN", top: "MIN", center: "CENTER", mid: "CENTER", middle: "CENTER", end: "MAX", max: "MAX", right: "MAX", bottom: "MAX", baseline: "BASELINE" }
const ALIGN_PRINT_MAIN: Record<string, string> = { MIN: "start", CENTER: "center", MAX: "end", SPACE_BETWEEN: "between" }
const ALIGN_PRINT_CROSS: Record<string, string> = { MIN: "start", CENTER: "center", MAX: "end", BASELINE: "baseline" }

const BLEND_WORDS: Record<string, string> = { multiply: "MULTIPLY", screen: "SCREEN", overlay: "OVERLAY", darken: "DARKEN", lighten: "LIGHTEN", normal: "NORMAL", difference: "DIFFERENCE", "soft-light": "SOFT_LIGHT", "hard-light": "HARD_LIGHT", "color-dodge": "COLOR_DODGE", "color-burn": "COLOR_BURN", exclusion: "EXCLUSION", hue: "HUE", saturation: "SATURATION", color: "COLOR", luminosity: "LUMINOSITY" }
const CONSTRAINT_H: Record<string, string> = { l: "MIN", left: "MIN", r: "MAX", right: "MAX", c: "CENTER", center: "CENTER", lr: "STRETCH", stretch: "STRETCH", scale: "SCALE" }
const CONSTRAINT_V: Record<string, string> = { t: "MIN", top: "MIN", b: "MAX", bottom: "MAX", c: "CENTER", center: "CENTER", tb: "STRETCH", stretch: "STRETCH", scale: "SCALE" }
const TRIGGERS: Record<string, string> = { click: "ON_CLICK", tap: "ON_CLICK", press: "ON_PRESS", hover: "ON_HOVER", drag: "ON_DRAG" }
const TRIGGER_PRINT: Record<string, string> = { ON_CLICK: "click", ON_PRESS: "press", ON_HOVER: "hover", ON_DRAG: "drag" }
const EASES: Record<string, string> = { out: "EASE_OUT", in: "EASE_IN", inout: "EASE_IN_AND_OUT", linear: "LINEAR" }
const EASE_PRINT: Record<string, string> = { EASE_OUT: "out", EASE_IN: "in", EASE_IN_AND_OUT: "inout", LINEAR: "linear" }
const ANIMS: Record<string, { type: string; direction?: string }> = {
  "push-left": { type: "PUSH", direction: "LEFT" }, "push-right": { type: "PUSH", direction: "RIGHT" }, "push-up": { type: "PUSH", direction: "TOP" }, "push-down": { type: "PUSH", direction: "BOTTOM" },
  "slide-left": { type: "MOVE_IN", direction: "LEFT" }, "slide-right": { type: "MOVE_IN", direction: "RIGHT" }, "slide-up": { type: "MOVE_IN", direction: "BOTTOM" }, "slide-down": { type: "MOVE_IN", direction: "TOP" },
  fade: { type: "DISSOLVE" }, dissolve: { type: "DISSOLVE" }, smart: { type: "SMART_ANIMATE" }, instant: { type: "DISSOLVE" },
}
const ANIM_PRINT = ["push-left", "push-right", "push-up", "push-down", "slide-left", "slide-right", "slide-up", "slide-down", "fade", "smart"]

/** Every key the table knows (for hints). */
export const SCENE_KEYS = ["x", "y", "w", "h", "gap", "pad", "wrap", "jc", "ai", "abs", "grow", "clip", "noclip", "fill", "stroke", "dash", "sides", "r", "smooth", "op", "blend", "rot", "shadow", "ishadow", "blur", "bblur", "mask", "font", "c", "ta", "va", "ls", "lh", "case", "u", "strike", "italic", "auto", "lines", "go", "on", "anim", "ms", "ease", "bind", "data", "repeat", "role", "note", "icon", "hide", "t", "lock", "constraints", "raw", "n", "grid", "src", "d", "pts", "bool", "id", "minw", "maxw", "minh", "maxh"] as const

// ---------------------------------------------------------------------------------------------------------------------------------
// expanding one line
// ---------------------------------------------------------------------------------------------------------------------------------
type Draft = Record<string, unknown> & { style?: Record<string, unknown>; gora?: Record<string, unknown> }
interface Local { scales?: ExpandCtx["scales"]; explicitW: boolean; explicitH: boolean; /** x or y was written (not raw) */ xy?: boolean; fonts?: readonly string[]; goTarget?: string; trigger?: string; anim?: string; ms?: number; ease?: string; warn: (m: string, hint?: string) => void }
type Safe = { safeParse: (x: unknown) => { success: boolean; data?: unknown; error?: { issues: Array<{ message: string; path: Array<string | number> }> } } }

const setStyle = (d: Draft, k: string, v: unknown): void => { d.style = { ...(d.style ?? {}), [k]: v } }
const setGora = (d: Draft, k: string, v: unknown): void => { d.gora = { ...(d.gora ?? {}), [k]: v } }
const nearest = (word: string, keys: readonly string[]): string | null => suggestToken(word, keys)
const pick = <T>(table: Record<string, T>, v: string, what: string, hint: string): T => {
  const r = table[v.trim().toLowerCase()]
  if (r === undefined) throw new Bad(`${what}=${v}: not known`, hint)
  return r
}

function applyKey(d: Draft, key: string, val: string, type: NodeType, loc: Local): void {
  const k = key.toLowerCase()
  switch (k) {
    case "x": d.x = num(val); loc.xy = true; return
    case "y": d.y = num(val); loc.xy = true; return
    case "w": case "width": case "h": case "height": {
      const horizontal = k.startsWith("w")
      const word = val.trim().toLowerCase()
      if (word === "fill" || word === "hug" || word === "fixed") {
        d[horizontal ? "layoutSizingHorizontal" : "layoutSizingVertical"] = word.toUpperCase()
        if (word === "fixed") loc[horizontal ? "explicitW" : "explicitH"] = true
        return
      }
      d[horizontal ? "w" : "h"] = num(val)
      delete d[horizontal ? "layoutSizingHorizontal" : "layoutSizingVertical"]
      loc[horizontal ? "explicitW" : "explicitH"] = true
      return
    }
    case "minw": d.minWidth = num(val); return
    case "maxw": d.maxWidth = num(val); return
    case "minh": d.minHeight = num(val); return
    case "maxh": d.maxHeight = num(val); return
    case "gap": { const [a, b] = nums(val, 1, 2, "gap", { ...SPACE, ...loc.scales?.space }); d.itemSpacing = a; if (b !== undefined) d.counterAxisSpacing = b; return }
    case "pad": case "padding": {
      const p = nums(val, 1, 4, "pad", { ...SPACE, ...loc.scales?.space })
      const [t, r, b, l] = p.length === 1 ? [p[0]!, p[0]!, p[0]!, p[0]!] : p.length === 2 ? [p[0]!, p[1]!, p[0]!, p[1]!] : p.length === 3 ? [p[0]!, p[1]!, p[2]!, p[1]!] : [p[0]!, p[1]!, p[2]!, p[3]!]
      d.paddingTop = t; d.paddingRight = r; d.paddingBottom = b; d.paddingLeft = l
      return
    }
    case "jc": d.primaryAxisAlignItems = pick(ALIGN_MAIN, val, "jc", "start, center, end, between"); return
    case "ai": d.counterAxisAlignItems = pick(ALIGN_CROSS, val, "ai", "start, center, end, baseline"); return
    case "grid": {
      const m = /^(\d+)x(\d+)$/.exec(val.trim())
      if (!m) throw new Bad(`grid=${val}: use columnsXrows, like grid=3x2`)
      d.layoutMode = "GRID"; d.gridColumnCount = Number(m[1]); d.gridRowCount = Number(m[2]); return
    }
    case "fill": case "bg": case "background": d.fills = paintsOf(val); return
    case "src": d.fills = [paintOf(val.startsWith("img:") ? val : `img:${val}`)]; return
    case "stroke": {
      const parts = splitTop(val, "/")
      const col = parts[0]!.trim()
      d.strokes = col === "none" ? [] : splitTop(col).map((p) => paintOf(p))
      if (parts[1] !== undefined && parts[1] !== "") d.strokeWeight = num(parts[1])
      if (parts[2] !== undefined) d.strokeAlign = pick({ in: "INSIDE", inside: "INSIDE", out: "OUTSIDE", outside: "OUTSIDE", center: "CENTER" }, parts[2], "stroke align", "in, out, center")
      return
    }
    case "dash": d.strokeDashes = nums(val, 1, 6, "dash"); return
    case "sides": { const s = nums(val, 4, 4, "sides"); d.individualStrokeWeights = { top: s[0]!, right: s[1]!, bottom: s[2]!, left: s[3]! }; return }
    case "r": case "radius": case "round": {
      const p = nums(val, 1, 4, "r", { ...RADIUS, ...loc.scales?.radius })
      if (p.length === 1) d.cornerRadius = p[0]!
      else if (p.length === 4) d.rectangleCornerRadii = p
      else throw new Bad("r takes 1 or 4 numbers: r=12 or r=12,12,0,0 (top-left, top-right, bottom-right, bottom-left)")
      return
    }
    case "smooth": d.cornerSmoothing = num(val); return
    case "op": case "opacity": { const n = num(val.replace("%", "")); d.opacity = val.includes("%") ? n / 100 : n; return }
    case "blend": d.blendMode = pick(BLEND_WORDS, val, "blend", Object.keys(BLEND_WORDS).slice(0, 6).join(", ")); return
    case "rot": case "rotate": case "rotation": d.rotation = num(val.replace("deg", "")); return
    case "shadow": case "ishadow": {
      const word = val.trim().toLowerCase()
      if (k === "shadow" && SHADOWS[word]) {
        d.effects = [...((d.effects as unknown[]) ?? []), ...SHADOWS[word]!.map((e) => ({ type: "DROP_SHADOW", visible: true, color: e.color, offset: { x: 0, y: e.y }, radius: e.blur, spread: e.spread ?? 0, blendMode: "NORMAL" }))]
        return
      }
      if (word === "none") { d.effects = []; return }
      if (/^[a-z]+$/.test(word)) throw new Bad(`shadow=${val}: not known`, `shadow=${SHADOW_NAMES.join("|")} or x,y,blur[,spread],colour`)
      const parts = splitTop(val).map((s) => s.trim())
      if (parts.length < 4 || parts.length > 5) throw new Bad(`${k}=${val}: use x,y,blur[,spread],colour`, "shadow=0,4,12,#0003")
      const color = colorOf(parts[parts.length - 1]!)
      const n = parts.slice(0, -1).map((p) => num(p))
      d.effects = [...((d.effects as unknown[]) ?? []), { type: k === "shadow" ? "DROP_SHADOW" : "INNER_SHADOW", visible: true, color, offset: { x: n[0]!, y: n[1]! }, radius: n[2]!, spread: n[3] ?? 0, blendMode: "NORMAL" }]
      return
    }
    case "blur": case "bblur": d.effects = [...((d.effects as unknown[]) ?? []), { type: k === "blur" ? "LAYER_BLUR" : "BACKGROUND_BLUR", visible: true, radius: num(val) }]; return
    case "mask": { d.isMask = true; d.maskType = pick({ alpha: "ALPHA", lum: "LUMINANCE", luminance: "LUMINANCE", vec: "VECTOR", vector: "VECTOR", "": "ALPHA", true: "ALPHA" }, val, "mask", "alpha, lum, vec"); return }
    case "font": {
      const m = /^(?:"([^"]+)"|([^/]*))(?:\/([^/]*))?(?:\/([^/]*))?(?:\/([^/]*))?$/.exec(val.trim())
      if (!m) throw new Bad(`font=${val}: use family/weight/size[/line-height]`, "font=Geist/600/20, or a style word: t=title|h|body|label|sub|cap")
      const fam = (m[1] ?? m[2] ?? "").trim()
      if (fam) {
        setStyle(d, "fontFamily", fam)
        if (loc.fonts && fam !== BUILTIN_FONT && fam !== "PT Sans" && !loc.fonts.includes(fam)) loc.warn(`font ${fam} is not on the page: the text is drawn in ${BUILTIN_FONT}`, "leave the family out (Geist) or download the font first")
      }
      const wv = m[3]?.trim().toLowerCase()
      if (wv) setStyle(d, "fontWeight", WEIGHTS[wv] ?? num(wv, "a weight like 400 or bold"))
      if (m[4]?.trim()) setStyle(d, "fontSize", num(m[4]))
      if (m[5]?.trim()) { setStyle(d, "lineHeightPx", num(m[5])); setStyle(d, "lineHeightUnit", "PIXELS") }
      return
    }
    case "ts": case "t": {
      const st = TEXT_STYLES[val.trim().toLowerCase()]
      if (!st) throw new Bad(`t=${val}: not a text style`, `t=${TEXT_STYLE_NAMES.join("|")}`)
      setStyle(d, "fontFamily", BUILTIN_FONT); setStyle(d, "fontWeight", st.weight); setStyle(d, "fontSize", st.size)
      setStyle(d, "lineHeightPx", st.lineHeight); setStyle(d, "lineHeightUnit", "PIXELS")
      if (st.letterSpacing !== undefined) setStyle(d, "letterSpacing", st.letterSpacing)
      if (st.color) d.fills = [{ type: "SOLID", color: st.color }]
      return
    }
    case "size": case "fs": case "fontsize": setStyle(d, "fontSize", num(val)); return
    case "weight": case "fw": setStyle(d, "fontWeight", WEIGHTS[val.toLowerCase()] ?? num(val)); return
    case "c": case "color": case "tc": d.fills = [paintOf(val)]; return
    case "ta": setStyle(d, "textAlignHorizontal", pick({ left: "LEFT", center: "CENTER", right: "RIGHT", just: "JUSTIFIED", justify: "JUSTIFIED", start: "LEFT", end: "RIGHT" }, val, "ta", "left, center, right, just")); return
    case "va": setStyle(d, "textAlignVertical", pick({ top: "TOP", mid: "CENTER", middle: "CENTER", center: "CENTER", bottom: "BOTTOM" }, val, "va", "top, mid, bottom")); return
    case "ls": setStyle(d, "letterSpacing", num(val)); return
    case "lh": setStyle(d, "lineHeightPx", num(val)); setStyle(d, "lineHeightUnit", "PIXELS"); return
    case "case": setStyle(d, "textCase", pick({ upper: "UPPER", lower: "LOWER", title: "TITLE", none: "ORIGINAL", original: "ORIGINAL", smallcaps: "SMALL_CAPS" }, val, "case", "upper, lower, title")); return
    case "auto": setStyle(d, "textAutoResize", pick({ w: "WIDTH_AND_HEIGHT", wh: "WIDTH_AND_HEIGHT", h: "HEIGHT", none: "NONE", fixed: "NONE", truncate: "TRUNCATE" }, val, "auto", "w, h, wh, none")); return
    case "lines": setStyle(d, "textTruncation", "ENDING"); setStyle(d, "maxLines", num(val)); return
    case "go": {
      const gv = val.trim()
      if (/^url:/i.test(gv) && !/^url:(https?:\/\/|mailto:|tel:|\/(?!\/))/i.test(gv)) throw new Bad(`go=${val}: only http, https, mailto, tel and /path links are allowed`, "go=url:https://example.com")
      loc.goTarget = val; return
    }
    case "on": loc.trigger = pick(TRIGGERS, val, "on", "click, press, hover, drag"); return
    case "anim": pick(ANIMS, val, "anim", Object.keys(ANIMS).join(", ")); loc.anim = val.trim().toLowerCase(); return
    case "ms": loc.ms = num(val); return
    case "ease": pick(EASES, val, "ease", "in, out, inout, linear"); loc.ease = val.trim().toLowerCase(); return
    case "bind": setGora(d, "bind", val); return
    case "data": setGora(d, "data", { ...((d.gora?.data as object) ?? {}), source: val }); return
    case "repeat": setGora(d, "data", { ...((d.gora?.data as object) ?? {}), repeat: val }); return
    case "role": setGora(d, "role", val); return
    case "note": setGora(d, "note", val); return
    case "icon": {
      if (!CANVAS_ICON_NAMES.includes(val)) { const near = nearest(val, CANVAS_ICON_NAMES); loc.warn(`unknown icon ${val}`, near ? `did you mean ${near}?` : `icons: ${CANVAS_ICON_NAMES.join(" ")}`) }
      setGora(d, "icon", val); return
    }
    case "screen": case "dev": return // board keys, read by the caller
    case "constraints": {
      const [h, v] = val.split(",").map((s) => s.trim().toLowerCase())
      const ch = h ? CONSTRAINT_H[h] : "MIN", cv = v ? CONSTRAINT_V[v] : "MIN"
      if (!ch || !cv) throw new Bad(`constraints=${val}: horizontal l|r|c|lr|scale, vertical t|b|c|tb|scale`, "constraints=lr,top")
      d.constraints = { horizontal: ch, vertical: cv }
      return
    }
    case "pts": d.pointCount = num(val); return
    case "d": d.fillGeometry = [{ path: val, windingRule: "NONZERO" }]; return
    case "bool": d.booleanOperation = pick({ union: "UNION", sub: "SUBTRACT", subtract: "SUBTRACT", int: "INTERSECT", intersect: "INTERSECT", xor: "EXCLUDE", exclude: "EXCLUDE" }, val, "bool", "union, sub, int, xor"); return
    case "raw": {
      let obj: unknown
      try { obj = JSON.parse(val) } catch { throw new Bad("raw= must be a JSON object, like raw={\"strokeCap\":\"ROUND\"}") }
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) throw new Bad("raw= must be a JSON object")
      for (const [rk, rv] of Object.entries(obj as Record<string, unknown>)) {
        if (rk === "ext") { d.ext = rv; continue }
        if (!Object.hasOwn(FIELD_SCHEMAS, rk)) throw new Bad(`raw: unknown field ${rk}`, nearest(rk, Object.keys(FIELD_SCHEMAS)) ?? undefined)
        if (rv === null) { d.__remove = [...((d.__remove as string[]) ?? []), rk]; continue }
        const r = (FIELD_SCHEMAS[rk as FieldName] as Safe).safeParse(rv)
        if (!r.success) throw new Bad(`raw: ${rk}: ${r.error?.issues[0]?.message ?? "invalid"}`)
        d[rk] = r.data
      }
      return
    }
  }
  // a full Figma field name
  const field = FIELD_ORDER.find((f) => f.toLowerCase() === k)
  if (field && field !== "ext") {
    let value: unknown = val
    const t = val.trim()
    if (/^[[{]/.test(t) || t === "true" || t === "false") { try { value = JSON.parse(t) } catch { throw new Bad(`${key}: not valid JSON`) } }
    else if (/^-?\d*\.?\d+(?:px)?$/.test(t)) value = Number(t.replace("px", ""))
    const schema = FIELD_SCHEMAS[field] as Safe
    let r = schema.safeParse(value)
    // an enum written in lower case (`layoutMode=horizontal`, `strokeAlign=center`)
    if (!r.success && typeof value === "string") { const up = schema.safeParse(value.trim().toUpperCase().replace(/-/g, "_")); if (up.success) r = up }
    if (!r.success) throw new Bad(`${key}=${val}: ${r.error?.issues[0]?.message ?? "invalid"}`)
    ;(d as Record<string, unknown>)[field] = r.data
    return
  }
  const near = nearest(k, [...SCENE_KEYS, "size", ...FIELD_ORDER])
  loc.warn(`unknown key ${key}`, near ? `did you mean ${near}?` : undefined)
  void type
}

/** The call of a kit macro as text, without ids: `comp Button "Войти" wide`. */
function kitCallText(toks: Tok[], name: string): string {
  const out: string[] = ["comp", name]
  let skipped = false
  for (const t of toks.slice(1)) {
    if (t.kind === "word" && (/^#[A-Za-z0-9_.:;-]+$/.test(t.text))) continue
    if (t.kind === "kv" && t.key!.toLowerCase() === "id") continue
    if (!skipped && t.kind === "word" && t.text === name) { skipped = true; continue }
    if (t.kind === "str") out.push(JSON.stringify(t.text))
    else if (t.kind === "kv") out.push(`${t.key}=${quoteIf(t.text)}`)
    else out.push(t.text)
  }
  return out.join(" ")
}

function findSlot(n: SceneNode, name = "@slot"): { parent: SceneNode; index: number } | null {
  for (let i = 0; i < n.children.length; i++) {
    const c = n.children[i]!
    if (c.toks[0]?.text === name) return { parent: n, index: i }
    const r = findSlot(c, name)
    if (r) return r
  }
  return null
}
/** An overlay among the children of a macro (a Sheet, a Dialog, a Fab, a Toast or anything `abs`): it goes after the content, on top. */
const OVERLAYS = new Set(["sheet", "dialog", "fab", "toast"])
function isOverlayLine(c: SceneNode): boolean {
  const [a, b] = c.toks
  const name = a?.kind === "word" && a.text.toLowerCase() === "comp" ? b?.text : a?.text
  return c.toks.some((t) => t.kind === "word" && t.text === "abs") || (name !== undefined && OVERLAYS.has(name.toLowerCase()))
}

const roundN = (n: number): number => Math.round(n * 100) / 100
const estimateTextWidth = (chars: string, size: number): number => Math.max(1, Math.round(chars.split("\n").reduce((m, l) => Math.max(m, l.length), 0) * size * 0.56 + 2))

function goActions(loc: Local, ctx: ExpandCtx, d: Draft): void {
  const raw = loc.goTarget
  if (raw === undefined) return
  const anim = loc.anim ? ANIMS[loc.anim]! : null
  const transition = anim || loc.ms !== undefined || loc.ease
    ? { type: anim?.type ?? "DISSOLVE", ...(anim?.direction ? { direction: anim.direction } : {}), duration: (loc.ms ?? 300) / 1000, easing: { type: EASES[loc.ease ?? "out"] ?? "EASE_OUT" } }
    : null
  const t = raw.trim()
  let action: Record<string, unknown> | null = null
  if (t === "back") action = { type: "BACK" }
  else if (/^url:/i.test(t)) action = { type: "URL", url: t.slice(4), openInNewTab: true }
  else {
    const overlay = /^overlay:/i.test(t)
    const ref = overlay ? t.slice(8) : t
    const hit = ctx.boardRef?.(ref) ?? null
    if (hit) {
      action = { type: "NODE", destinationId: hit.id, navigation: overlay ? "OVERLAY" : "NAVIGATE", ...(transition ? { transition } : {}) }
      if (hit.screen && !overlay) setGora(d, "go", hit.screen)
    } else if (/^screen:/.test(ref)) {
      setGora(d, "go", ref)
      loc.warn(`go=${raw}: that screen is not drawn yet, kept as a pending link`, "draw it, then run the link action")
    } else loc.warn(`go=${raw}: no board has that screen key, id or name`, "go=screen:app/slug, go=board:<id>, go=<board name>, go=back, go=url:https://...")
  }
  if (action) d.interactions = [{ trigger: { type: loc.trigger ?? "ON_CLICK" }, actions: [action] }]
}

/** Finish a draft: context defaults (a column child fills its width, a text takes a font). */
function finish(d: Draft, type: NodeType, parent: SceneParent | null, loc: Local): void {
  // x,y inside an auto-layout parent were silently ignored (the node sat in the flow): they mean "place it here", so the node is absolute
  if (loc.xy && parent !== null && parent.layout !== null && d.layoutPositioning === undefined) {
    d.layoutPositioning = "ABSOLUTE"
    loc.warn("x,y inside an auto-layout parent: the node is absolute (abs)", "write abs yourself to say it on purpose, or drop x,y to keep the node in the flow")
  }
  const flow = parent !== null && parent.layout !== null && d.layoutPositioning !== "ABSOLUTE"
  // what the renderer has no use for is said, not swallowed
  if (type === "FRAME" && d.layoutMode === undefined && (d.itemSpacing !== undefined || d.paddingTop !== undefined || d.primaryAxisAlignItems !== undefined || d.counterAxisAlignItems !== undefined)) {
    loc.warn("gap, pad, jc and ai do nothing on a frame without a direction", "write row or col (frame -> col) to lay the children out")
  }
  if (type === "TEXT" && ((d.strokes as unknown[] | undefined)?.length || d.cornerRadius !== undefined)) loc.warn("a text has no stroke or radius: wrap it in a frame", "col pad=m r=l stroke=$border/1/in")
  if (type === "TEXT") {
    if (!d.style || d.style.fontFamily === undefined) setStyle(d, "fontFamily", BUILTIN_FONT)
    if (d.style!.fontWeight === undefined) setStyle(d, "fontWeight", 400)
    if (d.style!.fontSize === undefined) setStyle(d, "fontSize", 16)
    if (d.fills === undefined) d.fills = [{ type: "SOLID", color: "$fg" }]
    if (d.style!.textAutoResize === undefined) {
      const fillW = d.layoutSizingHorizontal === "FILL" || (!loc.explicitW && flow && parent!.layout === "VERTICAL" && d.layoutSizingHorizontal === undefined)
      if (fillW && !loc.explicitW) { if (d.layoutSizingHorizontal === undefined) d.layoutSizingHorizontal = "FILL"; setStyle(d, "textAutoResize", "HEIGHT") }
      else if (loc.explicitW && !loc.explicitH) setStyle(d, "textAutoResize", "HEIGHT")
      else if (loc.explicitW && loc.explicitH) setStyle(d, "textAutoResize", "NONE")
      else if (!flow && d.w === undefined) { d.w = estimateTextWidth(String(d.characters ?? ""), Number(d.style!.fontSize)); setStyle(d, "textAutoResize", "HEIGHT") }
      else setStyle(d, "textAutoResize", "WIDTH_AND_HEIGHT")
    } else if (d.style!.textAutoResize === "HEIGHT" && d.w === undefined && d.layoutSizingHorizontal === undefined) {
      if (flow) d.layoutSizingHorizontal = "FILL"
      else d.w = estimateTextWidth(String(d.characters ?? ""), Number(d.style!.fontSize))
    }
    return
  }
  if (type === "INSTANCE") return // an instance takes its size from the component
  if (type === "FRAME" || type === "COMPONENT" || type === "COMPONENT_SET") {
    if (d.layoutMode === "HORIZONTAL" || d.layoutMode === "VERTICAL" || d.layoutMode === "GRID") {
      if (d.w === undefined && d.layoutSizingHorizontal === undefined) d.layoutSizingHorizontal = flow && parent!.layout === "VERTICAL" ? "FILL" : "HUG"
      if (d.h === undefined && d.layoutSizingVertical === undefined) d.layoutSizingVertical = "HUG"
    }
  }
  if (type === "GROUP") return
  if (d.w === undefined && d.layoutSizingHorizontal === undefined) { d.w = 100; loc.warn("no width: 100 is used", "give a size like 120x40 or w=fill") }
  if (d.h === undefined && d.layoutSizingVertical === undefined) {
    if (type === "LINE") d.h = 0
    else { d.h = 100; loc.warn("no height: 100 is used", "give a size like 120x40 or h=hug") }
  }
}

/** Expand a scene text into nodes. `parentId` puts the top lines under an existing node (else the first line is a root: no `p`). */
/** A board this wide is a page for a mouse. */
export const WEB_FROM = 900
/** The kit elements that have a desktop size (the flag `web`). */
const WEB_SIZED: ReadonlySet<string> = new Set(["button", "iconbutton", "input", "search", "chip", "listrow", "settingrow", "sectionheader", "segmented", "tabs", "editor"])

export function expandScene(text: string, ctx: ExpandCtx, options: { parentId?: string | null; parent?: SceneParent | null; web?: boolean } = {}): ExpandResult {
  let web = options.web === true
  /** Lines a component wrote: the size of what is inside it is its own business. */
  const made = new WeakSet<SceneNode>()
  const errors: SceneIssue[] = []
  const warnings: SceneIssue[] = []
  const idMap: Record<string, string> = {}
  const nodes: CanvasNode[] = []
  const tree = parseSceneTree(text)
  const err = (line: number, message: string, hint?: string): void => { errors.push({ line, message, ...(hint ? { hint } : {}) }) }
  const warnAt = (line: number) => (message: string, hint?: string): void => { warnings.push({ line, message, ...(hint ? { hint } : {}) }) }

  const walk = (sn: SceneNode, parentId: string | null, parent: SceneParent | null, depth: number): void => {
    if (depth > 60) { err(sn.no, "nesting is deeper than 60 levels"); return }
    const res = expandLine(sn, parentId, parent)
    if (!res) return
    nodes.push(res.node)
    if (parentId === null) web = (res.node.w ?? 0) >= WEB_FROM
    const pinfo = parentOf(res.node)
    for (const c of res.scene.children) walk(c, res.node.id, pinfo, depth + 1)
  }

  function expandLine(sn0: SceneNode, parentId: string | null, parent: SceneParent | null): { node: CanvasNode; scene: SceneNode } | null {
    let sn = sn0
    const warn = warnAt(sn.no)
    const first = sn.toks[0]!
    if (first.kind !== "word") { err(sn.no, `a line starts with the node type (frame, text, rect, comp ...), got ${first.kind === "str" ? "a string" : first.text}`); return null }
    const word = first.text.toLowerCase()
    let typeSpec = TYPE_WORDS[word]
    let compName: string | null = null
    if (!typeSpec) {
      // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
      if (ctx.comp && /^[A-ZА-Я]/.test(first.text)) { typeSpec = "comp"; compName = first.text }
      else { const near = nearest(word, Object.keys(TYPE_WORDS)); err(sn.no, `unknown node type "${first.text}"`, near ? `did you mean ${near}?` : "types: frame row col grid rect ellipse line poly star vec bool text img group comp inst component section"); return null }
    }
    const kvs: Array<[string, string]> = []
    const flags = new Set<string>()
    let idTok: string | null = null
    let nameTok: string | null = null
    let strTok: string | null = null
    const bare: string[] = []
    let pos: [number, number] | null = null
    let size: [number, number] | null = null
    for (const t of sn.toks.slice(1)) {
      if (t.kind === "kv") { kvs.push([t.key!, t.text]); continue }
      if (t.kind === "str") { if (strTok === null) strTok = t.text; else bare.push(t.text); continue }
      const w = t.text
      if (/^#[A-Za-z0-9_.:;-]+$/.test(w)) { idTok = w.slice(1); continue }
      const sz = /^(-?\d*\.?\d+)(?:px)?[x×](-?\d*\.?\d+)(?:px)?$/.exec(w)
      if (sz) { size = [Number(sz[1]), Number(sz[2])]; continue }
      const ps = /^(-?\d*\.?\d+),(-?\d*\.?\d+)$/.exec(w)
      if (ps) { pos = [Number(ps[1]), Number(ps[2])]; continue }
      if (FLAGS.has(w.toLowerCase())) { flags.add(w.toLowerCase()); continue }
      bare.push(w)
    }
    if ((typeSpec === "comp" || typeSpec === "inst") && compName === null) {
      if (bare.length) compName = bare.shift()!
      else if (strTok !== null) { compName = strTok; strTok = null }
    }
    let textBare: string[] = []
    if (typeSpec === "TEXT" && strTok === null) {
      let rem = bare.slice()
      if (rem.length > 1 && idTok === null && /^[a-z][a-z0-9_-]{0,19}$/.test(rem[0]!)) { idTok = rem[0]!; rem = rem.slice(1) }
      textBare = rem
    } else if (bare.length) {
      const w0 = bare[0]!
      if (idTok === null && /^[a-z][a-z0-9_-]{0,19}$/.test(w0)) { idTok = w0; nameTok = bare.join(" ") } else nameTok = bare.join(" ")
    }
    const layoutWord = TYPE_LAYOUT[word]
    const kvList: Array<[string, string]> = []
    for (const [k, v] of kvs) {
      const kl = k.toLowerCase()
      if (kl === "id") { idTok = v; continue }
      if (kl === "n" || kl === "name") { nameTok = v; continue }
      if (kl === "t" && typeSpec === "TEXT" && TEXT_STYLES[v.trim().toLowerCase()]) { kvList.push(["ts", v]); continue }
      if ((kl === "t" || kl === "text" || kl === "characters") && typeSpec !== "comp" && typeSpec !== "inst") { strTok = v; continue }
      if ((kl === "comp" || kl === "component") && (typeSpec === "inst" || typeSpec === "comp")) { compName = v; continue }
      kvList.push([k, v])
    }

    let instance: { componentId: string; overrides?: Record<string, Record<string, unknown>>; own?: Partial<Record<FieldName, unknown>> } | null = null
    let activeKvs = kvList
    if (typeSpec === "inst") {
      if (!compName) { err(sn.no, "inst needs the component: inst comp=<id or name>"); return null }
      instance = { componentId: compName }
    } else if (typeSpec === "comp") {
      if (!compName) { err(sn.no, "comp needs a component name: comp Button label=\"OK\""); return null }
      // on a page for a mouse the controls of the kit come in their desktop size; the word stays on the line, so it reads and expands the same later
      if (web && !made.has(sn) && !flags.has("web") && WEB_SIZED.has(compName.toLowerCase())) { flags.add("web"); sn = { ...sn, toks: [...sn.toks, { kind: "word", text: "web" } as Tok] } }
      const hit = ctx.comp?.(compName, strTok !== null ? [["_", strTok], ...kvList] : kvList, flags, parent) ?? null
      if (!hit) { err(sn.no, `no component "${compName}"`, "kit: Button IconButton Input Search Chip Badge Avatar Divider Icon ListRow SettingRow SectionHeader Card Section AppBar TabBar Segmented Tabs Editor Screen Sheet Dialog Fab Bubble ToolStep Composer QuestionCard EmptyState Banner Skeleton Toast StatusDot; yours: declare with the component action, then comp <name>"); return null }
      if (hit.kind === "error") { err(sn.no, hit.message, hit.hint); return null }
      if (hit.kind === "macro") {
        // the macro's lines replace this line; the keys of this line are appended to its first line, its children go under it
        const sub = parseSceneTree(hit.scene)
        if (!sub.length) { err(sn.no, `component ${compName} is empty`); return null }
        const head = sub[0]!
        const own0 = (x: SceneNode): void => { made.add(x); x.children.forEach(own0) }
        own0(head)
        const extra: Tok[] = []
        const own = sn.toks.slice(1)
        let skipped = false
        for (const t of own) {
          if (!skipped && t.kind === "word" && t.text === compName) { skipped = true; continue }
          if (t.kind === "str") continue // the positional text was handed to the macro as `_`
          if (hit.drop && ((t.kind === "kv" && hit.drop.includes(t.key!.toLowerCase())) || (t.kind === "word" && hit.drop.includes(t.text.toLowerCase())))) continue
          if (t.kind === "kv" && ["comp", "component"].includes(t.key!.toLowerCase())) continue
          extra.push(t)
        }
        head.toks = [...head.toks, ...extra]
        // `@slot` in the macro's lines is where the children of the line go (else they follow the macro's own)
        const slot = findSlot(head)
        const abs = findSlot(head, "@abs")
        const content = abs ? sn.children.filter((c) => !isOverlayLine(c)) : sn.children
        const overlays = abs ? sn.children.filter(isOverlayLine) : []
        // the markers go first from the back, so the indices of the one in front stay right
        const marks = [slot && { at: slot, kids: content }, abs && { at: abs, kids: overlays }].filter((m): m is { at: { parent: SceneNode; index: number }; kids: SceneNode[] } => !!m)
        if (!slot) head.children = [...head.children, ...content]
        for (const m of marks.sort((x, y) => (x.at.parent === y.at.parent ? y.at.index - x.at.index : 0))) m.at.parent.children.splice(m.at.index, 1, ...m.kids)
        const tag = (n: SceneNode): void => { n.no = sn.no; n.children.forEach(tag) }
        tag(head)
        const out = expandLine(head, parentId, parent)
        // the call is kept on the root (`gora.kit`), so a read prints the one line again while the subtree is still what the call makes
        if (out) out.node = { ...out.node, gora: { ...(out.node.gora ?? {}), kit: kitCallText(sn.toks, compName) } } as CanvasNode
        return out
      }
      instance = { componentId: hit.componentId, ...(hit.overrides ? { overrides: hit.overrides } : {}), ...(hit.own ? { own: hit.own } : {}) }
      activeKvs = hit.rest
    }

    const type: NodeType = typeSpec === "comp" || typeSpec === "inst" ? "INSTANCE" : typeSpec
    const draft: Draft = {}
    const loc: Local = { explicitW: false, explicitH: false, warn, ...(ctx.fonts ? { fonts: ctx.fonts } : {}), ...(ctx.scales ? { scales: ctx.scales } : {}) }
    if (layoutWord) draft.layoutMode = layoutWord
    if (flags.has("row")) draft.layoutMode = "HORIZONTAL"
    if (flags.has("col") || flags.has("column") || flags.has("stack")) draft.layoutMode = "VERTICAL"
    if (flags.has("wrap")) draft.layoutWrap = "WRAP"
    if (flags.has("abs")) draft.layoutPositioning = "ABSOLUTE"
    if (flags.has("clip")) draft.clipsContent = true
    if (flags.has("noclip")) draft.clipsContent = false
    if (flags.has("hide")) draft.visible = false
    if (flags.has("lock")) draft.locked = true
    if (flags.has("mask")) { draft.isMask = true; draft.maskType = "ALPHA" }
    if (flags.has("u") || flags.has("underline")) setStyle(draft, "textDecoration", "UNDERLINE")
    if (flags.has("strike")) setStyle(draft, "textDecoration", "STRIKETHROUGH")
    if (flags.has("italic") || flags.has("i")) setStyle(draft, "italic", true)
    if (pos) { draft.x = pos[0]; draft.y = pos[1]; loc.xy = true }
    if (size) { draft.w = size[0]; draft.h = size[1]; loc.explicitW = true; loc.explicitH = true }
    if (instance?.own) Object.assign(draft, instance.own)
    // a text style first, so the keys written after it (c=, size=) refine it
    for (const [k, v] of [...activeKvs].sort((a, b) => Number(b[0] === "ts") - Number(a[0] === "ts"))) {
      try { applyKey(draft, k, v, type, loc) } catch (e) { if (e instanceof Bad) err(sn.no, e.message, e.hint); else throw e }
    }
    // `grow`: fill the parent's main axis (after the keys, so a stray size cannot undo it)
    if (flags.has("grow")) { if (parent?.layout === "VERTICAL") { draft.layoutSizingVertical = "FILL"; delete draft.h; loc.explicitH = false } else { draft.layoutSizingHorizontal = "FILL"; delete draft.w; loc.explicitW = false } }
    // a wrapping row: one gap number is the gap between rows too
    if (draft.layoutWrap === "WRAP" && draft.itemSpacing !== undefined && draft.counterAxisSpacing === undefined) draft.counterAxisSpacing = draft.itemSpacing
    const characters = strTok ?? (textBare.length ? textBare.join(" ") : null)
    if (type === "TEXT") {
      if (characters === null) { err(sn.no, "a text node needs its text: text \"Hello\""); return null }
      draft.characters = characters
    }
    if (type === "INSTANCE") { draft.componentId = instance!.componentId; if (instance!.overrides && Object.keys(instance!.overrides).length) draft.overrides = instance!.overrides }
    if (type === "STAR" && draft.pointCount === undefined) draft.pointCount = 5
    if (type === "BOOLEAN_OPERATION" && draft.booleanOperation === undefined) draft.booleanOperation = "UNION"
    if ((word === "img" || word === "image" || word === "pic") && draft.fills === undefined) draft.fills = [{ type: "SOLID", color: "$surface" }]
    goActions(loc, ctx, draft)
    finish(draft, type, parent, loc)
    for (const f of (draft.__remove as string[] | undefined) ?? []) delete draft[f]
    delete draft.__remove
    if (ctx.vars) {
      const known = ctx.vars
      const check = (c: unknown): void => { if (typeof c === "string" && c.startsWith("$") && !known.includes(c.slice(1)) && !known.includes(tokenBase(c.slice(1)))) { const s = suggestToken(c.slice(1), known); warn(`unknown token ${c}`, s ? `did you mean $${s}?` : `known: ${known.slice(0, 12).map((v) => "$" + v).join(" ")}`) } }
      for (const p of [...((draft.fills as Paint[]) ?? []), ...((draft.strokes as Paint[]) ?? [])]) { check(p.color); for (const st of p.gradientStops ?? []) check(st.color) }
    }
    const id = idTok ? ctx.claimId(idTok) : ctx.newId(ID_PREFIX[type] ?? "n")
    if (idTok) { idMap[idTok] = id; if (id !== idTok) warn(`id ${idTok} is taken in the document: ${id} is used`) }
    const name = nameTok ?? (type === "TEXT" ? String(draft.characters).replace(/\s+/g, " ").trim().slice(0, 40) || TYPE_LABEL.TEXT! : type === "INSTANCE" ? (compName ?? TYPE_LABEL.INSTANCE!) : TYPE_LABEL[type] ?? type)
    const node: Record<string, unknown> = { id, type, name }
    if (parentId !== null) node.p = parentId
    for (const f of FIELD_ORDER) {
      if (draft[f] === undefined) continue
      if (f === "ext") { node.ext = draft.ext; continue }
      const r = (FIELD_SCHEMAS[f] as Safe).safeParse(draft[f])
      if (r.success) node[f] = r.data
      else err(sn.no, `${f}: ${(r.error?.issues[0]?.path ?? []).join(".")} ${r.error?.issues[0]?.message ?? "invalid"}`.replace("  ", " "))
    }
    return { node: node as unknown as CanvasNode, scene: sn }
  }

  tree.forEach((r) => walk(r, options.parentId ?? null, options.parent ?? null, 0))
  return { nodes, errors, warnings, idMap }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// compacting
// ---------------------------------------------------------------------------------------------------------------------------------
export interface CompactCtx {
  boardRefOf?: (id: string) => string | null
  boardRef?: ExpandCtx["boardRef"]
  /** Prints an instance as `comp <Name> <props>`: the name and the key=value strings, or null (then the instance prints as `inst`). */
  compPrint?: (node: CanvasNode) => { name: string; kvs: Array<[string, string]>; flags?: string[] } | null
  comp?: CompHook
  /** Lossless: what has no short form follows as `raw={...}`. Otherwise a `+raw(n)` summary. Default: lossless. */
  lossless?: boolean
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))
/** A field of a stored node against the same field of an expansion: a value the file drops (a zero padding, a default) equals no value. */
const sameField = (f: FieldName, a: unknown, b: unknown): boolean => same(a, b) || (a === undefined && f in FIELD_DEFAULTS && same(FIELD_DEFAULTS[f], b)) || (b === undefined && f in FIELD_DEFAULTS && same(FIELD_DEFAULTS[f], a))
const nn = (n: number): string => String(roundN(n))
const numList = (a: number[]): string => a.map(nn).join(",")

function paintText(p: Paint): string | null {
  if (p.visible === false) return null
  if (p.type === "SOLID") {
    if (typeof p.color !== "string") return null
    return p.opacity !== undefined && p.opacity !== 1 ? `${p.color}/${nn(p.opacity)}` : p.color
  }
  if (p.type === "IMAGE") {
    if (!p.imageRef) return null
    return `img:${p.imageRef}/${({ FILL: "cover", FIT: "contain", TILE: "tile", STRETCH: "stretch" } as Record<string, string>)[p.scaleMode ?? "FILL"] ?? "cover"}`
  }
  if (p.gradientStops && p.gradientHandlePositions && p.gradientHandlePositions.length >= 2) {
    const kind = ({ GRADIENT_LINEAR: "lin", GRADIENT_RADIAL: "rad", GRADIENT_ANGULAR: "ang", GRADIENT_DIAMOND: "dia" } as Record<string, string>)[p.type]
    if (!kind) return null
    const stops = p.gradientStops.map((s, i, a) => (Math.abs(s.position - i / (a.length - 1)) < 0.0001 ? s.color : `${s.color}@${nn(s.position)}`))
    if (p.type === "GRADIENT_LINEAR") {
      const [s, e] = p.gradientHandlePositions
      const ang = ((Math.atan2(e!.x - s!.x, -(e!.y - s!.y)) * 180) / Math.PI + 360) % 360
      return `lin(${nn(ang)},${stops.join(",")})`
    }
    return `${kind}(${stops.join(",")})`
  }
  return null
}
const paintsText = (ps: Paint[] | undefined): string | null => {
  if (!ps) return null
  if (ps.length === 0) return "none"
  const parts = ps.map(paintText)
  return parts.every((p): p is string => p !== null) ? parts.join(",") : null
}

/** The named text style a style is exactly (Geist, weight, size, line height in pixels, spacing), or null. */
function styleName(s: NonNullable<CanvasNode["style"]>): string | null {
  if (s.fontFamily !== BUILTIN_FONT || s.lineHeightUnit !== "PIXELS") return null
  for (const [name, sp] of Object.entries(TEXT_STYLES)) if (s.fontWeight === sp.weight && s.fontSize === sp.size && s.lineHeightPx === sp.lineHeight && s.letterSpacing === sp.letterSpacing) return name
  return null
}

interface Printer { fields: FieldName[]; tokens: (n: CanvasNode, ctx: CompactCtx, parent: SceneParent | null) => string[] | null }

const GROUPS: Printer[] = [
  { fields: ["x", "y"], tokens: (n, _c, parent) => {
    if (n.x === undefined && n.y === undefined) return []
    const flow = parent && parent.layout !== null && n.layoutPositioning !== "ABSOLUTE"
    return flow ? null : [`${nn(n.x ?? 0)},${nn(n.y ?? 0)}`]
  } },
  { fields: ["w", "h", "layoutSizingHorizontal", "layoutSizingVertical", "minWidth", "maxWidth", "minHeight", "maxHeight"], tokens: (n) => {
    const out: string[] = []
    const sh = n.layoutSizingHorizontal, sv = n.layoutSizingVertical
    const fixedW = (sh === undefined || sh === "FIXED") && n.w !== undefined, fixedH = (sv === undefined || sv === "FIXED") && n.h !== undefined
    if (fixedW && fixedH) out.push(`${nn(n.w!)}x${nn(n.h!)}`)
    else {
      if (fixedW) out.push(`w=${nn(n.w!)}`); else if (sh === "FILL" || sh === "HUG") out.push(`w=${sh.toLowerCase()}`)
      if (fixedH) out.push(`h=${nn(n.h!)}`); else if (sv === "FILL" || sv === "HUG") out.push(`h=${sv.toLowerCase()}`)
    }
    if (n.minWidth !== undefined) out.push(`minw=${nn(n.minWidth)}`)
    if (n.maxWidth !== undefined) out.push(`maxw=${nn(n.maxWidth)}`)
    if (n.minHeight !== undefined) out.push(`minh=${nn(n.minHeight)}`)
    if (n.maxHeight !== undefined) out.push(`maxh=${nn(n.maxHeight)}`)
    return out
  } },
  { fields: ["layoutMode", "layoutWrap", "itemSpacing", "counterAxisSpacing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "primaryAxisAlignItems", "counterAxisAlignItems", "layoutPositioning", "clipsContent", "gridColumnCount", "gridRowCount"], tokens: (n) => {
    const out: string[] = []
    if (n.layoutMode === "HORIZONTAL") out.push("row"); else if (n.layoutMode === "VERTICAL") out.push("col")
    else if (n.layoutMode === "GRID") { if (n.gridColumnCount === undefined || n.gridRowCount === undefined) return null; out.push(`grid=${n.gridColumnCount}x${n.gridRowCount}`) }
    if (n.layoutWrap === "WRAP") out.push("wrap")
    if (n.itemSpacing !== undefined || n.counterAxisSpacing !== undefined) out.push(`gap=${n.counterAxisSpacing !== undefined ? `${nn(n.itemSpacing ?? 0)},${nn(n.counterAxisSpacing)}` : nn(n.itemSpacing ?? 0)}`)
    const pt = n.paddingTop ?? 0, pr = n.paddingRight ?? 0, pb = n.paddingBottom ?? 0, pl = n.paddingLeft ?? 0
    if (pt || pr || pb || pl) out.push(`pad=${pt === pr && pr === pb && pb === pl ? nn(pt) : pt === pb && pr === pl ? `${nn(pt)},${nn(pr)}` : `${nn(pt)},${nn(pr)},${nn(pb)},${nn(pl)}`}`)
    if (n.primaryAxisAlignItems) out.push(`jc=${ALIGN_PRINT_MAIN[n.primaryAxisAlignItems]}`)
    if (n.counterAxisAlignItems) out.push(`ai=${ALIGN_PRINT_CROSS[n.counterAxisAlignItems]}`)
    if (n.layoutPositioning === "ABSOLUTE") out.push("abs")
    if (n.clipsContent === true) out.push("clip"); else if (n.clipsContent === false) out.push("noclip")
    return out
  } },
  { fields: ["fills"], tokens: (n) => {
    if (n.fills === undefined) return []
    const t = paintsText(n.fills)
    return t === null ? null : [`${n.type === "TEXT" ? "c" : "fill"}=${quoteIf(t)}`]
  } },
  { fields: ["strokes", "strokeWeight", "strokeAlign", "strokeDashes", "individualStrokeWeights"], tokens: (n) => {
    const out: string[] = []
    if (n.strokes !== undefined) {
      const t = paintsText(n.strokes)
      if (t === null) return null
      const align = n.strokeAlign ? ({ INSIDE: "in", OUTSIDE: "out", CENTER: "center" } as Record<string, string>)[n.strokeAlign] : undefined
      out.push(`stroke=${quoteIf(t + (n.strokeWeight !== undefined || align ? `/${n.strokeWeight !== undefined ? nn(n.strokeWeight) : ""}${align ? `/${align}` : ""}` : ""))}`)
    } else if (n.strokeWeight !== undefined || n.strokeAlign) return null
    if (n.strokeDashes) out.push(`dash=${numList(n.strokeDashes)}`)
    if (n.individualStrokeWeights) { const s = n.individualStrokeWeights; out.push(`sides=${numList([s.top, s.right, s.bottom, s.left])}`) }
    return out
  } },
  { fields: ["cornerRadius", "rectangleCornerRadii", "cornerSmoothing"], tokens: (n) => {
    const out: string[] = []
    if (n.rectangleCornerRadii) out.push(`r=${numList(n.rectangleCornerRadii)}`); else if (n.cornerRadius !== undefined) out.push(`r=${nn(n.cornerRadius)}`)
    if (n.cornerSmoothing !== undefined) out.push(`smooth=${nn(n.cornerSmoothing)}`)
    return out
  } },
  { fields: ["opacity", "blendMode", "rotation", "isMask", "maskType"], tokens: (n) => {
    const out: string[] = []
    if (n.opacity !== undefined) out.push(`op=${nn(n.opacity)}`)
    if (n.blendMode) { const w = Object.entries(BLEND_WORDS).find(([, v]) => v === n.blendMode)?.[0]; if (!w) return null; out.push(`blend=${w}`) }
    if (n.rotation !== undefined) out.push(`rot=${nn(n.rotation)}`)
    if (n.isMask === true) out.push(n.maskType === "ALPHA" || !n.maskType ? "mask" : `mask=${n.maskType === "VECTOR" ? "vec" : "lum"}`)
    return out
  } },
  { fields: ["effects"], tokens: (n) => {
    if (n.effects === undefined) return []
    const out: string[] = []
    for (const e of n.effects) {
      if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") {
        if (!e.offset || e.radius === undefined || !e.color) return null
        const arr = [e.offset.x, e.offset.y, e.radius]
        if (e.spread) arr.push(e.spread)
        out.push(`${e.type === "DROP_SHADOW" ? "shadow" : "ishadow"}=${numList(arr)},${e.color}`)
      } else if (e.radius !== undefined) out.push(`${e.type === "LAYER_BLUR" ? "blur" : "bblur"}=${nn(e.radius)}`)
      else return null
    }
    return out
  } },
  { fields: ["style"], tokens: (n) => {
    if (!n.style) return []
    const s = n.style
    const out: string[] = []
    const named = styleName(s)
    if (named) {
      out.push(`t=${named}`)
      if (s.letterSpacing !== undefined && s.letterSpacing !== TEXT_STYLES[named]!.letterSpacing) out.push(`ls=${nn(s.letterSpacing)}`)
    } else if (s.fontFamily !== undefined || s.fontWeight !== undefined || s.fontSize !== undefined) {
      const fam = s.fontFamily ?? ""
      let f = `${/[\s"=()/]/.test(fam) ? JSON.stringify(fam) : fam}/${s.fontWeight ?? ""}/${s.fontSize ?? ""}`
      if (s.lineHeightPx !== undefined) { if (s.lineHeightUnit !== "PIXELS") return null; f += `/${nn(s.lineHeightPx)}` }
      out.push(`font=${f}`)
    } else if (s.lineHeightPx !== undefined) out.push(`lh=${nn(s.lineHeightPx)}`)
    if (!named && s.letterSpacing !== undefined) out.push(`ls=${nn(s.letterSpacing)}`)
    if (s.textAlignHorizontal) out.push(`ta=${({ LEFT: "left", CENTER: "center", RIGHT: "right", JUSTIFIED: "just" } as Record<string, string>)[s.textAlignHorizontal]}`)
    if (s.textAlignVertical) out.push(`va=${({ TOP: "top", CENTER: "mid", BOTTOM: "bottom" } as Record<string, string>)[s.textAlignVertical]}`)
    if (s.textCase) { const w = ({ UPPER: "upper", LOWER: "lower", TITLE: "title", ORIGINAL: "none", SMALL_CAPS: "smallcaps" } as Record<string, string | undefined>)[s.textCase]; if (!w) return null; out.push(`case=${w}`) }
    if (s.textDecoration === "UNDERLINE") out.push("u"); else if (s.textDecoration === "STRIKETHROUGH") out.push("strike")
    if (s.italic) out.push("italic")
    if (s.textAutoResize) out.push(`auto=${({ WIDTH_AND_HEIGHT: "wh", HEIGHT: "h", NONE: "none", TRUNCATE: "truncate" } as Record<string, string>)[s.textAutoResize]}`)
    if (s.textTruncation === "ENDING" && s.maxLines !== undefined) out.push(`lines=${s.maxLines}`)
    return out
  } },
  { fields: ["interactions"], tokens: (n, ctx) => {
    if (!n.interactions?.length) return []
    if (n.interactions.length !== 1) return null
    const i = n.interactions[0]!
    const acts = i.actions ?? []
    if (acts.length !== 1) return null
    const a = acts[0] as Record<string, unknown>
    const out: string[] = []
    const trig = String(i.trigger?.type ?? "")
    if (a.type === "BACK") out.push("go=back")
    else if (a.type === "URL") out.push(`go=${quoteIf(`url:${String(a.url)}`)}`)
    else if (a.type === "NODE" && typeof a.destinationId === "string") {
      const ref = ctx.boardRefOf?.(a.destinationId)
      if (!ref) return null
      out.push(`go=${quoteIf(a.navigation === "OVERLAY" ? `overlay:${ref}` : ref)}`)
      const tr = a.transition as { type?: string; direction?: string; duration?: number; easing?: { type?: string } } | undefined
      if (tr) {
        const an = ANIM_PRINT.find((k) => ANIMS[k]!.type === tr.type && ANIMS[k]!.direction === tr.direction)
        if (!an) return null
        out.push(`anim=${an}`)
        if (tr.duration !== undefined) out.push(`ms=${nn(tr.duration * 1000)}`)
        if (tr.easing?.type && EASE_PRINT[tr.easing.type]) out.push(`ease=${EASE_PRINT[tr.easing.type]}`)
      }
    } else return null
    if (trig !== "ON_CLICK") { if (!TRIGGER_PRINT[trig]) return null; out.push(`on=${TRIGGER_PRINT[trig]}`) }
    return out
  } },
  { fields: ["gora"], tokens: (n) => {
    if (!n.gora) return []
    const g = n.gora
    const out: string[] = []
    if (Object.keys(g).some((k) => !["role", "bind", "go", "data", "note", "icon"].includes(k))) return null
    if (g.role !== undefined) out.push(`role=${quoteIf(g.role)}`)
    if (g.icon !== undefined) out.push(`icon=${quoteIf(g.icon)}`)
    if (g.bind !== undefined && typeof g.bind !== "string") return null // an object binding (links.ts) is kept whole in raw=
    if (g.bind !== undefined) out.push(`bind=${quoteIf(g.bind)}`)
    if (g.data !== undefined) {
      const d = g.data as Record<string, unknown>
      if (Object.keys(d).some((k) => k !== "source" && k !== "repeat")) return null
      if (typeof d.source === "string") out.push(`data=${quoteIf(d.source)}`)
      if (typeof d.repeat === "string") out.push(`repeat=${quoteIf(d.repeat)}`)
    }
    if (g.note !== undefined) out.push(`note=${quoteIf(g.note)}`)
    if (g.go !== undefined && !n.interactions?.length) out.push(`go=${quoteIf(g.go)}`)
    return out
  } },
  { fields: ["visible", "locked"], tokens: (n) => [...(n.visible === false ? ["hide"] : []), ...(n.locked === true ? ["lock"] : [])] },
  { fields: ["constraints"], tokens: (n) => {
    if (!n.constraints) return []
    const h = ({ MIN: "l", MAX: "r", CENTER: "c", STRETCH: "lr", SCALE: "scale" } as Record<string, string | undefined>)[n.constraints.horizontal]
    const v = ({ MIN: "t", MAX: "b", CENTER: "c", STRETCH: "tb", SCALE: "scale" } as Record<string, string | undefined>)[n.constraints.vertical]
    return h && v ? [`constraints=${h},${v}`] : null
  } },
  { fields: ["pointCount", "booleanOperation"], tokens: (n) => {
    const out: string[] = []
    if (n.pointCount !== undefined && !(n.type === "STAR" && n.pointCount === 5)) out.push(`pts=${n.pointCount}`)
    if (n.booleanOperation && !(n.type === "BOOLEAN_OPERATION" && n.booleanOperation === "UNION")) out.push(`bool=${({ UNION: "union", SUBTRACT: "sub", INTERSECT: "int", EXCLUDE: "xor" } as Record<string, string>)[n.booleanOperation]}`)
    return out
  } },
]

function verifyCtx(ctx: CompactCtx, node: CanvasNode): ExpandCtx {
  return { newId: () => node.id, claimId: (id) => id, boardRef: ctx.boardRef, boardRefOf: ctx.boardRefOf, comp: ctx.comp }
}

/** One node as one scene line (no indentation). */
export function compactNode(node0: CanvasNode, ctx: CompactCtx = {}, parent: SceneParent | null = null): string {
  const node = withoutKit(node0)
  const lossless = ctx.lossless !== false
  const comp = node.type === "INSTANCE" ? ctx.compPrint?.(node) ?? null : null
  const defaultName = node.type === "TEXT" ? String(node.characters ?? "").replace(/\s+/g, " ").trim().slice(0, 40) || TYPE_LABEL.TEXT! : node.type === "INSTANCE" ? (comp?.name ?? TYPE_LABEL.INSTANCE!) : TYPE_LABEL[node.type] ?? node.type
  const head: string[] = node.type === "INSTANCE" ? (comp ? ["comp", quoteIf(comp.name)] : ["inst", `comp=${quoteIf(node.componentId ?? "")}`]) : [PRINT_WORD[node.type] ?? "frame"]
  head.push(`#${node.id}`)
  const skip = new Set<number>()
  // an instance: what the component line alone already gives (its own role, its width) is not printed again
  const baseRec = comp
    ? ((expandScene([...head, ...comp.kvs.map(([k, v]) => `${k}=${quoteIf(v)}`), ...(comp.flags ?? [])].join(" "), verifyCtx(ctx, node), { parent }).nodes[0] ?? {}) as unknown as Record<string, unknown>)
    : null
  const tokensOf = (): string[] => {
    const out: string[] = []
    if (node.name !== defaultName) out.push(`n=${quoteIf(node.name)}`)
    if (node.type === "TEXT") out.push(JSON.stringify(node.characters ?? ""))
    GROUPS.forEach((g, i) => {
      if (skip.has(i)) return
      if (baseRec && g.fields.every((f) => same((node as unknown as Record<string, unknown>)[f], baseRec[f]))) return
      const t = g.tokens(node, ctx, parent)
      if (t) out.push(...t)
      else skip.add(i)
    })
    // a named style brings its own muted colour: `t=sub c=$muted` is just `t=sub`
    const ts = out.find((t) => t.startsWith("t="))
    if (ts && node.type === "TEXT") { const c = TEXT_STYLES[ts.slice(2)]?.color; const i = c ? out.indexOf(`c=${c}`) : -1; if (i >= 0) out.splice(i, 1) }
    if (comp) { for (const [k, v] of comp.kvs) out.push(`${k}=${quoteIf(v)}`); out.push(...(comp.flags ?? [])) }
    return out
  }
  const rec = node as unknown as Record<string, unknown>
  const diff = (built: CanvasNode | undefined): FieldName[] => FIELD_ORDER.filter((f) => f !== "ext" && !sameField(f, rec[f], (built as unknown as Record<string, unknown> | undefined)?.[f]))
  let tokens = tokensOf()
  let built: CanvasNode | undefined
  for (let round = 0; round <= GROUPS.length + 1; round++) {
    built = expandScene([...head, ...tokens].join(" "), verifyCtx(ctx, node), { parent }).nodes[0]
    if (built && node.type === "INSTANCE" && comp) {
      const od = !same(rec.overrides, (built as unknown as Record<string, unknown>).overrides)
      if (od) { skip.clear(); for (let i = 0; i < GROUPS.length; i++) skip.add(i); tokens = tokensOf(); built = expandScene([...head, ...tokens].join(" "), verifyCtx(ctx, node), { parent }).nodes[0]; break }
    }
    const bad = built ? new Set(diff(built)) : new Set<FieldName>(FIELD_ORDER)
    const drop = GROUPS.map((g, i) => (g.fields.some((f) => bad.has(f)) && !skip.has(i) ? i : -1)).filter((i) => i >= 0)
    if (!drop.length) break
    for (const i of drop) skip.add(i)
    tokens = tokensOf()
  }
  // what the short forms do not give back: raw (a value of `null` removes a field the expansion adds)
  const rest: Record<string, unknown> = {}
  const builtRec = (built ?? {}) as unknown as Record<string, unknown>
  for (const f of FIELD_ORDER) {
    if (f === "ext") continue
    if (!sameField(f, rec[f], builtRec[f])) rest[f] = rec[f] === undefined ? null : rec[f]
  }
  // a raw size switches the context defaults off, so the sizing modes it would have got must be said too
  if ("w" in rest && !("layoutSizingHorizontal" in rest)) rest.layoutSizingHorizontal = rec.layoutSizingHorizontal === undefined ? null : rec.layoutSizingHorizontal
  if ("h" in rest && !("layoutSizingVertical" in rest)) rest.layoutSizingVertical = rec.layoutSizingVertical === undefined ? null : rec.layoutSizingVertical
  const extra: string[] = []
  const hasExt = !!node.ext && Object.keys(node.ext).length > 0
  if (hasExt) rest.ext = node.ext
  if (Object.keys(rest).length) extra.push(lossless ? `raw=${JSON.stringify(rest)}` : `+raw(${Object.keys(rest).length})`)
  return [...head, ...tokens, ...extra].join(" ")
}

/**
 * A node a kit macro made (`gora.kit` holds its call): the call as one line when the stored subtree is still exactly what the call
 * expands to. The children the line was given (the slot of a Card, a Sheet, a Screen ...) come back as `user`, to be printed under it.
 * Anything the agent changed inside (a text edited, a node added or moved) makes it a mismatch, and the nodes print as they are.
 */
function matchKit(root: CanvasNode, byParent: Map<string, CanvasNode[]>, ctx: CompactCtx, parent: SceneParent | null): { line: string; user: CanvasNode[] } | null {
  const call = root.gora?.kit
  if (typeof call !== "string" || !ctx.comp) return null
  let counter = 0
  const ectx: ExpandCtx = { newId: (p) => `${p}~${++counter}`, claimId: (id) => id, boardRef: ctx.boardRef, boardRefOf: ctx.boardRefOf, comp: ctx.comp }
  const probe = expandScene(`${call}\n  frame #__slot 1x1\n  frame #__abs 1x1 abs 0,0`, ectx, { parent })
  if (probe.errors.length || !probe.nodes.length) return null
  const pKids = new Map<string, CanvasNode[]>()
  for (const n of probe.nodes) if (n.p !== undefined) { const l = pKids.get(n.p); if (l) l.push(n); else pKids.set(n.p, [n]) }
  const user: CanvasNode[] = []
  const sentinel = (n: CanvasNode): boolean => n.id === "__slot" || n.id === "__abs"
  // the canonical line of both, ids aside: the file drops zero paddings and defaults, an expansion has them
  const equal = (s: CanvasNode, p: CanvasNode): boolean => nodeLine({ ...s, id: "-", p: undefined } as CanvasNode) === nodeLine({ ...p, id: "-", p: undefined } as CanvasNode)
  const walk = (s: CanvasNode, p: CanvasNode, isRoot = false): boolean => {
    if (!isRoot && !equal(s, p)) return false
    const sc = byParent.get(s.id) ?? [], pc = pKids.get(p.id) ?? []
    const sent = pc.filter(sentinel).length
    const extra = sc.length - (pc.length - sent)
    if (extra < 0 || (sent === 0 && extra !== 0)) return false
    let si = 0, took = false
    for (const c of pc) {
      if (sentinel(c)) { if (!took) { user.push(...sc.slice(si, si + extra)); si += extra; took = true } continue }
      const k = sc[si++]
      if (!k || !walk(k, c)) return false
    }
    return true
  }
  if (!walk(root, probe.nodes[0]!, true)) return null
  const toks = tokenizeLine(call)
  const text = (t: Tok): string => (t.kind === "str" ? JSON.stringify(t.text) : t.kind === "kv" ? `${t.key}=${quoteIf(t.text)}` : t.text)
  // the root may carry more than the call says (a link, a bind, a move, a width set later): those fields follow the call as tokens, if they say it exactly
  let extra: string[] = []
  const probeRoot = probe.nodes[0]!
  if (!equal(withoutKit(root), withoutKit(probeRoot))) {
    const tokensOf = (n: CanvasNode): Tok[] => tokenizeLine(compactNode(n, ctx, parent)).slice(2)
    const have = new Set(tokensOf({ ...probeRoot, id: root.id }).map(text))
    extra = tokensOf(root).filter((t) => !have.has(text(t))).map(text)
    const check = expandScene([call, ...extra].join(" "), ectx, { parent })
    if (check.errors.length || !check.nodes[0] || !equal(withoutKit(root), withoutKit(check.nodes[0]))) return null
  }
  const line = ["comp", ...toks.slice(1, 2).map((t) => t.text), `#${root.id}`, ...toks.slice(2).map(text), ...extra].join(" ")
  return { line, user }
}
/** The node without the record of the call that made it (a node printed as itself no longer is that call). */
function withoutKit(n: CanvasNode): CanvasNode {
  if (n.gora?.kit === undefined) return n
  const { kit: _k, ...rest } = n.gora as Record<string, unknown>
  void _k
  const { gora: _g, ...others } = n as unknown as Record<string, unknown>
  void _g
  return (Object.keys(rest).length ? { ...others, gora: rest } : others) as unknown as CanvasNode
}

/** The props of a `set` that name keys of a kit call (`label=..`, `icon=..`, `on`) and the rest of it (`w=fill`, `fill=..`), which stays a plain patch. */
export function splitKitEdits(props: string | Array<[string, string]>, keys: readonly string[]): { edits: Array<[string, string]>; rest: string | Array<[string, string]> } {
  const toks: Tok[] = typeof props === "string" ? tokenizeLine(props) : props.map(([k, v]) => ({ kind: "kv" as const, key: k, text: v }))
  const edits: Array<[string, string]> = []
  const rest: Tok[] = []
  for (const t of toks) {
    if (t.kind === "kv" && keys.includes(t.key!.toLowerCase())) edits.push([t.key!, t.text])
    else if (t.kind === "word" && keys.includes(t.text.toLowerCase())) edits.push([t.text, "true"])
    else rest.push(t)
  }
  const text = (t: Tok): string => (t.kind === "str" ? JSON.stringify(t.text) : t.kind === "kv" ? `${t.key}=${quoteIf(t.text)}` : t.text)
  return { edits, rest: typeof props === "string" ? rest.map(text).join(" ") : rest.filter((t) => t.kind === "kv").map((t) => [t.key!, t.text] as [string, string]) }
}

/**
 * `set` on a node a kit macro made: the call with the new props, expanded again in place of the old subtree. The children the line was
 * given are kept (ids too). Null when the subtree is no longer what its call makes (edited by hand): then nothing is replaced.
 */
export function reKit(nodes: CanvasNode[], rootId: string, edits: Array<[string, string]>, ctx: ExpandCtx & CompactCtx, parent: SceneParent | null): { nodes: CanvasNode[]; removed: string[]; errors: SceneIssue[]; warnings: SceneIssue[] } | null {
  const sub = subtreeOf(nodes, rootId)
  const root = sub[0]
  const call = root?.gora?.kit
  if (!root || typeof call !== "string") return null
  const byParent = new Map<string, CanvasNode[]>()
  for (const n of sub) if (n.p !== undefined) { const l = byParent.get(n.p); if (l) l.push(n); else byParent.set(n.p, [n]) }
  const m = matchKit(root, byParent, ctx, parent)
  if (!m) return null
  const toks = tokenizeLine(call)
  for (const [k, v] of edits) {
    const kl = k.toLowerCase()
    const strAt = toks.findIndex((t, i) => i > 1 && t.kind === "str")
    if (["text", "label", "title", "_"].includes(kl) && strAt >= 0) { toks[strAt] = { kind: "str", text: v }; continue }
    for (let i = toks.length - 1; i > 1; i--) if ((toks[i]!.kind === "kv" && toks[i]!.key!.toLowerCase() === kl) || (toks[i]!.kind === "word" && toks[i]!.text.toLowerCase() === kl)) toks.splice(i, 1)
    if (["text", "label", "title", "_"].includes(kl)) toks.splice(2, 0, { kind: "str", text: v })
    else toks.push({ kind: "kv", key: k, text: v })
  }
  const line = ["comp", toks[1]!.text, `#${rootId}`, ...toks.slice(2).map((t) => (t.kind === "str" ? JSON.stringify(t.text) : t.kind === "kv" ? `${t.key}=${quoteIf(t.text)}` : t.text))].join(" ")
  const kids = m.user.map((k) => compactTree(subtreeOf(nodes, k.id), ctx, k.id).split("\n").map((l) => `  ${l}`).join("\n"))
  const oldIds = new Set(sub.map((n) => n.id))
  const ectx: ExpandCtx = { ...ctx, claimId: (id) => (oldIds.has(id) ? id : ctx.claimId(id)) }
  const res = expandScene([line, ...kids].join("\n"), ectx, { parentId: root.p ?? null, parent })
  if (res.errors.length) return { nodes: [], removed: [], errors: res.errors, warnings: res.warnings }
  const first = nodes.findIndex((n) => n.id === rootId)
  const rest = nodes.filter((n) => !oldIds.has(n.id))
  const before = nodes.slice(0, first).filter((n) => !oldIds.has(n.id)).length
  return { nodes: [...rest.slice(0, before), ...res.nodes, ...rest.slice(before)], removed: [...oldIds].filter((id) => !res.nodes.some((n) => n.id === id)), errors: [], warnings: res.warnings }
}

/** A whole subtree (nodes in z-order, parent before children) as a scene text. `rootId` starts at that node (default: the first). */
export function compactTree(nodes: CanvasNode[], ctx: CompactCtx = {}, rootId?: string): string {
  const byParent = new Map<string, CanvasNode[]>()
  const byId = new Map<string, CanvasNode>()
  for (const n of nodes) byId.set(n.id, n)
  for (const n of nodes) if (n.p !== undefined && byId.has(n.p)) { const l = byParent.get(n.p); if (l) l.push(n); else byParent.set(n.p, [n]) }
  const root = rootId ? byId.get(rootId) : nodes[0]
  if (!root) return ""
  const lines: string[] = []
  const walk = (n: CanvasNode, depth: number, parent: SceneParent | null): void => {
    const kit = n.gora?.kit !== undefined ? matchKit(n, byParent, ctx, parent) : null
    if (kit) {
      lines.push("  ".repeat(depth) + kit.line)
      const pinfo = parentOf(n)
      for (const k of kit.user) walk(k, depth + 1, pinfo)
      return
    }
    lines.push("  ".repeat(depth) + compactNode(n, ctx, parent))
    if (n.type === "INSTANCE") return
    const pinfo = parentOf(n)
    for (const k of byParent.get(n.id) ?? []) walk(k, depth + 1, pinfo)
  }
  walk(root, 0, root.p !== undefined && byId.has(root.p) ? parentOf(byId.get(root.p)!) : null)
  return lines.join("\n")
}

/** The root and everything under it, in z-order. */
export function subtreeOf(nodes: CanvasNode[], rootId: string): CanvasNode[] {
  const kids = new Map<string, CanvasNode[]>()
  for (const n of nodes) if (n.p !== undefined) { const l = kids.get(n.p); if (l) l.push(n); else kids.set(n.p, [n]) }
  const root = nodes.find((n) => n.id === rootId)
  if (!root) return []
  const out: CanvasNode[] = []
  const walk = (n: CanvasNode): void => { out.push(n); for (const k of kids.get(n.id) ?? []) walk(k) }
  walk(root)
  return out
}

// ---------------------------------------------------------------------------------------------------------------------------------
// patches: the same keys applied to a node that exists (the `set` action)
// ---------------------------------------------------------------------------------------------------------------------------------
export interface PatchResult { patch: Record<string, unknown>; name?: string; errors: string[]; warnings: SceneIssue[] }

/**
 * `key=value ...` (the scene's keys, a size `120x40`, a position `10,20`, flags, a quoted string = the text) as the fields to set on
 * `current`. A value of `undefined` removes the field. No context defaults are added: only what was said changes. `style`, `gora` are merged
 * into the node's own, a numeric width on a node that filled or hugged makes it fixed again.
 */
export function expandPatch(current: CanvasNode, input: string | Array<[string, string]>, ctx: ExpandCtx, parent: SceneParent | null): PatchResult {
  const errors: string[] = []
  const warnings: SceneIssue[] = []
  const draft: Draft = {}
  const loc: Local = { explicitW: false, explicitH: false, ...(ctx.scales ? { scales: ctx.scales } : {}), warn: (message, hint) => { warnings.push({ line: 1, message, ...(hint ? { hint } : {}) }) } }
  const toks: Tok[] = typeof input === "string" ? tokenizeLine(input) : input.map(([k, v]) => ({ kind: "kv" as const, key: k, text: v }))
  let name: string | undefined
  let chars: string | undefined
  for (const t of toks) {
    if (t.kind === "str") { if (current.type === "TEXT") chars = t.text; else name = t.text; continue }
    if (t.kind === "word") {
      const w = t.text.toLowerCase()
      const sz = /^(-?\d*\.?\d+)(?:px)?[x×](-?\d*\.?\d+)(?:px)?$/.exec(t.text)
      const ps = /^(-?\d*\.?\d+),(-?\d*\.?\d+)$/.exec(t.text)
      if (sz) { draft.w = Number(sz[1]); draft.h = Number(sz[2]); continue }
      if (ps) { draft.x = Number(ps[1]); draft.y = Number(ps[2]); continue }
      if (w === "row") draft.layoutMode = "HORIZONTAL"
      else if (w === "col" || w === "column" || w === "stack") draft.layoutMode = "VERTICAL"
      else if (w === "wrap") draft.layoutWrap = "WRAP"
      else if (w === "abs") draft.layoutPositioning = "ABSOLUTE"
      else if (w === "clip") draft.clipsContent = true
      else if (w === "noclip") draft.clipsContent = false
      else if (w === "hide") draft.visible = false
      else if (w === "show") draft.visible = true
      else if (w === "lock") draft.locked = true
      else if (w === "unlock") draft.locked = false
      else if (w === "mask") { draft.isMask = true; draft.maskType = "ALPHA" }
      else if (w === "u" || w === "underline") setStyle(draft, "textDecoration", "UNDERLINE")
      else if (w === "strike") setStyle(draft, "textDecoration", "STRIKETHROUGH")
      else if (w === "italic" || w === "i") setStyle(draft, "italic", true)
      else if (w === "grow") { if (parent?.layout === "VERTICAL") draft.layoutSizingVertical = "FILL"; else draft.layoutSizingHorizontal = "FILL" }
      else errors.push(`${t.text}: not a key=value pair`)
      continue
    }
    const k = t.key!.toLowerCase()
    try {
      if (k === "n" || k === "name") name = t.text
      else if (k === "t" && current.type === "TEXT" && TEXT_STYLES[t.text.trim().toLowerCase()]) applyKey(draft, "ts", t.text, current.type, loc)
      else if (k === "t" || k === "text" || k === "characters") chars = t.text
      else applyKey(draft, t.key!, t.text, current.type, loc)
    } catch (e) { if (e instanceof Bad) errors.push(`${t.key}=${t.text}: ${e.message}${e.hint ? ` (${e.hint})` : ""}`); else throw e }
  }
  goActions(loc, ctx, draft)
  if ((draft.x !== undefined || draft.y !== undefined) && parent?.layout && current.layoutPositioning !== "ABSOLUTE" && draft.layoutPositioning === undefined) {
    draft.layoutPositioning = "ABSOLUTE"
    warnings.push({ line: 1, message: "x,y inside an auto-layout parent: the node is now absolute (abs)", hint: "set abs yourself to say it on purpose" })
  }
  const patch: Record<string, unknown> = {}
  const cur = current as unknown as Record<string, unknown>
  for (const [k, v] of Object.entries(draft)) {
    if (k === "style") patch.style = { ...(current.style ?? {}), ...(v as object) }
    else if (k === "gora") {
      const g = { ...(current.gora ?? {}), ...(v as Record<string, unknown>) } as Record<string, unknown>
      const dv = (v as Record<string, unknown>).data as Record<string, unknown> | undefined
      if (dv) g.data = { ...((current.gora?.data as object) ?? {}), ...dv }
      patch.gora = g
    } else patch[k] = v
  }
  if (chars !== undefined) { patch.characters = chars; patch.characterStyleOverrides = []; patch.styleOverrideTable = {} }
  if (draft.w !== undefined && draft.layoutSizingHorizontal === undefined && (cur.layoutSizingHorizontal === "FILL" || cur.layoutSizingHorizontal === "HUG")) patch.layoutSizingHorizontal = undefined
  if (draft.h !== undefined && draft.layoutSizingVertical === undefined && (cur.layoutSizingVertical === "FILL" || cur.layoutSizingVertical === "HUG")) patch.layoutSizingVertical = undefined
  if (current.type === "TEXT") {
    const st = (patch.style ?? current.style ?? {}) as Record<string, unknown>
    if (draft.w !== undefined && st.textAutoResize === "WIDTH_AND_HEIGHT" && !(draft.style as Record<string, unknown> | undefined)?.textAutoResize) patch.style = { ...st, textAutoResize: draft.h !== undefined ? "NONE" : "HEIGHT" }
    if (draft.layoutSizingHorizontal === "FILL" && st.textAutoResize === "WIDTH_AND_HEIGHT" && !(draft.style as Record<string, unknown> | undefined)?.textAutoResize) patch.style = { ...st, textAutoResize: "HEIGHT" }
  }
  return { patch, ...(name !== undefined ? { name } : {}), errors, warnings }
}
