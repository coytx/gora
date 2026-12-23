/**
 * The layout lint of a board (HARNESS-DIAG П4): rules that report ERRORS, not hints, for what an agent that draws without seeing gets
 * wrong. `checkBoard` calls `lintBoard`; `lintPage` is the same for the boards of one page side by side (the same bar at the same
 * place, the same group of buttons built the same way).
 *
 * Rules that need no layout (they read the stored fields):
 *   xy-in-flow    x,y on a child of an auto-layout: the engine puts the node in the flow and ignores them
 *   fab-in-flow   a floating button (name or role fab) laid out in the flow instead of absolute
 *   pad-on-text   padding on a text node: stored, never drawn (wrap the text in a frame)
 *   font-size     text under 12 px (an error), 12 px (a warning: 13+ on a phone)
 *   off-scale     spacing, radius, font size or an icon box outside the scales (warn; one issue per kind with the nodes)
 *   tap-dead      a button, tab or link that goes nowhere
 *   flat-media    a page with no picture where three or more big flat boxes stand for photos
 *   touch         a row of three or more short bare labels: tabs and filters that are 18 px high and have no role
 * Rules on measured boxes:
 *   edge          text, a rounded card or a kit component closer than 8 px to the screen edge (the parent has no padding)
 *   overflow      a node deeper in the tree that leaves the screen (the screen clips it)
 *   auto-overlap  two children of one auto-layout lie over each other
 *   button-width  a button hugging its text in a column (a ragged stack at the left edge)
 * Across the boards of a page (`lintPage`): the tab bar and the app bar at the same place and size, a button group in one layout.
 *
 * The scales tolerate the names of the token set of the kit branch (spacing xs 4, s 8, m 12, l 16, xl 24, 2xl 32; radius 6, 8, 12, 18,
 * 24 and full), so a board that uses them is clean and a hand-typed 10 or 14 is not.
 */
import type { Issue } from "./check"
import type { Box } from "./geometry"
import type { Board, CanvasNode } from "./model"
import { RADIUS, SPACE, TEXT_STYLES } from "./scales"

const uniq = (...lists: ReadonlyArray<readonly number[]>): readonly number[] => [...new Set(lists.flat())].sort((a, b) => a - b)
/** Hand-typed values on a 4-step grid plus whatever the size words resolve to (scales.ts), so kit output and `pad=m r=xl t=sub` are never off-scale. */
export const SPACE_SCALE: readonly number[] = uniq([0, 2, 4, 8, 12, 16, 20, 24, 32, 40, 48, 56, 64, 80, 96, 120, 128, 160, 200, 240], Object.values(SPACE))
export const RADIUS_SCALE: readonly number[] = uniq([0, 2, 4, 6, 8, 12, 16, 18, 24, 32], Object.values(RADIUS))
export const FONT_SCALE: readonly number[] = uniq([12, 13, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 44, 48, 56, 64], Object.values(TEXT_STYLES).map((t) => t.size))
/** Fixed sides of a square thing (icon, avatar, tap box). */
export const SIZE_SCALE: readonly number[] = [12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 56, 64, 72, 80, 96]

export const MIN_FONT = 12
/** Above this a size is lettering, set by eye for the picture it stands in: no scale. */
const DISPLAY_FREE = 48
export const EDGE = 8
const TOL = 1.5
const TOUCH = 44
const PRESS_ROLES = new Set(["button", "tab", "link", "switch", "checkbox", "input"])
const ACTION_ROLES = new Set(["button", "tab", "link"])
const KIT_PRESS = /^kit:(Button|Chip|Input)/

export interface LintInput {
  board: Board
  boxes?: Record<string, Box>
  text?: Record<string, { sw: number; sh: number; cw: number; ch: number }>
}

