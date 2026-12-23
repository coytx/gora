/**
 * Checks of a board for the `canvas` tool (PLAN v2 layer В): the mistakes an agent makes when it draws without seeing. Pure: boxes
 * measured in a browser (and the glyph metrics of text) come in as data; without them only the rules that need no layout run.
 *
 *   overflow       a node outside its parent (the screen cut off, a card that spills)
 *   overlap        two siblings of a free layout cross each other without one holding the other
 *   text-overflow  a text longer than its box (clipped lines, a word wider than the column)
 *   touch          something to press (button, input, link, tab, or with a link) smaller than 44 px
 *   contrast       text against the colour behind it, WCAG ratio, both themes (4.5, large text 3)
 *   unknown-token  `$name` that no variable defines
 *   unknown-component, link  broken references
 *   font           a family that is not embedded: the box is a stand-in
 *
 * `fix: safe` applies only repairs that change no meaning: a mistyped token, a missing hit area, a text colour with no contrast,
 * a text box that grows with its text.
 */
import { setFields } from "./edit"
import { isPressable, lintBoard, isScenery } from "./lint"
import { loadIssues } from "./load"
import { isUiKitBoard } from "./uikit"
import { CANVAS_ICON_NAMES } from "./canvas-icons"
import type { Box } from "./geometry"
import { modelBoxes } from "./geometry"
import type { Board, CanvasDocument, CanvasNode, Paint } from "./model"
import { suggestToken, type CanvasTheme } from "./tokens"
import { WEB_FROM } from "./compact"
import { colorResolver, defaultVariables, tokenBase, type ColorResolver } from "./variables"

export type Rule = "overflow" | "overlap" | "text-overflow" | "touch" | "contrast" | "unknown-token" | "unknown-component" | "link" | "font" | "icon" | "size"
  | "xy-in-flow" | "fab-in-flow" | "pad-on-text" | "font-size" | "off-scale" | "tap-dead" | "edge" | "auto-overlap" | "button-width" | "inconsistent" | "flat-media"
  | "menu-load" | "filter-load" | "flat-scale"
export interface Fix { note: string; patch: Record<string, unknown> }
export interface Issue { rule: Rule; severity: "error" | "warn" | "hint"; id: string; name: string; message: string; fix?: Fix }
export interface TextMetric { sw: number; sh: number; cw: number; ch: number }
export interface CheckInput {
  board: Board
  doc: Pick<CanvasDocument, "boards" | "variables">
  /** Real boxes of the nodes of the board (relative to the board), from a browser. */
  boxes?: Record<string, Box>
  /** Content size against box size of text nodes (relative ids as in `boxes`). */
  text?: Record<string, TextMetric>
  themes?: CanvasTheme[]
  /** Families the page carries besides PT Sans and Geist (the project's downloaded fonts): they are drawn in themselves, so no stand-in warning. */
  fonts?: readonly string[]
}

const TOL = 1.5
/** The least size of something pressed with a finger, and with a mouse (boards of 900 px and wider). */
const TOUCH_FINGER = 44, TOUCH_MOUSE = 32
const PRESS_ROLES = new Set(["button", "input", "link", "tab", "switch", "checkbox"])

// ---- colour maths ----
function rgbOf(hex: string): [number, number, number, number] | null {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(hex)
  if (!m) return null
  const v = parseInt(m[1]!, 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255, m[2] ? parseInt(m[2], 16) / 255 : 1]
}
const lin = (c: number): number => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
const luminance = (c: [number, number, number]): number => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2])
export function contrastRatio(fg: [number, number, number], bg: [number, number, number]): number {
  const a = luminance(fg), b = luminance(bg)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}
const over = (fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] => [0, 1, 2].map((i) => Math.round(fg[i]! * fg[3] + bg[i]! * (1 - fg[3]))) as [number, number, number]

function topSolid(fills: Paint[] | undefined): Paint | null {
  for (let i = (fills?.length ?? 0) - 1; i >= 0; i--) { const p = fills![i]!; if (p.visible !== false) return p }
  return null
}
const PAGE_BG: Record<CanvasTheme, [number, number, number]> = { light: [255, 255, 255], dark: [20, 21, 24] }

