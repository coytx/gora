/**
 * `renderBoard`: the ONE drawing of a board. A pure function: board (and the document it lives in, for components, variables and
 * media) in, a plain node tree (`RNode`) out, in three steps: resolve (instances become their component's tree with the overrides
 * applied; variables are looked up per theme), plan (the CSS of every node: auto-layout as flexbox/grid, constraints, paints, strokes,
 * effects, text runs) and paint (the tree itself). The editor turns the tree into React and the server turns it into HTML for headless
 * Chromium, so the owner and the PNG see the same boxes. The browser lays the boxes out, which is why they are the same on both sides.
 *
 * Exact: boxes of nested auto-layout (direction, wrap, gap, padding, alignment, hug/fill/fixed), absolute children with constraints,
 * solid and linear gradients, per-corner radii, strokes (inside/centre/outside), shadows, layer blur, opacity, rotation, clip, masks by
 * shape, text runs. Approximate: radial gradients that are rotated, angular and diamond gradients, blend modes (CSS counterparts),
 * strokes that are dashed or gradient (an overlay), corner smoothing, fonts that are not embedded (Geist stands in, boxes kept).
 */
import { CANVAS_ICONS } from "./canvas-icons"
import { FIELD_ORDER, FIELD_SCHEMAS, type Board, type CanvasDocument, type CanvasNode, type Effect, type FieldName, type Paint, type TypeStyle } from "./model"
import { arcPath, gradientCss, isSkewedLinear, num, polygonPath, px, safePath, solidCss, svgFill, translatePath, type SvgDef } from "./render-svg"
import { BRAND_COLLECTION_ID } from "./brand-bridge"
import type { CanvasTheme } from "./tokens"
import { invLin, isIdentity, linOf } from "./transform"
import { colorResolver, cssColor, type ColorResolver } from "./variables"

export type RTag = "div" | "span" | "img" | "svg" | "g" | "path" | "defs" | "linearGradient" | "radialGradient" | "stop"
export interface RNode {
  tag: RTag
  attrs?: Record<string, string>
  /** CSS declarations, kebab-case keys, string values. */
  style?: Record<string, string>
  children?: Array<RNode | string>
  /** Trusted inner markup of a Gora icon (from canvas-icons.ts only). */
  html?: string
}

export interface RenderOptions {
  theme?: CanvasTheme
  /** The document the board is in: components of other boards, variables. Without it only the board itself is known. */
  doc?: Pick<CanvasDocument, "boards" | "variables">
  /** The image address a `media/...` ref stands for (a data: URL); null when it cannot be had: a quiet placeholder is drawn. */
  media?: (src: string) => string | null | undefined
  /** Families whose @font-face the page carries (Google Fonts downloaded into the project): drawn in themselves, PT Sans behind them. */
  fonts?: readonly string[]
}

/**
 * The one font stack of boards: Geist (the font of the desktop Gora, 400-700, Latin and Cyrillic) with PT Sans behind it for the glyphs Geist
 * lacks (the ruble, arrows). Both are embedded in the server page and in the editor, so both measure the same. A board that names PT Sans
 * (older boards) or any family that is not embedded is drawn in this stack.
 */
export const CANVAS_FONT = "'Geist', 'PT Sans'"

/** Deeper nesting than this is not drawn (a hostile or broken file must not overflow the stack of the editor or the server). */
export const MAX_DEPTH = 200

// ---- library: every node of the document by id ----
interface Library { byId: Map<string, CanvasNode>; kids: Map<string, CanvasNode[]> }
const libs = new WeakMap<object, Library>()
function libraryOf(boards: Board[]): Library {
  const byId = new Map<string, CanvasNode>()
  const kids = new Map<string, CanvasNode[]>()
  for (const b of boards) for (const n of b.nodes) if (!byId.has(n.id)) byId.set(n.id, n)
  for (const b of boards) for (const n of b.nodes) {
    if (n.p === undefined || !byId.has(n.p)) continue
    const l = kids.get(n.p)
    if (l) l.push(n)
    else kids.set(n.p, [n])
  }
  return { byId, kids }
}

// ---- resolve: instances ----
interface RT { n: CanvasNode; kids: RT[] }
interface State { top: string; ov: Record<string, Record<string, unknown>>; prefix: string; depth: number; chain: string[] }
const NOT_INHERITED = new Set<string>(["x", "y", "interactions", "gora", "ext", "componentId", "overrides", "componentProperties", "variantProperties"])

function applyOverride(n: CanvasNode, ov: Record<string, unknown>): CanvasNode {
  const out = { ...n } as Record<string, unknown>
  for (const [k, v] of Object.entries(ov)) {
    if (!Object.hasOwn(FIELD_SCHEMAS, k) || k === "ext" || k === "gora") continue
    const r = (FIELD_SCHEMAS[k as FieldName] as { safeParse: (x: unknown) => { success: boolean; data?: unknown } }).safeParse(v)
    if (r.success) out[k] = r.data
  }
  return out as unknown as CanvasNode
}

function resolve(n0: CanvasNode, lib: Library, st: State | null, level = 0): RT {
  let n = n0
  let key = ""
  if (st) {
    key = st.prefix ? `${st.prefix};${n0.id}` : n0.id
    n = { ...n0, id: `I${st.top};${key}` }
    const ov = st.ov[key]
    if (ov) n = applyOverride(n, ov)
  }
  const depth = st?.depth ?? 0
  if (n.type === "INSTANCE" && n.componentId && depth < 10 && level < MAX_DEPTH) {
    const comp = lib.byId.get(n.componentId)
    if (comp && !(st?.chain ?? []).includes(comp.id) && comp.id !== n.id) {
      const top = st ? st.top : n.id
      const ov: Record<string, Record<string, unknown>> = st ? { ...st.ov } : {}
      for (const [k, v] of Object.entries(n.overrides ?? {})) {
        const full = st ? `${key};${k}` : k
        ov[full] = { ...v, ...(ov[full] ?? {}) }
      }
      // the effective root: the component's fields under the instance's own
      const eff = { ...n } as Record<string, unknown>
      for (const f of FIELD_ORDER) {
        if (NOT_INHERITED.has(f)) continue
        const cv = (comp as unknown as Record<string, unknown>)[f]
        if (eff[f] === undefined && cv !== undefined) eff[f] = cv
      }
      const childState: State = { top, ov, prefix: st ? key : "", depth: depth + 1, chain: [...(st?.chain ?? []), comp.id] }
      return { n: eff as unknown as CanvasNode, kids: (lib.kids.get(comp.id) ?? []).map((c) => resolve(c, lib, childState, level + 1)) }
    }
  }
  if (level >= MAX_DEPTH) return { n, kids: [] }
  const kids = (lib.kids.get(n0.id) ?? []).map((c) => resolve(c, lib, st ? { ...st } : null, level + 1))
  return { n, kids }
}

// ---- plan helpers ----
interface Env { theme: CanvasTheme; colors: ColorResolver; media?: RenderOptions["media"] }
interface Parent { n: CanvasNode; dir: "row" | "column" | "grid" | null; w: number; h: number }
const visiblePaints = (ps: Paint[] | undefined): Paint[] => (ps ?? []).filter((p) => p.visible !== false)
const BLEND: Record<string, string> = { DARKEN: "darken", MULTIPLY: "multiply", LINEAR_BURN: "color-burn", COLOR_BURN: "color-burn", LIGHTEN: "lighten", SCREEN: "screen", LINEAR_DODGE: "plus-lighter", COLOR_DODGE: "color-dodge", OVERLAY: "overlay", SOFT_LIGHT: "soft-light", HARD_LIGHT: "hard-light", DIFFERENCE: "difference", EXCLUSION: "exclusion", HUE: "hue", SATURATION: "saturation", COLOR: "color", LUMINOSITY: "luminosity" }