type Tree = { byId: Map<string, CanvasNode>; kids: Map<string, CanvasNode[]> }
function treeOf(board: Board): Tree {
  const byId = new Map<string, CanvasNode>()
  const kids = new Map<string, CanvasNode[]>()
  for (const n of board.nodes) byId.set(n.id, n)
  for (const n of board.nodes) if (n.p !== undefined && byId.has(n.p)) { const l = kids.get(n.p); if (l) l.push(n); else kids.set(n.p, [n]) }
  return { byId, kids }
}
const inFlowLayout = (n: CanvasNode | undefined): boolean => !!n && (n.layoutMode === "HORIZONTAL" || n.layoutMode === "VERTICAL" || n.layoutMode === "GRID")
const near = (v: number, scale: readonly number[]): number => scale.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a), scale[0]!)
const r0 = (v: number): number => Math.round(v)
const hidden = (n: CanvasNode, t: Tree): boolean => { for (let c: CanvasNode | undefined = n; c; c = c.p !== undefined ? t.byId.get(c.p) : undefined) if (c.visible === false) return true; return false }
const hasPaint = (n: CanvasNode): boolean => (n.fills ?? []).some((p) => p.visible !== false) || (n.strokes ?? []).some((p) => p.visible !== false)
const rounded = (n: CanvasNode): boolean => (n.cornerRadius ?? 0) > 0 || (n.rectangleCornerRadii ?? []).some((r) => r > 0)
const labelOf = (n: CanvasNode): string => (n.type === "TEXT" ? n.characters ?? "" : Object.values(n.overrides ?? {}).map((o) => o.characters).find((x): x is string => typeof x === "string") ?? "")
export const isPressable = (n: CanvasNode): boolean => !!(n.gora?.role && PRESS_ROLES.has(n.gora.role)) || !!n.gora?.go || (n.interactions ?? []).some((i) => (i.actions ?? []).length > 0) || (n.type === "INSTANCE" && KIT_PRESS.test(n.componentId ?? ""))

const isPicture = (n: CanvasNode): boolean => (n.fills ?? []).some((p) => p.visible !== false && (p.type === "IMAGE" || p.type.startsWith("GRADIENT"))) || (n.effects ?? []).some((e) => e.type === "LAYER_BLUR" && e.visible !== false)
/**
 * Scenery: a picture, a glow, a blurred shape or giant lettering put at a place of its own, with nothing to read or press in it. It may run off
 * the screen, out of its frame and over its neighbours: that is what a crop and depth are.
 */
export function isScenery(n: CanvasNode, kidsOf: (id: string) => readonly CanvasNode[], parent: CanvasNode | undefined): boolean {
  if (parent && inFlowLayout(parent) && n.layoutPositioning !== "ABSOLUTE") return false
  if (n.type === "TEXT") return (n.style?.fontSize ?? 0) >= 96 && !isPressable(n)
  let picture = false
  const stack: CanvasNode[] = [n]
  while (stack.length) {
    const c = stack.pop()!
    if (c.type === "TEXT" || c.type === "INSTANCE" || isPressable(c)) return false
    if (isPicture(c)) picture = true
    stack.push(...kidsOf(c.id))
  }
  return picture
}

type Add = (rule: Issue["rule"], severity: Issue["severity"], n: CanvasNode, message: string) => void