interface Ctx {
  byId: Map<string, CanvasNode>
  kids: Map<string, CanvasNode[]>
  resolvers: Record<CanvasTheme, ColorResolver>
  known: string[]
}

function ctxOf(input: CheckInput): Ctx {
  const byId = new Map<string, CanvasNode>()
  const kids = new Map<string, CanvasNode[]>()
  for (const n of input.board.nodes) byId.set(n.id, n)
  for (const n of input.board.nodes) if (n.p !== undefined && byId.has(n.p)) { const l = kids.get(n.p); if (l) l.push(n); else kids.set(n.p, [n]) }
  const known = [...(input.doc.variables?.collections ?? []), ...defaultVariables().collections].flatMap((c) => c.variables.filter((v) => v.type === "COLOR").map((v) => v.name))
  return { byId, kids, resolvers: { light: colorResolver(input.doc.variables, "light"), dark: colorResolver(input.doc.variables, "dark") }, known }
}

/** The solid colour behind a node: the nearest ancestor with a visible fill; null when that is a gradient or a picture (unknown). */
function backdrop(n: CanvasNode, ctx: Ctx, theme: CanvasTheme): [number, number, number] | null {
  let cur = n.p !== undefined ? ctx.byId.get(n.p) : undefined
  const stack: Array<[number, number, number, number]> = []
  while (cur) {
    const p = topSolid(cur.fills)
    if (p) {
      if (p.type !== "SOLID") return null
      const hex = ctx.resolvers[theme].hex(p.color)
      const c = hex ? rgbOf(hex) : null
      if (!c) return null
      const a = c[3] * (p.opacity ?? 1) * (cur.opacity ?? 1)
      if (a > 0.02) { stack.push([c[0], c[1], c[2], a]); if (a >= 0.98) break }
    }
    cur = cur.p !== undefined ? ctx.byId.get(cur.p) : undefined
  }
  let bg = PAGE_BG[theme]
  for (let i = stack.length - 1; i >= 0; i--) bg = over(stack[i]!, bg)
  return bg
}

/** Whether a picture painted before the node lies under it (a sibling of the node or of one of its parents): its colours are not known, so no contrast is claimed. */
function overPicture(n: CanvasNode, ctx: Ctx, boxes: Record<string, Box> | undefined): boolean {
  const mine = boxes?.[n.id]
  for (let c: CanvasNode | undefined = n; c?.p !== undefined; c = ctx.byId.get(c.p)) {
    const parent = ctx.byId.get(c.p)
    if ((parent?.fills ?? []).some((p) => p.type === "IMAGE" && p.visible !== false)) return true
    for (const s of ctx.kids.get(c.p) ?? []) {
      if (s === c) break
      if (!(s.fills ?? []).some((p) => p.type === "IMAGE" && p.visible !== false) || s.visible === false) continue
      const b = boxes?.[s.id]
      if (!mine || !b || intersection(mine, b) > 0) return true
    }
  }
  return false
}

const inside = (c: Box, p: Box): boolean => c.x >= p.x - TOL && c.y >= p.y - TOL && c.x + c.w <= p.x + p.w + TOL && c.y + c.h <= p.y + p.h + TOL
const area = (b: Box): number => Math.max(0, b.w) * Math.max(0, b.h)
function intersection(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}
const nm = (n: CanvasNode): string => n.name

/** Token names a node uses in colours: `[$name, where]`. */
function tokensOf(n: CanvasNode): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const take = (ps: Paint[] | undefined, where: string): void => {
    for (const p of ps ?? []) {
      if (typeof p.color === "string" && p.color.startsWith("$")) out.push([p.color, where])
      for (const s of p.gradientStops ?? []) if (typeof s.color === "string" && s.color.startsWith("$")) out.push([s.color, where])
    }
  }
  take(n.fills, "fills"); take(n.strokes, "strokes")
  for (const e of n.effects ?? []) if (typeof e.color === "string" && e.color.startsWith("$")) out.push([e.color, "effects"])
  return out
}