const isAuto = (n: CanvasNode): boolean => n.layoutMode === "HORIZONTAL" || n.layoutMode === "VERTICAL" || n.layoutMode === "GRID"
const dirOf = (n: CanvasNode): Parent["dir"] => (n.layoutMode === "HORIZONTAL" ? "row" : n.layoutMode === "VERTICAL" ? "column" : n.layoutMode === "GRID" ? "grid" : null)

type Sizing = "FIXED" | "HUG" | "FILL"
/** True when the text is set in a font that is embedded (PT Sans, or no family at all): only then is its height trusted to follow the glyphs. */
let loadedFonts: ReadonlySet<string> = new Set()
const fontEmbedded = (n: CanvasNode): boolean => { const f = n.style?.fontFamily; return !f || f === "PT Sans" || f === "Geist" || loadedFonts.has(f) }
/** Runs a drawing step with the page's downloaded families known (synchronous, so the module state cannot leak between boards). */
function withFonts<T>(options: RenderOptions, fn: () => T): T {
  const prev = loadedFonts, prevBrand = brandFonts
  loadedFonts = options.fonts && options.fonts.length ? new Set(options.fonts) : new Set()
  brandFonts = brandFontsOf(options.doc?.variables, loadedFonts)
  try { return fn() } finally { loadedFonts = prev; brandFonts = prevBrand }
}
/**
 * `Geist` is the font of a text nobody chose a font for (the size words, the kit). In a project with a brand it stands for the brand's own
 * fonts, as soon as the page carries them: the display face from DISPLAY_FROM px up, the text face below.
 */
interface BrandFonts { display?: string; body?: string }
let brandFonts: BrandFonts = {}
export const DISPLAY_FROM = 24
function brandFontsOf(vars: CanvasDocument["variables"] | undefined, loaded: ReadonlySet<string>): BrandFonts {
  const brand = vars?.collections.find((c) => c.id === BRAND_COLLECTION_ID)
  if (!brand || !loaded.size) return {}
  const get = (role: string): string | undefined => { const v = brand.variables.find((x) => x.name === `font.${role}`)?.values[brand.defaultModeId]; return typeof v === "string" && loaded.has(v) ? v : undefined }
  const body = get("body")
  return { display: get("display") ?? body, body }
}
/** The sizing of a node on an axis: the explicit `layoutSizing*`, else what the older fields (`layoutGrow`, `layoutAlign`, the frame's AUTO modes) say. */
function sizingOf(n: CanvasNode, axis: "h" | "v", parent: Parent | null): Sizing {
  const flowChild = !!parent && parent.dir !== null && n.layoutPositioning !== "ABSOLUTE"
  if (n.type === "TEXT") {
    const ar = n.style?.textAutoResize
    if (axis === "v" && (ar === "HEIGHT" || ar === "WIDTH_AND_HEIGHT")) return fontEmbedded(n) || !(n.h && n.h > 0) ? "HUG" : "FIXED"
    // a text that hugs its content inside auto-layout is as wide as its glyphs are (in the embedded font); elsewhere the written width is kept
    if (axis === "h" && flowChild && (ar === "WIDTH_AND_HEIGHT" || n.layoutSizingHorizontal === "HUG")) return "HUG"
  }
  const explicit = axis === "h" ? n.layoutSizingHorizontal : n.layoutSizingVertical
  if (explicit) return n.type === "TEXT" && axis === "h" && explicit === "HUG" ? "FIXED" : explicit
  const flow = parent && parent.dir !== null && n.layoutPositioning !== "ABSOLUTE"
  if (flow) {
    const primaryH = parent!.dir === "row"
    const isPrimary = (axis === "h") === primaryH
    if (isPrimary && n.layoutGrow === 1) return "FILL"
    if (!isPrimary && n.layoutAlign === "STRETCH") return "FILL"
  }
  if (isAuto(n) && n.type !== "TEXT") {
    const d = dirOf(n)
    const horizontalPrimary = d === "row"
    const mode = (axis === "h") === horizontalPrimary ? n.primaryAxisSizingMode : n.counterAxisSizingMode
    if (d !== "grid" && mode === "AUTO") return "HUG"
  }
  return "FIXED"
}

function radiiOf(n: CanvasNode): [number, number, number, number] | null {
  if (n.type === "ELLIPSE") return null
  const r = n.rectangleCornerRadii
  if (r && r.length === 4) return [r[0]!, r[1]!, r[2]!, r[3]!]
  const c = n.cornerRadius ?? 0
  return c > 0 ? [c, c, c, c] : null
}
const radiusCss = (r: [number, number, number, number] | null, grow = 0): string => (r ? r.map((v) => px(v > 0 ? v + grow : 0)).join(" ") : "0")

function constraintStyle(n: CanvasNode, pw: number, ph: number, s: Record<string, string>, hs: Sizing, vs: Sizing): void {
  const x = n.x ?? 0, y = n.y ?? 0, w = n.w ?? 0, h = n.h ?? 0
  const ch = n.constraints?.horizontal ?? "MIN", cv = n.constraints?.vertical ?? "MIN"
  const axis = (c: string, pos: number, size: number, parent: number, lo: "left" | "top", hi: "right" | "bottom", dim: "width" | "height", sz: Sizing) => {
    const hug = sz === "HUG"
    const setSize = () => { s[dim] = hug ? "max-content" : px(size) }
    if (c === "MAX" || c === "RIGHT" || c === "BOTTOM") { s[hi] = px(parent - pos - size); setSize() }
    else if (c === "CENTER") { s[lo] = `calc(50% + ${px(pos - parent / 2)})`; setSize() }
    else if ((c === "STRETCH" || c === "LEFT_RIGHT" || c === "TOP_BOTTOM") && !hug) { s[lo] = px(pos); s[hi] = px(parent - pos - size) }
    else if (c === "SCALE" && parent > 0) { s[lo] = `${num((pos / parent) * 100)}%`; s[dim] = hug ? "max-content" : `${num((size / parent) * 100)}%` }
    else { s[lo] = px(pos); setSize() }
  }
  axis(ch, x, w, pw, "left", "right", "width", hs)
  axis(cv, y, h, ph, "top", "bottom", "height", vs)
  if (vs === "HUG") s.height = "auto"
}

const FLEX_ALIGN: Record<string, string> = { MIN: "flex-start", CENTER: "center", MAX: "flex-end", SPACE_BETWEEN: "space-between", BASELINE: "baseline" }