/** The rules of one board. Boxes are optional: the rules that need them are skipped without. */
export function lintBoard(input: LintInput): Issue[] {
  const { board, boxes } = input
  const t = treeOf(board)
  const root = board.nodes[0]
  if (!root) return []
  const out: Issue[] = []
  const add: Add = (rule, severity, n, message) => { out.push({ rule, severity, id: n.id, name: n.name, message }) }
  const W = boxes?.[root.id]?.w ?? root.w ?? 390
  const H = boxes?.[root.id]?.h ?? root.h ?? 844
  const scale = { space: new Map<number, string[]>(), radius: new Map<number, string[]>(), font: new Map<number, string[]>(), size: new Map<number, string[]>() }
  const tally = (m: Map<number, string[]>, v: number, id: string): void => { const l = m.get(v); if (l) l.push(id); else m.set(v, [id]) }

  for (const n of board.nodes) {
    if (n === root || hidden(n, t)) continue
    const parent = n.p !== undefined ? t.byId.get(n.p) : undefined
    // ---- no layout needed ----
    if (parent && inFlowLayout(parent) && n.layoutPositioning !== "ABSOLUTE") {
      const fab = /\bfab\b|floating/i.test(n.name) || n.gora?.role === "fab"
      if ((n.x ?? 0) !== 0 || (n.y ?? 0) !== 0) add("xy-in-flow", "error", n, `x,y=${n.x ?? 0},${n.y ?? 0} on a child of the auto-layout ${parent.name} (${parent.id}) is ignored: the node is laid out in the flow${boxes?.[n.id] ? ` at ${r0(boxes[n.id]!.x)},${r0(boxes[n.id]!.y)}` : ""}${fab ? " (a floating button pushes the bar above it up)" : ""}; add abs to the line, or move it out of the layout`)
      else if (fab) add("fab-in-flow", "error", n, `the floating button sits in the flow of ${parent.name} (${parent.id}): it takes a row and pushes the rest; make it absolute (abs x= y=) at the bottom right above the bar`)
    }
    if (n.type === "TEXT") {
      if ((n.paddingLeft ?? 0) || (n.paddingRight ?? 0) || (n.paddingTop ?? 0) || (n.paddingBottom ?? 0)) add("pad-on-text", "error", n, `padding on a text is stored but not drawn: the text stands at the edge of ${parent?.name ?? "its parent"}; wrap it in a frame with the padding (or pad the parent)`)
      const fs = n.style?.fontSize ?? 16
      if (fs < MIN_FONT) add("font-size", "error", n, `text ${fs}px is too small to read on a phone: ${MIN_FONT}px is the floor, 13-14 for captions, 16 for body`)
      else if (fs < 13) add("font-size", "warn", n, `text ${fs}px is at the floor: captions are 13px and up on a phone`)
      if (fs >= MIN_FONT && fs <= DISPLAY_FREE && !FONT_SCALE.includes(fs)) tally(scale.font, fs, n.id)
    }
    for (const k of ["paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "itemSpacing"] as const) {
      const v = n[k]
      if (typeof v === "number" && v > 0 && !SPACE_SCALE.includes(v) && n.type !== "TEXT") tally(scale.space, v, n.id)
    }
    const cr = n.cornerRadius
    if (typeof cr === "number" && cr > 0 && !RADIUS_SCALE.includes(cr)) {
      const w = n.w ?? boxes?.[n.id]?.w ?? 0, h = n.h ?? boxes?.[n.id]?.h ?? 0
      const pill = w > 0 && h > 0 && cr >= Math.min(w, h) / 2 - 0.5
      if (!pill && cr < 999) tally(scale.radius, cr, n.id)
    }
    if (n.type !== "TEXT" && n.w && n.h && n.w === n.h && n.w >= 16 && n.w <= 96 && !SIZE_SCALE.includes(n.w) && !n.layoutSizingHorizontal) tally(scale.size, n.w, n.id)
    // a button that goes nowhere
    if (n.gora?.role && ACTION_ROLES.has(n.gora.role) && !n.gora.go && !n.gora.bind && !(n.interactions ?? []).some((i) => (i.actions ?? []).length > 0)) {
      const insidePress = (() => { for (let c = parent; c; c = c.p !== undefined ? t.byId.get(c.p) : undefined) if (c.gora?.go || (c.interactions ?? []).length) return true; return false })()
      if (!insidePress) add("tap-dead", "warn", n, `${n.gora.role} ${JSON.stringify(labelOf(n).slice(0, 30))} goes nowhere: give it go=screen:... (or bind=...), a dead tap is a dead end of the prototype`)
    }
  }

  // a row of short bare labels: tabs and filters with no role, as high as their text
  for (const [pid, list] of t.kids) {
    const parent = t.byId.get(pid)!
    if (parent.layoutMode !== "HORIZONTAL" || hidden(parent, t)) continue
    const labels = list.filter((c) => c.type === "TEXT" && c.visible !== false)
    if (labels.length < 3 || labels.length !== list.length) continue
    if (labels.some((c) => (c.characters ?? "").length > 24 || (c.characters ?? "").includes("\n") || isPressable(c))) continue
    for (const c of labels) {
      const h = boxes?.[c.id]?.h ?? (c.style?.fontSize ?? 16) * 1.3
      if (h < (W >= 900 ? 32 : TOUCH) - 0.5) add("touch", "warn", c, `${JSON.stringify((c.characters ?? "").slice(0, 24))} is a tab or filter (one of ${labels.length} bare labels in a row) ${r0(h)}px high with no role: a finger needs ${TOUCH}px; wrap each in a frame h=44 role=tab go=...`)
    }
  }

  const families: Array<[string, readonly number[], Map<number, string[]>]> = [["spacing", SPACE_SCALE, scale.space], ["radius", RADIUS_SCALE, scale.radius], ["font size", FONT_SCALE, scale.font], ["icon or box side", SIZE_SCALE, scale.size]]
  for (const [label, scaleOf, list] of families) {
    if (!list.size) continue
    const parts = [...list.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 6).map(([v, ids]) => `${v} (${ids.length}x, nearest ${near(v, scaleOf)}; ${ids.slice(0, 3).join(" ")})`)
    const first = t.byId.get([...list.values()][0]![0]!)!
    add("off-scale", "warn", first, `${label} off the scale: ${parts.join("; ")}. Scale: ${scaleOf.join(" ")}`)
  }

  // covers with nothing on them: a page of flat boxes where photos belong is unfinished, however neat it is
  if (!board.nodes.some((n) => (n.fills ?? []).some((p) => p.type === "IMAGE" && p.visible !== false))) {
    const flat = board.nodes.filter((n) => {
      if (n === root || (n.type !== "FRAME" && n.type !== "RECTANGLE") || hidden(n, t) || /skeleton|chart|map|график|карта/i.test(n.name)) return false // i18n-ignore: a name match, not interface text
      const w = boxes?.[n.id]?.w ?? n.w ?? 0, h = boxes?.[n.id]?.h ?? n.h ?? 0
      if (w < 140 || h < 90 || h > W * 1.2 || isPressable(n) && h < 60 || !(n.fills ?? []).some((p) => p.visible !== false && p.type === "SOLID") || (n.fills ?? []).some((p) => p.type !== "SOLID")) return false
      const inner: CanvasNode[] = [...(t.kids.get(n.id) ?? [])]
      let chars = 0
      for (let i = 0; i < inner.length; i++) { const c = inner[i]!; if (c.type === "INSTANCE" || isPicture(c)) return false; if (c.type === "TEXT") chars += (c.characters ?? "").length; inner.push(...(t.kids.get(c.id) ?? [])) }
      return chars <= 28 && inner.length <= 8
    })
    if (flat.length >= 3) add("flat-media", "warn", flat[0]!, `${flat.length} big flat boxes stand where pictures belong (${flat.slice(0, 8).map((n) => n.id).join(" ")}) and the page has no picture at all: generate or take real ones and set fill=img:<path>/cover`)
  }

  if (boxes) lintMeasured(input, t, root, W, H, add)
  return out
}

function lintMeasured(input: LintInput, t: Tree, root: CanvasNode, W: number, H: number, add: Add): void {
  const boxes = input.boxes!
  const flagged = new Set<string>()
  const ancestorFlagged = (n: CanvasNode): boolean => { for (let c = n.p !== undefined ? t.byId.get(n.p) : undefined; c; c = c.p !== undefined ? t.byId.get(c.p) : undefined) if (flagged.has(c.id)) return true; return false }
  for (const n of input.board.nodes) {
    if (n === root || n.visible === false || hidden(n, t) || (n.rotation ?? 0) !== 0) continue
    const b = boxes[n.id]
    if (!b) continue
    const parent = n.p !== undefined ? t.byId.get(n.p) : undefined
    if (isScenery(n, (id) => t.kids.get(id) ?? [], parent)) continue
    // a node that leaves the screen (the direct children of the root are the existing overflow rule)
    if (parent && parent.id !== root.id && !ancestorFlagged(n) && parent.type !== "GROUP" && (b.x < -TOL || b.x + b.w > W + TOL || b.y + b.h > H + TOL) && b.w > 0 && b.h > 0) {
      const dx = Math.max(0, -b.x, b.x + b.w - W), dy = Math.max(0, b.y + b.h - H)
      flagged.add(n.id)
      add("overflow", "error", n, `leaves the screen by ${dx > TOL ? `${r0(dx)}px sideways` : ""}${dx > TOL && dy > TOL ? " and " : ""}${dy > TOL ? `${r0(dy)}px below` : ""} (box ${r0(b.x)},${r0(b.y)} ${r0(b.w)}x${r0(b.h)} in ${r0(W)}x${r0(H)}): the screen clips it`)
      continue
    }
    // edges: content stuck to the side of the screen
    if (parent && !ancestorFlagged(n)) {
      const left = b.x < EDGE - TOL, right = b.x + b.w > W - EDGE + TOL
      const touchesBottom = b.y + b.h >= H - 1
      let bad = false
      if (left || right) {
        if (n.type === "TEXT") {
          const al = n.style?.textAlignHorizontal ?? "LEFT"
          bad = (al === "LEFT" && left) || (al === "RIGHT" && right) || (al === "JUSTIFIED" && (left || right))
        } else if (n.type === "INSTANCE") bad = !/^kit:(Divider|ListRow)/.test(n.componentId ?? "")
        else if (n.type === "FRAME" && rounded(n) && hasPaint(n) && !touchesBottom && b.w > 24 && b.h > 24) bad = true
      }
      if (bad) {
        flagged.add(n.id)
        add("edge", "error", n, `${n.type === "TEXT" ? "text" : n.type === "INSTANCE" ? "component" : "card"} ${left ? `starts at x=${r0(b.x)}` : `ends ${r0(W - b.x - b.w)}px from the right edge`}: content keeps ${EDGE}px from the screen edge, 16 is the usual margin; add pad=16 to ${parent.name} (${parent.id}) (box ${r0(b.x)},${r0(b.y)} ${r0(b.w)}x${r0(b.h)})`)
      }
    }
    // a button hugging its text in a column
    if (n.type === "INSTANCE" && /^kit:Button/.test(n.componentId ?? "") && parent?.layoutMode === "VERTICAL" && parent.counterAxisAlignItems !== "CENTER" && parent.counterAxisAlignItems !== "MAX") {
      const pb = boxes[parent.id]
      const inner = pb ? pb.w - (parent.paddingLeft ?? 0) - (parent.paddingRight ?? 0) : 0
      if (inner >= 280 && b.w < inner * 0.6 && n.layoutAlign !== "CENTER") add("button-width", "warn", n, `button ${JSON.stringify(labelOf(n).slice(0, 24))} is ${r0(b.w)}px wide in a ${r0(inner)}px column: it hugs its text at the left; stacked buttons are w=fill`)
    }
  }
  // auto-layout children lie over each other (a negative gap, a fixed box that is too big)
  for (const [pid, list] of t.kids) {
    const parent = t.byId.get(pid)!
    if (!inFlowLayout(parent) || hidden(parent, t)) continue
    const flow = list.filter((c) => c.visible !== false && c.layoutPositioning !== "ABSOLUTE" && !!boxes[c.id] && (c.rotation ?? 0) === 0 && !c.isMask)
    for (let i = 0; i < flow.length; i++) for (let j = i + 1; j < flow.length; j++) {
      const a = boxes[flow[i]!.id]!, b = boxes[flow[j]!.id]!
      const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (w > 2 && h > 2 && a.w > 0 && a.h > 0 && b.w > 0 && b.h > 0) add("auto-overlap", "error", flow[i]!, `overlaps ${flow[j]!.name} (${flow[j]!.id}) by ${r0(w)}x${r0(h)}px inside the auto-layout ${parent.name} (${parent.id}): check the gap, fixed sizes and negative spacing`)
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
export interface PageBoard { board: Board; boxes?: Record<string, Box> }
export type PageIssue = Issue & { board: string }

const mode = <T extends string | number>(vals: readonly T[]): T | undefined => {
  const c = new Map<T, number>()
  for (const v of vals) c.set(v, (c.get(v) ?? 0) + 1)
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
}

/** The bars of a screen: direct children of the root that span the width, tab bar (low, top rule or tab/nav name) and app bar (top). */
/** Things that stand at the top of a board without being its app bar: the status bar, a section header, a banner, a search field. */
const NOT_A_BAR = /status|section|banner|segment|search|skeleton|empty/i
function barsOf(pb: PageBoard): { tab?: { n: CanvasNode; b: Box }; app?: { n: CanvasNode; b: Box } } {
  const root = pb.board.nodes[0]
  const boxes = pb.boxes
  if (!root || !boxes) return {}
  const W = boxes[root.id]?.w ?? root.w ?? 390
  const kids = pb.board.nodes.filter((n) => n.p === root.id && n.visible !== false && boxes[n.id])
  const full = kids.filter((n) => boxes[n.id]!.w >= W - 1)
  const tabs = full.filter((n) => {
    const b = boxes[n.id]!
    const items = pb.board.nodes.filter((c) => c.p === n.id)
    const named = /tab|nav|таб/i.test(n.name) || n.gora?.role === "tabbar" // i18n-ignore: a name match, not interface text
    const rule = (n.individualStrokeWeights?.top ?? 0) > 0
    return b.h >= 48 && b.h <= 100 && items.length >= 3 && (named || rule)
  })
  const tab = tabs.sort((a, b) => boxes[b.id]!.y - boxes[a.id]!.y)[0]
  const app = full.find((n) => { const b = boxes[n.id]!; return b.y <= 1 && b.h >= 44 && b.h <= 72 && n !== tab && !NOT_A_BAR.test(n.name) })
  return { ...(tab ? { tab: { n: tab, b: boxes[tab.id]! } } : {}), ...(app ? { app: { n: app, b: boxes[app.id]! } } : {}) }
}

/** The consistency of the boards of one page (same device width): the same bar in the same place, the same group of buttons built alike. */
export function lintPage(boards: readonly PageBoard[]): PageIssue[] {
  const out: PageIssue[] = []
  const add = (pb: PageBoard, rule: Issue["rule"], severity: Issue["severity"], n: CanvasNode, message: string): void => { out.push({ rule, severity, id: n.id, name: n.name, message, board: pb.board.header.id }) }
  const byWidth = new Map<number, PageBoard[]>()
  for (const pb of boards) { const w = pb.board.nodes[0]?.w ?? 0; const l = byWidth.get(w); if (l) l.push(pb); else byWidth.set(w, [pb]) }
  for (const group of byWidth.values()) {
    if (group.length < 2) continue
    const bars = group.map((pb) => ({ pb, ...barsOf(pb) }))
    for (const kind of ["tab", "app"] as const) {
      const have = bars.filter((x) => x[kind])
      if (have.length < 2) continue
      const heightOf = (x: (typeof have)[number]): number => x.pb.boxes?.[x.pb.board.nodes[0]!.id]?.h ?? x.pb.board.nodes[0]?.h ?? 0
      const yOf = (x: (typeof have)[number]): number => (kind === "tab" ? r0(heightOf(x) - (x[kind]!.b.y + x[kind]!.b.h)) : r0(x[kind]!.b.y))
      // the tab bar belongs at the bottom edge: when any board has it there, that is the place; otherwise the most common one
      const ys = have.map(yOf)
      const wantY = kind === "tab" && ys.some((y) => y <= 1) ? 0 : mode(ys), wantH = mode(have.map((x) => r0(x[kind]!.b.h)))
      const label = kind === "tab" ? "tab bar" : "app bar"
      for (const x of have) {
        const y = yOf(x), h = r0(x[kind]!.b.h)
        if (y !== wantY) add(x.pb, "inconsistent", "error", x[kind]!.n, `the ${label} is ${kind === "tab" ? `${y}px above the bottom` : `at y=${y}`} here and ${wantY} on the other boards of the page (the bar must not move between screens): something in the flow pushes it`)
        else if (h !== wantH) add(x.pb, "inconsistent", "error", x[kind]!.n, `the ${label} is ${h}px high here and ${wantH}px on the other boards of the page`)
      }
    }
    // button groups: two or more kit buttons in one parent are laid out one way on the whole page
    const groups: Array<{ pb: PageBoard; parent: CanvasNode; mode: string }> = []
    for (const pb of group) {
      const byParent = new Map<string, CanvasNode[]>()
      for (const n of pb.board.nodes) if (n.type === "INSTANCE" && /^kit:Button/.test(n.componentId ?? "") && n.p !== undefined && n.visible !== false) { const l = byParent.get(n.p); if (l) l.push(n); else byParent.set(n.p, [n]) }
      for (const [pid, l] of byParent) {
        const parent = pb.board.nodes.find((n) => n.id === pid)
        if (parent && l.length >= 2 && parent.layoutMode && parent.layoutMode !== "NONE") groups.push({ pb, parent, mode: parent.layoutMode })
      }
    }
    const want = mode(groups.map((g) => g.mode))
    if (want && new Set(groups.map((g) => g.mode)).size > 1) for (const g of groups) if (g.mode !== want) add(g.pb, "inconsistent", "warn", g.parent, `the buttons of this group stand ${g.mode === "VERTICAL" ? "in a column" : "in a row"}, on the other boards of the page ${want === "VERTICAL" ? "in a column" : "in a row"}: one pattern for the same choice`)
  }
  return out
}