function replaceToken(n: CanvasNode, from: string, to: string): Record<string, unknown> {
  const swap = (ps: Paint[] | undefined): Paint[] | undefined => ps?.map((p) => ({ ...p, ...(p.color === from ? { color: to } : {}), ...(p.gradientStops ? { gradientStops: p.gradientStops.map((s) => (s.color === from ? { ...s, color: to } : s)) } : {}) }))
  const patch: Record<string, unknown> = {}
  if (n.fills?.some((p) => p.color === from || p.gradientStops?.some((s) => s.color === from))) patch.fills = swap(n.fills)
  if (n.strokes?.some((p) => p.color === from || p.gradientStops?.some((s) => s.color === from))) patch.strokes = swap(n.strokes)
  if (n.effects?.some((e) => e.color === from)) patch.effects = n.effects.map((e) => (e.color === from ? { ...e, color: to } : e))
  return patch
}

function textColors(n: CanvasNode, theme: CanvasTheme, ctx: Ctx): [number, number, number, number] | null {
  const p = topSolid(n.fills)
  if (!p || p.type !== "SOLID") return null
  const hex = ctx.resolvers[theme].hex(p.color)
  const c = hex ? rgbOf(hex) : null
  return c ? [c[0], c[1], c[2], c[3] * (p.opacity ?? 1) * (n.opacity ?? 1)] : null
}