function layoutStyle(n: CanvasNode, parent: Parent | null, s: Record<string, string>, isRoot: boolean): void {
  const flow = parent !== null && parent.dir !== null && n.layoutPositioning !== "ABSOLUTE"
  const hs = sizingOf(n, "h", parent), vs = sizingOf(n, "v", parent)
  const w = n.w ?? 0, h = n.h ?? 0
  s["box-sizing"] = "border-box"
  if (isRoot) {
    s.position = "relative"
    s.width = hs === "HUG" ? "max-content" : px(w)
    if (vs !== "HUG") s.height = px(h)
  } else if (flow) {
    s.position = "relative"
    const row = parent!.dir === "row", grid = parent!.dir === "grid"
    const set = (axis: "h" | "v", sz: Sizing) => {
      const dim = axis === "h" ? "width" : "height"
      const primary = !grid && (axis === "h") === row
      if (grid) {
        if (sz === "FILL") (axis === "h" ? s["justify-self"] = "stretch" : s["align-self"] = "stretch")
        else if (sz === "HUG") s[dim] = axis === "h" ? "fit-content" : "auto"
        else s[dim] = px(axis === "h" ? w : h)
        return
      }
      if (sz === "FILL") {
        if (primary) { s.flex = parent!.n.layoutWrap === "WRAP" ? `1 1 ${px(axis === "h" ? w : h)}` : "1 1 0px"; s[axis === "h" ? "min-width" : "min-height"] = "0" }
        else { s["align-self"] = "stretch"; if (!(n.layoutAlign === "STRETCH" || n.layoutSizingHorizontal || n.layoutSizingVertical)) s[dim] = px(axis === "h" ? w : h) }
      } else if (sz === "HUG") {
        s[dim] = axis === "h" ? "fit-content" : "auto"
        if (primary) s.flex = "0 0 auto"
      } else {
        s[dim] = px(axis === "h" ? w : h)
        if (primary) s.flex = "0 0 auto"
      }
    }
    set("h", hs)
    set("v", vs)
    if (!grid && n.layoutAlign && n.layoutAlign !== "INHERIT" && n.layoutAlign !== "STRETCH" && !s["align-self"]) s["align-self"] = FLEX_ALIGN[n.layoutAlign] ?? "auto"
    if (grid) {
      if (n.gridChildHorizontalAlign && n.gridChildHorizontalAlign !== "AUTO" && !s["justify-self"]) s["justify-self"] = FLEX_ALIGN[n.gridChildHorizontalAlign]!
      if (n.gridChildVerticalAlign && n.gridChildVerticalAlign !== "AUTO" && !s["align-self"]) s["align-self"] = FLEX_ALIGN[n.gridChildVerticalAlign]!
      const col = (n.gridColumnAnchorIndex ?? 0) + 1, row2 = (n.gridRowAnchorIndex ?? 0) + 1
      s["grid-column"] = `${col} / span ${Math.max(1, n.gridColumnSpan ?? 1)}`
      s["grid-row"] = `${row2} / span ${Math.max(1, n.gridRowSpan ?? 1)}`
    }
  } else {
    s.position = "absolute"
    if (parent) constraintStyle(n, parent.w, parent.h, s, hs, vs)
    else { s.left = px(n.x ?? 0); s.top = px(n.y ?? 0); s.width = px(w); s.height = px(h) }
  }
  if (n.minWidth !== undefined) s["min-width"] = px(n.minWidth)
  if (n.maxWidth !== undefined) s["max-width"] = px(n.maxWidth)
  if (n.minHeight !== undefined) s["min-height"] = px(n.minHeight)
  if (n.maxHeight !== undefined) s["max-height"] = px(n.maxHeight)
  // the node as a container
  const d = dirOf(n)
  // a text is not a container, but its padding is drawn (it used to be accepted and dropped: the text sat on the edge)
  if (n.type === "TEXT" && (n.paddingTop || n.paddingRight || n.paddingBottom || n.paddingLeft)) {
    s.padding = `${px(n.paddingTop ?? 0)} ${px(n.paddingRight ?? 0)} ${px(n.paddingBottom ?? 0)} ${px(n.paddingLeft ?? 0)}`
  }
  if (d && n.type !== "TEXT") {
    s.padding = `${px(n.paddingTop ?? 0)} ${px(n.paddingRight ?? 0)} ${px(n.paddingBottom ?? 0)} ${px(n.paddingLeft ?? 0)}`
    if (d === "grid") {
      s.display = "grid"
      const cols = Math.max(1, n.gridColumnCount ?? 1), rows = Math.max(1, n.gridRowCount ?? 1)
      const track = (spec: string | undefined, count: number, auto: string) => (spec && /^[0-9a-z.%\s()-]{1,120}$/i.test(spec) ? spec : `repeat(${count},${auto})`)
      s["grid-template-columns"] = track(n.gridColumnsSizing, cols, "minmax(0,1fr)")
      s["grid-template-rows"] = track(n.gridRowsSizing, rows, "auto")
      s.gap = `${px(n.gridRowGap ?? 0)} ${px(n.gridColumnGap ?? 0)}`
    } else {
      s.display = "flex"
      s["flex-direction"] = d
      if (n.layoutWrap === "WRAP") s["flex-wrap"] = "wrap"
      const between = n.primaryAxisAlignItems === "SPACE_BETWEEN"
      s["justify-content"] = FLEX_ALIGN[n.primaryAxisAlignItems ?? "MIN"] ?? "flex-start"
      s["align-items"] = FLEX_ALIGN[n.counterAxisAlignItems ?? "MIN"] ?? "flex-start"
      if (n.layoutWrap === "WRAP") s["align-content"] = n.counterAxisAlignContent === "SPACE_BETWEEN" ? "space-between" : "flex-start"
      // without wrap Figma ignores the spacing when items are spread; with wrap it stays the minimum gap
      const primary = between && n.layoutWrap !== "WRAP" ? 0 : n.itemSpacing ?? 0
      const counter = n.counterAxisSpacing ?? 0
      s.gap = d === "row" ? `${px(counter)} ${px(primary)}` : `${px(primary)} ${px(counter)}`
    }
  }
  if (n.clipsContent) s.overflow = "hidden"
  const rot = n.rotation ?? 0
  if (rot || n.flip) { s.transform = `${rot ? `rotate(${num(-rot)}deg)` : ""}${n.flip ? ` ${n.flip === "X" ? "scaleX(-1)" : "scaleY(-1)"}` : ""}`.trim(); s["transform-origin"] = "0 0" }
}

// ---- paints ----
function backgroundOf(paints: Paint[], w: number, h: number, env: Env): string | null {
  // CSS lists the top layer first; Figma lists the bottom paint first
  const layers: string[] = []
  for (const p of [...paints].reverse()) {
    const g = p.type === "SOLID" ? (() => { const c = solidCss(p, env.colors.hex); return c ? `linear-gradient(${c},${c})` : null })() : gradientCss(p, w, h, env.colors.hex)
    if (g) layers.push(g)
  }
  return layers.length ? layers.join(",") : null
}

function imageLayer(p: Paint, env: Env): RNode {
  const src = p.imageRef && p.imageRef.startsWith("media/") ? env.media?.(p.imageRef) : null
  const style: Record<string, string> = { position: "absolute", inset: "0", "border-radius": "inherit", "pointer-events": "none" }
  if (p.opacity !== undefined && p.opacity !== 1) style.opacity = String(p.opacity)
  if (!src) {
    style.background = "repeating-linear-gradient(135deg,#e5e7eb 0 8px,#f3f4f6 8px 16px)"
    return { tag: "div", attrs: { "data-fill": "image-placeholder" }, style }
  }
  style["background-image"] = `url("${src}")`
  style["background-repeat"] = "no-repeat"
  style["background-position"] = "center"
  const mode = p.scaleMode ?? "FILL"
  style["background-size"] = mode === "FILL" ? "cover" : mode === "FIT" ? "contain" : mode === "STRETCH" ? "100% 100%" : "auto"
  if (mode === "TILE") style["background-repeat"] = "repeat"
  return { tag: "div", attrs: { "data-fill": "image" }, style }
}

/** A linear gradient whose isolines are not perpendicular to its axis (a stretched, rotated one): CSS cannot say it, an SVG gradient transform can. */
function skewedGradientLayer(p: Paint, w: number, h: number, env: Env): RNode | null {
  const defs: SvgDef[] = []
  const f = svgFill(p, "g", w, h, env.colors.hex, defs)
  if (f === "none") return null
  const defNodes: RNode[] = defs.map((d) => ({ tag: d.tag, attrs: d.attrs, children: d.stops.map((st) => ({ tag: "stop" as const, attrs: { offset: st.offset, "stop-color": st.color } })) }))
  const bw = num(Math.max(w, 1)), bh = num(Math.max(h, 1))
  const svg: RNode = { tag: "svg", attrs: { xmlns: "http://www.w3.org/2000/svg", viewBox: `0 0 ${bw} ${bh}`, width: bw, height: bh }, children: [{ tag: "defs", children: defNodes }, { tag: "path", attrs: { d: `M0 0H${bw}V${bh}H0Z`, fill: f } }] }
  return { tag: "div", attrs: { "data-fill": "gradient-skewed" }, style: { position: "absolute", inset: "0", "border-radius": "inherit", "pointer-events": "none", "background-image": `url("${svgDataUrl(svg)}")`, "background-size": "100% 100%", "background-repeat": "no-repeat" } }
}

interface Stroke { overlay: RNode | null; shadows: string[] }
/**
 * The stroke of a box. A plain uniform one on a box without content is a `box-shadow` (exact, cheap). Figma paints a frame's stroke
 * ABOVE its children, and a shadow is painted below them: so a box with content gets an overlay for the part of the stroke inside it
 * (the part outside the box is a shadow either way: nothing of the content reaches there). Dashed, gradient and per-side strokes are
 * always an overlay whose edges sit where each side's weight puts them (inside, centred on the edge, outside).
 */
function strokeOf(n: CanvasNode, env: Env, w: number, h: number, hasContent: boolean): Stroke {
  const paints = visiblePaints(n.strokes)
  const weight = n.strokeWeight ?? (paints.length ? 1 : 0)
  const ind = n.individualStrokeWeights
  if (!paints.length || (weight <= 0 && !ind)) return { overlay: null, shadows: [] }
  const align = n.strokeAlign ?? "INSIDE"
  const simple = !ind && !(n.strokeDashes && n.strokeDashes.length) && paints.every((p) => p.type === "SOLID")
  const radii = radiiOf(n)
  const overlayStyle = (t: number, r: number, b: number, l: number, k: number, grow: number): Record<string, string> => ({
    position: "absolute", inset: `${px(-t * k)} ${px(-r * k)} ${px(-b * k)} ${px(-l * k)}`, "box-sizing": "border-box", "pointer-events": "none",
    "border-radius": n.type === "ELLIPSE" ? "50%" : radiusCss(radii, grow), "border-style": n.strokeDashes && n.strokeDashes.length ? "dashed" : "solid", "border-width": `${px(t)} ${px(r)} ${px(b)} ${px(l)}`,
  })
  if (simple) {
    const shadows: string[] = []
    const cols = [...paints].reverse().map((p) => solidCss(p, env.colors.hex)).filter((c): c is string => !!c)
    if (!hasContent) {
      for (const c of cols) {
        if (align === "INSIDE") shadows.push(`inset 0 0 0 ${px(weight)} ${c}`)
        else if (align === "OUTSIDE") shadows.push(`0 0 0 ${px(weight)} ${c}`)
        else shadows.push(`0 0 0 ${px(weight / 2)} ${c}`, `inset 0 0 0 ${px(weight / 2)} ${c}`)
      }
      return { overlay: null, shadows }
    }
    // content above: the outer part stays a shadow, the inner part is drawn over the children
    const top = paints.at(-1)!, c = solidCss(top, env.colors.hex)
    if (!c) return { overlay: null, shadows }
    const inner = align === "INSIDE" ? weight : align === "CENTER" ? weight / 2 : 0
    if (align === "OUTSIDE") for (const col of cols) shadows.push(`0 0 0 ${px(weight)} ${col}`)
    else if (align === "CENTER") for (const col of cols) shadows.push(`0 0 0 ${px(weight / 2)} ${col}`)
    if (inner <= 0) return { overlay: null, shadows }
    const style = overlayStyle(inner, inner, inner, inner, 0, 0)
    style["border-color"] = c
    return { overlay: { tag: "div", attrs: { "data-stroke": "overlay" }, style }, shadows }
  }
  const t = ind?.top ?? weight, r = ind?.right ?? weight, b = ind?.bottom ?? weight, l = ind?.left ?? weight
  const k = align === "INSIDE" ? 0 : align === "CENTER" ? 0.5 : 1
  const style = overlayStyle(t, r, b, l, k, k * Math.max(t, r, b, l))
  const top = paints.at(-1)!
  const grad = top.type === "SOLID" ? null : gradientCss(top, w + (l + r) * k, h + (t + b) * k, env.colors.hex)
  if (grad) {
    style["border-color"] = "transparent"
    style.background = `${grad} border-box`
    style["-webkit-mask"] = "linear-gradient(#000 0 0) padding-box, linear-gradient(#000 0 0)"
    style["-webkit-mask-composite"] = "xor"
    style["mask-composite"] = "exclude"
  } else style["border-color"] = solidCss(top, env.colors.hex) ?? "transparent"
  return { overlay: { tag: "div", attrs: { "data-stroke": "overlay" }, style }, shadows: [] }
}

function effectsOf(n: CanvasNode, env: Env, text: boolean, svg: boolean): { shadows: string[]; textShadows: string[]; filter: string[]; backdrop: string | null } {
  const out = { shadows: [] as string[], textShadows: [] as string[], filter: [] as string[], backdrop: null as string | null }
  const inner: string[] = [], drops: string[] = []
  for (const e of (n.effects ?? []) as Effect[]) {
    if (e.visible === false) continue
    const c = e.color ? env.colors.hex(e.color) : "#00000040"
    const col = c ? cssColor(c) : "rgba(0,0,0,.25)"
    const ox = e.offset?.x ?? 0, oy = e.offset?.y ?? 0, r = e.radius ?? 0, sp = e.spread ?? 0
    if (e.type === "DROP_SHADOW") {
      if (text) out.textShadows.push(`${px(ox)} ${px(oy)} ${px(r)} ${col}`)
      else if (svg) out.filter.push(`drop-shadow(${px(ox)} ${px(oy)} ${px(r / 2)} ${col})`)
      else drops.push(`${px(ox)} ${px(oy)} ${px(r)} ${px(sp)} ${col}`)
    } else if (e.type === "INNER_SHADOW") inner.push(`inset ${px(ox)} ${px(oy)} ${px(r)} ${px(sp)} ${col}`)
    else if (e.type === "LAYER_BLUR") out.filter.push(`blur(${px(r / 2)})`)
    else if (e.type === "BACKGROUND_BLUR") out.backdrop = `blur(${px(r / 2)})`
  }
  out.shadows = [...inner.reverse(), ...drops.reverse()]
  return out
}

// ---- text ----
/** Only the embedded fonts are drawn, whatever family the file names: an installed font on one side would move boxes there (the family stays in the model for the code). */
const fontStack = (named: string | undefined, size = 14): string => fontCssOf(!named || named === "Geist" ? (size >= DISPLAY_FROM ? brandFonts.display : brandFonts.body) : named)
const fontCssOf = (family: string | undefined): string => (family && family !== "Geist" && loadedFonts.has(family) ? `'${family.replace(/[^\p{L}\p{N} ._-]/gu, "")}', ${CANVAS_FONT}` : CANVAS_FONT)
const TEXT_ALIGN: Record<string, string> = { LEFT: "left", CENTER: "center", RIGHT: "right", JUSTIFIED: "justify" }
const CASE: Record<string, string> = { UPPER: "uppercase", LOWER: "lowercase", TITLE: "capitalize" }