export function checkBoard(input: CheckInput): Issue[] {
  const { board, doc } = input
  const ctx = ctxOf(input)
  const issues: Issue[] = []
  const themes = input.themes ?? ["light", "dark"]
  const boxes: Record<string, Box> | undefined = input.boxes
  const nodeIds = new Set<string>()
  for (const b of doc.boards) for (const n of b.nodes) nodeIds.add(n.id)
  const root = board.nodes[0]!
  const TOUCH = (root.w ?? 0) >= WEB_FROM ? TOUCH_MOUSE : TOUCH_FINGER
  const visible = (n: CanvasNode): boolean => {
    for (let c: CanvasNode | undefined = n; c; c = c.p !== undefined ? ctx.byId.get(c.p) : undefined) if (c.visible === false) return false
    return true
  }
  const add = (i: Issue): void => { issues.push(i) }

  for (const n of board.nodes) {
    if (!visible(n)) continue
    // unknown tokens
    for (const [tok, where] of tokensOf(n)) {
      const name = tok.slice(1)
      if (ctx.known.includes(name) || ctx.known.includes(tokenBase(name))) continue
      const near = suggestToken(name, ctx.known)
      add({ rule: "unknown-token", severity: "error", id: n.id, name: nm(n), message: `${where}: token ${tok} is not defined${near ? `, did you mean $${near}?` : ` (known: ${ctx.known.slice(0, 10).map((k) => "$" + k).join(" ")})`}`, ...(near ? { fix: { note: `${tok} -> $${near}`, patch: replaceToken(n, tok, `$${near}`) } } : {}) })
    }
    if (n.type === "INSTANCE" && n.componentId && !nodeIds.has(n.componentId)) add({ rule: "unknown-component", severity: "error", id: n.id, name: nm(n), message: `the component ${n.componentId} does not exist in the document` })
    if (n.gora?.icon && !CANVAS_ICON_NAMES.includes(n.gora.icon)) add({ rule: "icon", severity: "warn", id: n.id, name: nm(n), message: `icon ${n.gora.icon} is not in the Gora set: nothing is drawn (icons: ${CANVAS_ICON_NAMES.join(" ")})` })
    // links
    if (n.gora?.go && !(n.interactions ?? []).some((i) => (i.actions ?? []).some((a) => a.type === "NODE"))) add({ rule: "link", severity: "warn", id: n.id, name: nm(n), message: `link to ${n.gora.go} is pending: that screen is not drawn yet (or not linked): use the link action` })
    for (const i of n.interactions ?? []) for (const a of i.actions ?? []) if (a.type === "NODE" && typeof a.destinationId === "string" && !nodeIds.has(a.destinationId)) add({ rule: "link", severity: "error", id: n.id, name: nm(n), message: `the link goes to ${a.destinationId}, which does not exist` })
    if (n.type === "TEXT") {
      const f = n.style?.fontFamily
      if (f && f !== "PT Sans" && f !== "Geist" && !input.fonts?.includes(f)) add({ rule: "font", severity: "hint", id: n.id, name: nm(n), message: `font ${f} is not embedded: the box is drawn with a stand-in, real sizes may differ` })
      // contrast, both themes; one issue, the worst
      const fs = n.style?.fontSize ?? 16
      const large = fs >= 24 || (fs >= 18.66 && (n.style?.fontWeight ?? 400) >= 700)
      const need = large ? 3 : 4.5
      let worst: { theme: CanvasTheme; ratio: number } | null = null
      if (!overPicture(n, ctx, boxes)) for (const theme of themes) {
        const fg = textColors(n, theme, ctx)
        const bg = backdrop(n, ctx, theme)
        if (!fg || !bg) continue
        const ratio = contrastRatio(over(fg, bg), bg)
        if (ratio < need && (!worst || ratio < worst.ratio)) worst = { theme, ratio }
      }
      if (worst) {
        const candidates = ["$fg", "$bg", "#ffffff", "#000000"]
        const ok = candidates.find((c) => themes.every((t) => { const bg = backdrop(n, ctx, t); const hex = ctx.resolvers[t].hex(c); const rgb = hex ? rgbOf(hex) : null; return !bg || !rgb || contrastRatio([rgb[0], rgb[1], rgb[2]], bg) >= need }))
        const base = topSolid(n.fills)
        add({ rule: "contrast", severity: "warn", id: n.id, name: nm(n), message: `text contrast ${worst.ratio.toFixed(1)}:1 in the ${worst.theme} theme, needs ${need}:1`, ...(ok && base ? { fix: { note: `text colour -> ${ok}`, patch: { fills: [{ type: "SOLID", color: ok }] } } } : {}) })
      }
    }
  }
  // the layout lint (lint.ts): the rules that read the stored fields run without a browser, the ones on boxes with it
  const lint = lintBoard({ board, ...(boxes ? { boxes } : {}), ...(input.text ? { text: input.text } : {}) })
  const lintOverflow = new Set(lint.filter((i) => i.rule === "overflow").map((i) => i.id))
  issues.push(...lint)
  if (!isUiKitBoard(board)) issues.push(...loadIssues({ board, doc, ...(boxes ? { boxes } : {}) }))
  // layout rules need real boxes
  if (!boxes) {
    issues.push({ rule: "size", severity: "hint", id: root.id, name: nm(root), message: "no browser to lay the board out: overflow, overlap, text size and touch size were not checked" })
    return sorted(issues)
  }
  const rootBox = boxes[root.id] ?? { x: 0, y: 0, w: root.w ?? 0, h: root.h ?? 0 }
  for (const n of board.nodes) {
    if (n.id === root.id || !visible(n) || (n.rotation ?? 0) !== 0) continue
    const box = boxes[n.id]
    if (!box) continue
    const parent = n.p !== undefined ? ctx.byId.get(n.p) : undefined
    const pbox = parent ? boxes[parent.id] : undefined
    if (isScenery(n, (id) => ctx.kids.get(id) ?? [], parent)) continue
    if (parent && pbox) {
      const pb = pbox
      if (!inside(box, pb) && !(parent!.type === "GROUP")) {
        const rootLevel = parent!.id === root.id
        const dx = Math.max(0, pb.x - box.x, box.x + box.w - (pb.x + pb.w)), dy = Math.max(0, pb.y - box.y, box.y + box.h - (pb.y + pb.h))
        if ((dx > 0 || dy > 0) && !lintOverflow.has(n.id)) add({ rule: "overflow", severity: rootLevel ? "error" : "warn", id: n.id, name: nm(n), message: `${rootLevel ? "outside the screen" : `spills out of ${nm(parent!)}`} by ${dx > TOL ? `${Math.round(dx)}px sideways` : ""}${dx > TOL && dy > TOL ? " and " : ""}${dy > TOL ? `${Math.round(dy)}px ${box.y + box.h > pb.y + pb.h ? "below" : "above"}` : ""} (box ${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.w)}x${Math.round(box.h)}, parent ${Math.round(pb.w)}x${Math.round(pb.h)})${rootLevel && box.y + box.h > pb.y + pb.h ? "; make the screen hug its content (h=hug) or shorten it" : ""}` })
      }
    }
    // touch
    const pressable = (n.gora?.role && PRESS_ROLES.has(n.gora.role)) || isPressable(n)
    if (pressable && (box.w < TOUCH - 0.5 || box.h < TOUCH - 0.5)) {
      const patch: Record<string, unknown> = {}
      if (box.h < TOUCH - 0.5) patch.minHeight = TOUCH
      if (box.w < TOUCH - 0.5) patch.minWidth = TOUCH
      const fixable = n.type !== "TEXT"
      add({ rule: "touch", severity: "error", id: n.id, name: nm(n), message: `touch target ${Math.round(box.w)}x${Math.round(box.h)}: at least ${TOUCH}x${TOUCH}`, ...(fixable ? { fix: { note: `min size ${TOUCH}`, patch } } : {}) })
    }
    // text
    const m = input.text?.[n.id]
    if (n.type === "TEXT" && m && n.style?.textTruncation !== "ENDING" && n.style?.textAutoResize !== "TRUNCATE") {
      const grows = n.style?.textAutoResize === "HEIGHT" || n.style?.textAutoResize === "WIDTH_AND_HEIGHT"
      if (!grows && m.sh > m.ch + TOL) {
        const grow = n.style?.textAutoResize === "NONE" || n.style?.textAutoResize === undefined
        add({ rule: "text-overflow", severity: "error", id: n.id, name: nm(n), message: `the text needs ${Math.round(m.sh)}px of height, the box has ${Math.round(m.ch)}px: lines are cut`, ...(grow ? { fix: { note: "the box grows with the text", patch: { style: { ...(n.style ?? {}), textAutoResize: "HEIGHT" }, layoutSizingVertical: "HUG" } } } : {}) })
      } else if (m.sw > m.cw + TOL) add({ rule: "text-overflow", severity: "error", id: n.id, name: nm(n), message: `a word is wider than the box (${Math.round(m.sw)}px in ${Math.round(m.cw)}px): shorten it or widen the box` })
    }
  }
  // overlap in free layouts
  for (const [pid, list] of ctx.kids) {
    const parent = ctx.byId.get(pid)!
    if (parent.layoutMode && parent.layoutMode !== "NONE") continue
    if (parent.type === "INSTANCE") continue
    const vis = list.filter((n) => visible(n) && boxes[n.id] && !n.isMask && n.type !== "LINE" && (n.rotation ?? 0) === 0)
    for (let i = 0; i < vis.length; i++) for (let j = i + 1; j < vis.length; j++) {
      const a = boxes[vis[i]!.id]!, b = boxes[vis[j]!.id]!
      if (isScenery(vis[i]!, (id) => ctx.kids.get(id) ?? [], parent) || isScenery(vis[j]!, (id) => ctx.kids.get(id) ?? [], parent)) continue
      const inter = intersection(a, b)
      if (inter <= 0 || inside(a, b) || inside(b, a)) continue
      if (inter < 0.1 * Math.min(area(a), area(b))) continue
      add({ rule: "overlap", severity: "warn", id: vis[i]!.id, name: nm(vis[i]!), message: `overlaps ${nm(vis[j]!)} (${vis[j]!.id}) by ${Math.round((inter / Math.min(area(a), area(b))) * 100)}% of the smaller one` })
    }
  }
  void rootBox
  return sorted(issues)
}

const ORDER = { error: 0, warn: 1, hint: 2 }
const sorted = (issues: Issue[]): Issue[] => issues.map((x, i) => [x, i] as const).sort((a, b) => ORDER[a[0].severity] - ORDER[b[0].severity] || a[1] - b[1]).map(([x]) => x)

/** Apply the `fix` of every issue that has one; several fixes of one node merge (the later wins per field). Returns the board and what was fixed. */
export function applySafeFixes(board: Board, issues: readonly Issue[]): { board: Board; fixed: Issue[] } {
  let cur = board
  const fixed: Issue[] = []
  for (const i of issues) {
    if (!i.fix) continue
    const next = setFields(cur, i.id, i.fix.patch as never)
    if (next !== cur) { cur = next; fixed.push(i) }
  }
  return { board: cur, fixed }
}

export { modelBoxes }