/** The leading a text gets when nobody set one: small text needs air, big text needs less (1.35 up to 13 px, 1.45 to 17, 1.3 to 19, 1.2 above). */
export const defaultLeading = (size: number): number => (size <= 13 ? 1.35 : size <= 17 ? 1.45 : size <= 19 ? 1.3 : 1.2)
function lineHeightOf(st: TypeStyle): number {
  const size = st.fontSize ?? 14
  if (st.lineHeightUnit === "FONT_SIZE_%" && st.lineHeightPercentFontSize !== undefined) return (size * st.lineHeightPercentFontSize) / 100
  return st.lineHeightPx ?? Math.round(size * defaultLeading(size) * 2) / 2
}
function textColorOf(paints: Paint[] | undefined, env: Env): { color: string; gradient: string | null } {
  if (paints === undefined) return { color: cssColor(env.colors.hex("$fg") ?? "#000000"), gradient: null }
  const p = visiblePaints(paints).at(-1)
  if (!p) return { color: "transparent", gradient: null }
  if (p.type === "SOLID") return { color: solidCss(p, env.colors.hex) ?? "transparent", gradient: null }
  return { color: "transparent", gradient: gradientCss(p, 200, 40, env.colors.hex) }
}
function runStyle(st: TypeStyle, base: TypeStyle, paints: Paint[] | undefined, basePaints: Paint[] | undefined, env: Env): Record<string, string> {
  const s: Record<string, string> = {}
  const diff = <K extends keyof TypeStyle>(k: K) => st[k] !== undefined && st[k] !== base[k]
  if (diff("fontFamily")) s["font-family"] = fontStack(st.fontFamily, st.fontSize ?? base.fontSize)
  if (diff("fontSize")) s["font-size"] = px(st.fontSize!)
  if (diff("fontWeight")) s["font-weight"] = String(st.fontWeight)
  if (diff("italic")) s["font-style"] = st.italic ? "italic" : "normal"
  if (diff("letterSpacing")) s["letter-spacing"] = px(st.letterSpacing!)
  if (diff("textCase")) s["text-transform"] = CASE[st.textCase ?? ""] ?? "none"
  if (diff("textDecoration")) s["text-decoration"] = st.textDecoration === "UNDERLINE" ? "underline" : st.textDecoration === "STRIKETHROUGH" ? "line-through" : "none"
  if (diff("lineHeightPx") || diff("lineHeightPercentFontSize")) s["line-height"] = px(lineHeightOf(st))
  if (paints !== undefined && paints !== basePaints) { const c = textColorOf(paints, env); s.color = c.color }
  return s
}

function textNodes(n: CanvasNode, env: Env): Array<RNode | string> {
  const chars = n.characters ?? ""
  const base = n.style ?? {}
  const ov = n.characterStyleOverrides ?? []
  const table = n.styleOverrideTable ?? {}
  if (ov.length === 0 || ov.every((v) => v === 0)) return [chars]
  const out: Array<RNode | string> = []
  let i = 0
  while (i < chars.length) {
    const id = ov[i] ?? 0
    let j = i + 1
    while (j < chars.length && (ov[j] ?? 0) === id) j++
    const text = chars.slice(i, j)
    const st = id === 0 ? undefined : table[String(id)]
    const style = st ? runStyle({ ...base, ...st }, base, st.fills, n.fills, env) : {}
    out.push(Object.keys(style).length ? { tag: "span", style, children: [text] } : text)
    i = j
  }
  return out
}

// ---- vector ----
const isVectorLike = (t: CanvasNode["type"]): boolean => t === "VECTOR" || t === "BOOLEAN_OPERATION" || t === "LINE" || t === "STAR" || t === "REGULAR_POLYGON"

function svgOf(n: CanvasNode, env: Env, idBase: string): RNode | null {
  const w = n.w ?? 0, h = n.h ?? 0
  let fills = n.fillGeometry?.map((g) => ({ d: g.path, rule: g.windingRule === "EVENODD" ? "evenodd" : "nonzero" })) ?? []
  if (fills.length === 0 && (n.type === "STAR" || n.type === "REGULAR_POLYGON")) fills = [{ d: polygonPath(w, h, n.pointCount ?? (n.type === "STAR" ? 5 : 3), n.type === "STAR" ? n.starInnerRadius ?? 0.382 : null), rule: "nonzero" }]
  if (n.type === "LINE" && fills.length === 0) fills = []
  const strokePaints = visiblePaints(n.strokes)
  const weight = n.strokeWeight ?? (strokePaints.length ? 1 : 0)
  const defs: SvgDef[] = []
  const kids: RNode[] = []
  const fillPaints = visiblePaints(n.fills)
  let k = 0
  for (const p of fillPaints) {
    const f = svgFill(p, `${idBase}f${k++}`, w, h, env.colors.hex, defs)
    if (f === "none") continue
    for (const g of fills) { const d = safePath(g.d); if (d) kids.push({ tag: "path", attrs: { d, fill: f, "fill-rule": g.rule } }) }
  }
  const strokeGeo = n.strokeGeometry
  for (const p of strokePaints) {
    if (weight <= 0 && !strokeGeo) continue
    const f = svgFill(p, `${idBase}s${k++}`, w, h, env.colors.hex, defs)
    if (f === "none") continue
    if (strokeGeo && strokeGeo.length) {
      for (const g of strokeGeo) { const d = safePath(g.path); if (d) kids.push({ tag: "path", attrs: { d, fill: f, "fill-rule": g.windingRule === "EVENODD" ? "evenodd" : "nonzero" } }) }
    } else {
      const paths = n.type === "LINE" && fills.length === 0 ? [{ d: `M0 0 L${num(w)} 0`, rule: "nonzero" }] : fills
      for (const g of paths) {
        const d = safePath(g.d)
        if (!d) continue
        const attrs: Record<string, string> = { d, fill: "none", stroke: f, "stroke-width": num(weight) }
        if (n.strokeCap === "ROUND") attrs["stroke-linecap"] = "round"
        else if (n.strokeCap === "SQUARE") attrs["stroke-linecap"] = "square"
        if (n.strokeJoin === "ROUND") attrs["stroke-linejoin"] = "round"
        else if (n.strokeJoin === "BEVEL") attrs["stroke-linejoin"] = "bevel"
        if (n.strokeDashes?.length) attrs["stroke-dasharray"] = n.strokeDashes.map(num).join(" ")
        kids.push({ tag: "path", attrs })
      }
    }
  }
  if (kids.length === 0) return null
  const defNodes: RNode[] = defs.map((d) => ({ tag: d.tag, attrs: d.attrs, children: d.stops.map((s) => ({ tag: "stop" as const, attrs: { offset: s.offset, "stop-color": s.color } })) }))
  return { tag: "svg", attrs: { xmlns: "http://www.w3.org/2000/svg", viewBox: `0 0 ${num(Math.max(w, 1))} ${num(Math.max(h, 1))}`, width: num(Math.max(w, 1)), height: num(Math.max(h, 1)), "data-vector": "1" }, style: { position: "absolute", left: "0", top: "0", overflow: "visible", display: "block", "pointer-events": "none" }, children: defNodes.length ? [{ tag: "defs", children: defNodes }, ...kids] : kids }
}

// ---- masks ----
function maskWrapper(mask: CanvasNode, rest: RNode[], parent: Parent, env: Env): RNode | null {
  const w = mask.w ?? 0, h = mask.h ?? 0, x = mask.x ?? 0, y = mask.y ?? 0
  const style: Record<string, string> = { position: "absolute", left: "0", top: "0", width: px(parent.w), height: px(parent.h) }
  const fillsOpaque = visiblePaints(mask.fills).every((p) => p.type === "SOLID" && (p.opacity ?? 1) === 1)
  const clip = mask.maskType === "LUMINANCE" ? false : fillsOpaque || mask.maskType === "VECTOR"
  const lin = linOf(mask)
  if (clip && !isIdentity(lin)) {
    // a turned or flipped mask: its own clip in its own (turned) frame, the content counter-turned back into the parent's space
    const r = radiiOf(mask)
    const local: Record<string, string> = {}
    if (mask.type === "RECTANGLE" || (mask.type === "FRAME" && !mask.fillGeometry?.length)) local["clip-path"] = `inset(0 round ${radiusCss(r)})`
    else if (mask.type === "ELLIPSE" && !mask.arcData) local["clip-path"] = `ellipse(${px(w / 2)} ${px(h / 2)} at ${px(w / 2)} ${px(h / 2)})`
    else {
      const d = mask.fillGeometry?.map((g) => safePath(g.path)).filter((v): v is string => !!v).join(" ")
      if (!d) return { tag: "div", attrs: { "data-mask-group": "empty" }, style, children: rest }
      local["clip-path"] = `path("${d}")`
    }
    const m = (v: readonly number[]) => `matrix(${v.map(num).join(",")})`
    const inv = invLin(lin)
    const outer: Record<string, string> = { position: "absolute", left: px(x), top: px(y), width: px(w), height: px(h), transform: m(lin.concat([0, 0])), "transform-origin": "0 0", ...local }
    const counter: Record<string, string> = { position: "absolute", left: "0", top: "0", width: px(parent.w), height: px(parent.h), transform: `${m(inv.concat([0, 0]))} translate(${px(-x)},${px(-y)})`, "transform-origin": "0 0" }
    return { tag: "div", attrs: { "data-mask-group": "clip" }, style: { position: "absolute", left: "0", top: "0", width: px(parent.w), height: px(parent.h) }, children: [{ tag: "div", style: outer, children: [{ tag: "div", style: counter, children: rest }] }] }
  }
  if (clip) {
    const r = radiiOf(mask)
    if (mask.type === "RECTANGLE" || (mask.type === "FRAME" && !mask.fillGeometry?.length)) {
      style["clip-path"] = `inset(${px(y)} ${px(parent.w - x - w)} ${px(parent.h - y - h)} ${px(x)} round ${radiusCss(r)})`
    } else if (mask.type === "ELLIPSE" && !mask.arcData) {
      style["clip-path"] = `ellipse(${px(w / 2)} ${px(h / 2)} at ${px(x + w / 2)} ${px(y + h / 2)})`
    } else {
      const d = mask.fillGeometry?.map((g) => translatePath(g.path, x, y)).filter((v): v is string => !!v).join(" ")
      if (!d) return { tag: "div", attrs: { "data-mask-group": "empty" }, style, children: rest }
      style["clip-path"] = `path("${d}")`
    }
  } else {
    const defs: SvgDef[] = []
    const shapes: RNode[] = []
    const gid = `m${mask.id.replace(/[^A-Za-z0-9]/g, "")}`
    let k = 0
    for (const p of visiblePaints(mask.fills)) {
      const f = svgFill(p, `${gid}f${k++}`, w, h, env.colors.hex, defs)
      if (f === "none") continue
      const d = mask.fillGeometry?.map((g) => translatePath(g.path, 0, 0)).filter((v): v is string => !!v).join(" ")
      if (mask.type === "ELLIPSE") shapes.push({ tag: "path", attrs: { d: arcPath(w, h, 0, Math.PI * 2, 0), fill: f } })
      else if (d) shapes.push({ tag: "path", attrs: { d, fill: f } })
      else { const rr = radiiOf(mask)?.[0] ?? 0; shapes.push({ tag: "path", attrs: { d: `M${num(rr)} 0 H${num(w - rr)} Q${num(w)} 0 ${num(w)} ${num(rr)} V${num(h - rr)} Q${num(w)} ${num(h)} ${num(w - rr)} ${num(h)} H${num(rr)} Q0 ${num(h)} 0 ${num(h - rr)} V${num(rr)} Q0 0 ${num(rr)} 0 Z`, fill: f } }) }
    }
    const defNodes: RNode[] = defs.map((d) => ({ tag: d.tag, attrs: d.attrs, children: d.stops.map((st) => ({ tag: "stop" as const, attrs: { offset: st.offset, "stop-color": st.color } })) }))
    const svg: RNode = { tag: "svg", attrs: { xmlns: "http://www.w3.org/2000/svg", viewBox: `0 0 ${num(parent.w)} ${num(parent.h)}`, width: num(parent.w), height: num(parent.h) }, children: [...(defNodes.length ? [{ tag: "defs" as const, children: defNodes }] : []), { tag: "g" as const, attrs: { transform: `matrix(${[...lin, x, y].map(num).join(" ")})` }, children: shapes }] }
    const url = `url("${svgDataUrl(svg)}")`
    style["-webkit-mask-image"] = url
    style["mask-image"] = url
    style["mask-mode"] = mask.maskType === "LUMINANCE" ? "luminance" : "alpha"
    return { tag: "div", attrs: { "data-mask-group": "alpha" }, style, children: rest }
  }
  return { tag: "div", attrs: { "data-mask-group": "clip" }, style, children: rest }
}

// ---- paint: the tree ----
function paintChildren(kids: RT[], pctx: Parent, env: Env): Array<RNode | string> {
  const out: Array<RNode | string> = []
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i]!
    if (k.n.isMask && k.n.visible !== false) {
      const rest = paintChildren(kids.slice(i + 1), { ...pctx, dir: null }, env)
      const wrapped = maskWrapper(k.n, rest.filter((r): r is RNode => typeof r !== "string"), pctx, env)
      if (wrapped) out.push(wrapped)
      return out
    }
    const node = paintNode(k, pctx, env)
    if (node) out.push(node)
  }
  return out
}

/** The stroke of an icon in the 24 grid: its own weight when it has one, else by size so a small glyph is not heavy (<=18 px 1.5, <=28 1.75, above 2). */
export const iconStroke = (n: CanvasNode): number => (n.strokeWeight !== undefined && n.strokeWeight > 0 ? n.strokeWeight : (n.w ?? 24) <= 18 ? 1.5 : (n.w ?? 24) <= 28 ? 1.75 : 2)

const fullArc = (n: CanvasNode): boolean => !n.arcData || (Math.abs(n.arcData.endingAngle - n.arcData.startingAngle) >= Math.PI * 2 - 1e-3 && n.arcData.innerRadius === 0)

function paintNode(rt: RT, parent: Parent | null, env: Env, isRoot = false): RNode | null {
  let n = rt.n
  if (n.type === "SLICE") return null
  const w = n.w ?? 0, h = n.h ?? 0
  const style: Record<string, string> = {}
  layoutStyle(n, parent, style, isRoot)
  const attrs: Record<string, string> = { "data-id": n.id, "data-t": n.type }
  if (isRoot) attrs["data-board"] = n.id
  if (n.locked) attrs["data-locked"] = "1"
  if (n.opacity !== undefined && n.opacity !== 1) style.opacity = String(n.opacity)
  const blend = n.blendMode ? BLEND[n.blendMode] : undefined
  if (blend) style["mix-blend-mode"] = blend
  const icon = n.gora?.icon && Object.hasOwn(CANVAS_ICONS, n.gora.icon) ? n.gora.icon : undefined
  const isText = n.type === "TEXT"
  const ellipseArc = n.type === "ELLIPSE" && !fullArc(n)
  if (ellipseArc) n = { ...n, fillGeometry: [{ path: arcPath(w, h, n.arcData!.startingAngle, n.arcData!.endingAngle, n.arcData!.innerRadius), windingRule: "EVENODD" }] }
  const vector = isVectorLike(n.type) || ellipseArc || (n.type === "INSTANCE" && !!n.fillGeometry?.length && rt.kids.length === 0)
  // a box without a visible fill casts the shadow of what it holds (children, stroke), not of its rectangle: a filter does that
  const noFill = !isText && !icon && visiblePaints(n.fills).length === 0
  const fx = effectsOf(n, env, isText, vector || noFill)
  const children: Array<RNode | string> = []
  const tail: RNode[] = []
  let shadows: string[] = []

  if (isText) {
    const base = n.style ?? {}
    const col = textColorOf(n.fills, env)
    const ar = base.textAutoResize
    const lh = lineHeightOf(base)
    const inner: Record<string, string> = { "font-family": fontStack(base.fontFamily, base.fontSize), "font-size": px(base.fontSize ?? 14), "font-weight": String(base.fontWeight ?? 400), "line-height": px(lh), "text-align": TEXT_ALIGN[base.textAlignHorizontal ?? "LEFT"] ?? "left", "white-space": ar === "WIDTH_AND_HEIGHT" ? "pre" : "pre-wrap", "overflow-wrap": "break-word", color: col.color }
    if (base.italic) inner["font-style"] = "italic"
    if (base.letterSpacing) inner["letter-spacing"] = px(base.letterSpacing)
    if (base.textCase === "SMALL_CAPS") inner["font-variant-caps"] = "small-caps"
    else if (base.textCase === "SMALL_CAPS_FORCED") inner["font-variant-caps"] = "all-small-caps"
    else if (base.textCase && CASE[base.textCase]) inner["text-transform"] = CASE[base.textCase]!
    if (base.textDecoration === "UNDERLINE") inner["text-decoration"] = "underline"
    else if (base.textDecoration === "STRIKETHROUGH") inner["text-decoration"] = "line-through"
    if (col.gradient) { inner.background = col.gradient; inner["-webkit-background-clip"] = "text"; inner["background-clip"] = "text" }
    if (fx.textShadows.length) inner["text-shadow"] = fx.textShadows.join(",")
    const truncating = base.textTruncation === "ENDING" || ar === "TRUNCATE"
    if (truncating) {
      const lines = Math.max(1, Math.round(base.maxLines ?? (h > 0 ? Math.floor(h / lh) : 1)))
      inner.display = "-webkit-box"
      inner["-webkit-box-orient"] = "vertical"
      inner["-webkit-line-clamp"] = String(lines)
      inner.overflow = "hidden"
      inner["text-overflow"] = "ellipsis"
    }
    const v = base.textAlignVertical
    if ((v === "CENTER" || v === "BOTTOM") && sizingOf(n, "v", parent) === "FIXED") { style.display = "flex"; style["flex-direction"] = "column"; style["justify-content"] = v === "CENTER" ? "center" : "flex-end" }
    children.push({ tag: "div", attrs: { "data-text": "1" }, style: inner, children: textNodes(n, env) })
  } else {
    const r = radiiOf(n)
    if (n.type === "ELLIPSE" && !ellipseArc) style["border-radius"] = "50%"
    else if (r && !vector) style["border-radius"] = radiusCss(r)
    if (!vector && !icon) {
      const fills = visiblePaints(n.fills)
      if (fills.length && fills.every((p) => p.type === "SOLID" || (p.type.startsWith("GRADIENT") && !isSkewedLinear(p, w, h)))) {
        const bg = backgroundOf(fills, w, h, env)
        if (bg) style.background = bg
      } else for (const p of fills) {
        if (p.type === "IMAGE") children.push(imageLayer(p, env))
        else if (isSkewedLinear(p, w, h)) { const layer = skewedGradientLayer(p, w, h, env); if (layer) children.push(layer) }
        else {
          const bg = backgroundOf([p], w, h, env)
          if (bg) children.push({ tag: "div", attrs: { "data-fill": p.type }, style: { position: "absolute", inset: "0", "border-radius": "inherit", background: bg, "pointer-events": "none" } })
        }
      }
    }
    if (!vector && !icon) {
      const st = strokeOf(n, env, w, h, rt.kids.length > 0 || children.length > 0)
      shadows = st.shadows
      if (st.overlay) tail.push(st.overlay)
    }
    if (icon) {
      const glyph = CANVAS_ICONS[icon]
      const color = visiblePaints(n.strokes).map((p) => solidCss(p, env.colors.hex)).find((c) => c) ?? "#16181d"
      if (glyph) children.push({ tag: "svg", attrs: { xmlns: "http://www.w3.org/2000/svg", viewBox: "0 0 24 24", width: num(w), height: num(h), fill: "none", stroke: color, "stroke-width": num(iconStroke(n)), "stroke-linecap": "round", "stroke-linejoin": "round", "data-icon": icon }, style: { display: "block", position: "absolute", left: "0", top: "0", color }, html: glyph })
    } else if (vector) {
      const svg = svgOf(n, env, `v${n.id.replace(/[^A-Za-z0-9]/g, "")}`)
      if (svg) children.push(svg)
    } else if (n.type === "UNSUPPORTED") {
      attrs["data-unsupported"] = String(n.ext?._type ?? "")
      style.border = "1px dashed #9ca3af"
      style.background = "repeating-linear-gradient(135deg,#f3f4f6 0 8px,#e5e7eb 8px 16px)"
    }
    if (n.type !== "BOOLEAN_OPERATION" && !vector && rt.kids.length) {
      const pctx: Parent = { n, dir: n.type === "GROUP" ? null : dirOf(n), w, h }
      children.push(...paintChildren(rt.kids, pctx, env))
    } else if (vector && n.type === "INSTANCE" && rt.kids.length) children.push(...paintChildren(rt.kids, { n, dir: null, w, h }, env))
  }
  const all = [...shadows, ...fx.shadows]
  if (all.length) style["box-shadow"] = all.join(",")
  if (fx.filter.length) style.filter = fx.filter.join(" ")
  if (fx.backdrop) { style["backdrop-filter"] = fx.backdrop; style["-webkit-backdrop-filter"] = fx.backdrop }
  if (n.visible === false) style.display = "none"
  return { tag: "div", attrs, style, children: [...children, ...tail] }
}

function libraryFor(board: Board, options: RenderOptions): Library {
  const own = options.doc?.boards
  let boards: Board[]
  if (own && own.includes(board)) boards = own
  else boards = [...(own ?? []).filter((b) => b.header.id !== board.header.id), board]
  let lib = libs.get(boards)
  if (!lib) { lib = libraryOf(boards); if (own && own === boards) libs.set(boards, lib) }
  return lib
}

/** The resolved tree of a board: instances replaced by their component's nodes (ids `I<instance>;<id>`) with the overrides applied. */
export function resolveBoard(board: Board, options: RenderOptions = {}): RT {
  return withFonts(options, () => resolve(board.nodes[0]!, libraryFor(board, options), null))
}
export type ResolvedTree = RT
/** The nodes of a resolved tree in drawing order with their depth and parent id (the layers panel and the editor's lookups use it). */
export function flattenResolved(rt: RT): Array<{ n: CanvasNode; depth: number; parent: string | null }> {
  const out: Array<{ n: CanvasNode; depth: number; parent: string | null }> = []
  const walk = (t: RT, depth: number, parent: string | null) => { out.push({ n: t.n, depth, parent }); for (const k of t.kids) walk(k, depth + 1, t.n.id) }
  walk(rt, 0, null)
  return out
}

/**
 * Any node of the document drawn as the root of a page (a component's variant, a frame): the reference render of the code generator.
 * The tree is the same as `renderBoard` makes for a board whose root is that node; `resolved` maps the ids in it back to nodes.
 */
export function renderNodeRoot(doc: Pick<CanvasDocument, "boards" | "variables">, nodeId: string, options: Omit<RenderOptions, "doc"> = {}): { tree: RNode; resolved: RT } | null {
  let lib = libs.get(doc.boards)
  if (!lib) { lib = libraryOf(doc.boards); libs.set(doc.boards, lib) }
  const node = lib.byId.get(nodeId)
  if (!node) return null
  const theme = options.theme ?? "light"
  const env: Env = { theme, colors: colorResolver(doc.variables, theme), media: options.media }
  const resolved = resolve(node, lib, null)
  const tree = withFonts({ ...options, doc }, () => paintNode(resolved, null, env, true))
  return tree ? { tree, resolved } : null
}

/** The tree of a board: a sized box at the origin; its children are inside it. `theme` picks the variable mode. */
export function renderBoard(board: Board, options: RenderOptions = {}): RNode {
  const theme = options.theme ?? "light"
  const env: Env = { theme, colors: colorResolver(options.doc?.variables, theme), media: options.media }
  const tree = withFonts(options, () => paintNode(resolveBoard(board, options), null, env, true)!)
  tree.style = { ...tree.style, "font-family": CANVAS_FONT, "text-rendering": "geometricPrecision", "-webkit-font-smoothing": "antialiased", isolation: "isolate" }
  return tree
}

// ---- the HTML string (the server side) and the one place that decides what may be drawn ----
const DATA_URL = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/
const NUM = /^-?[0-9]*\.?[0-9]+(?:e-?[0-9]+)?(?:%|px)?$/
const PAINT = /^(?:none|currentColor|#[0-9a-fA-F]{3,8}|rgba?\([0-9.,\s%]+\)|url\(#[A-Za-z0-9_-]{1,80}\))$/
const ATTR_RULES: Record<string, RegExp> = {
  id: /^[A-Za-z0-9_-]{1,80}$/, d: /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]{1,200000}$/, src: DATA_URL, alt: /^.{0,100}$/,
  width: NUM, height: NUM, x: NUM, y: NUM, x1: NUM, y1: NUM, x2: NUM, y2: NUM, cx: NUM, cy: NUM, r: NUM, rx: NUM, ry: NUM, offset: NUM,
  "stroke-width": NUM, opacity: NUM, "stop-opacity": NUM, viewBox: /^[-0-9.\s]{1,80}$/,
  fill: PAINT, stroke: PAINT, "stop-color": PAINT,
  "fill-rule": /^(?:evenodd|nonzero)$/, "clip-rule": /^(?:evenodd|nonzero)$/, "stroke-linecap": /^(?:butt|round|square)$/, "stroke-linejoin": /^(?:miter|round|bevel)$/,
  "stroke-dasharray": /^[0-9.\s,]{1,200}$/, gradientUnits: /^(?:userSpaceOnUse|objectBoundingBox)$/, gradientTransform: /^matrix\([-0-9.\s]+\)$/,
  transform: /^(?:translate|matrix|rotate)\([-0-9.\s,]+\)$/, xmlns: /^http:\/\/www\.w3\.org\/2000\/svg$/, preserveAspectRatio: /^[A-Za-z\s]{1,40}$/,
}
const DATA_ATTR = /^data-[a-z0-9-]{1,30}$/
const IMAGE_PROPS = new Set(["background-image", "mask-image", "-webkit-mask-image"])
/** A data: URL of an image, or an object URL the editor made itself. */
const IMAGE_VALUE = /^url\("(?:data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+|blob:[A-Za-z0-9:/._-]{1,300})"\)$/

/** The attributes and styles of a node that are allowed to reach a page: everything else is dropped quietly. */
export function safeParts(node: RNode): { attrs: Record<string, string>; style: Record<string, string> } {
  const attrs: Record<string, string> = {}
  for (const [k, v] of Object.entries(node.attrs ?? {})) {
    const rule = DATA_ATTR.test(k) ? /^.{0,200}$/s : ATTR_RULES[k]
    if (rule && rule.test(v)) attrs[k] = v
  }
  const style: Record<string, string> = {}
  for (const [k, v] of Object.entries(node.style ?? {})) {
    if (!/^-?[a-z][a-z-]{0,40}$/.test(k)) continue
    if (IMAGE_PROPS.has(k)) { if (IMAGE_VALUE.test(v)) style[k] = v; continue }
    if (v.length > 210_000 || /url\(\s*(?!#)|expression\(|javascript:|@import/i.test(v)) continue
    style[k] = v.replace(/[;{}<>\\]/g, "")
  }
  return { attrs, style }
}

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

export function nodeToHtml(node: RNode | string): string {
  if (typeof node === "string") return esc(node)
  const { attrs, style } = safeParts(node)
  const a = Object.entries(attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join("")
  const s = Object.keys(style).length ? ` style="${esc(Object.entries(style).map(([k, v]) => `${k}:${v}`).join(";"))}"` : ""
  if (node.tag === "img") return `<img${a}${s}>`
  const inner = node.html !== undefined ? node.html : (node.children ?? []).map(nodeToHtml).join("")
  return `<${node.tag}${a}${s}>${inner}</${node.tag}>`
}

const b64 = (s: string): string => (typeof Buffer !== "undefined" ? Buffer.from(s, "utf8").toString("base64") : btoa(unescape(encodeURIComponent(s))))
/** A tree of SVG nodes as a data: URL (a mask image). */
export function svgDataUrl(svg: RNode): string {
  return `data:image/svg+xml;base64,${b64(nodeToHtml(svg))}`
}

/** A page of one board at its own size: what headless Chromium takes the PNG of. `fontCss` is the embedded @font-face text. */
export function boardDocumentHtml(board: Board, options: RenderOptions & { fontCss: string }): string {
  const { fontCss, ...rest } = options
  return `<!doctype html><html><head><meta charset="utf-8"><style>${fontCss}html,body{margin:0;padding:0;background:transparent}</style></head><body>${nodeToHtml(renderBoard(board, rest))}</body></html>`
}

/** A style object with camelCase keys, for React (the editor). */
export function reactStyle(style: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(style)) out[k.replace(/^-(\w)/, (_m, c: string) => c.toUpperCase()).replace(/-(\w)/g, (_m, c: string) => c.toUpperCase())] = v
  return out
}
/** The box of a board root and of every node of a board, from the model: x/y/w/h as stored (the browser's real boxes come from the DOM). */
export const boardSize = (board: Board): { w: number; h: number } => ({ w: board.nodes[0]?.w ?? 0, h: board.nodes[0]?.h ?? 0 })

