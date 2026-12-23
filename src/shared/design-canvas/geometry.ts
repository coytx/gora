/**
 * The canvas maths, pure and in one place: view transform, fit, hit-testing, snapping, move and resize with handles.
 *
 * Two spaces: WORLD (the canvas, where boards sit at their header x/y) and BOARD (a node's box, relative to its board).
 * A pointer moves in SCREEN pixels; a screen delta divided by the zoom is the world (and board) delta, because boards are never
 * rotated (nodes inside can be: `localDelta`, `resizeRotated`). Handles and snap thresholds are fixed in screen pixels: `tolerance / zoom` in frame units, so they stay the same size
 * and the same grip at 10% and at 400%.
 */
import type { Board, CanvasNode } from "./model"
import { applyLin, IDENTITY, invLin, linOf, mulLin, type Flip, type Lin } from "./transform"

export interface Box { x: number; y: number; w: number; h: number }
export interface Point { x: number; y: number }
/** screen = view.{x,y} + world * zoom */
export interface View { x: number; y: number; zoom: number }

export const ZOOM_MIN = 0.03
export const ZOOM_MAX = 4
export const clampZoom = (z: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z))

export const worldToScreen = (v: View, p: Point): Point => ({ x: v.x + p.x * v.zoom, y: v.y + p.y * v.zoom })
export const screenToWorld = (v: View, p: Point): Point => ({ x: (p.x - v.x) / v.zoom, y: (p.y - v.y) / v.zoom })

/** Zoom to `zoom` keeping the world point under `anchor` (a screen point) where it is. */
export function zoomAt(v: View, zoom: number, anchor: Point): View {
  const z = clampZoom(zoom)
  const w = screenToWorld(v, anchor)
  return { zoom: z, x: anchor.x - w.x * z, y: anchor.y - w.y * z }
}

/** A view that shows `bounds` (world) whole inside a viewport of `size`, centred, never above 100%. */
/** The view that shows `bounds` centred with `padding` around it; `topInset` keeps that many px free at the top (a toolbar and the board's name sit there). */
export function fitView(bounds: Box, size: { w: number; h: number }, padding = 48, topInset = 0): View {
  const zoom = clampZoom(Math.min((size.w - padding * 2) / Math.max(1, bounds.w), (size.h - topInset - padding * 2) / Math.max(1, bounds.h), 1))
  return { zoom, x: (size.w - bounds.w * zoom) / 2 - bounds.x * zoom, y: topInset + (size.h - topInset - bounds.h * zoom) / 2 - bounds.y * zoom }
}

export function boundsOf(boxes: Box[]): Box | null {
  if (boxes.length === 0) return null
  const x0 = Math.min(...boxes.map((b) => b.x)), y0 = Math.min(...boxes.map((b) => b.y))
  const x1 = Math.max(...boxes.map((b) => b.x + b.w)), y1 = Math.max(...boxes.map((b) => b.y + b.h))
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

// ---- boxes of a board ----
/**
 * Every node's box in BOARD coordinates from the stored x/y/w/h (a child's x/y are relative to its parent). Rotation is ignored and
 * so is auto-layout (its children's x/y are whatever the file stored): the editor takes the REAL boxes from the DOM
 * (`measureBoxes`), this is the quick model-only estimate for tests and for boards that are not drawn yet.
 */
export function modelBoxes(board: Board): Map<string, Box> {
  const out = new Map<string, Box>()
  for (const n of board.nodes) {
    const own = { x: n.x ?? 0, y: n.y ?? 0, w: n.w ?? 0, h: n.h ?? 0 }
    const parent = n.p !== undefined ? out.get(n.p) : undefined
    out.set(n.id, parent ? { ...own, x: own.x + parent.x, y: own.y + parent.y } : { ...own, x: 0, y: 0 })
  }
  return out
}

/** The boxes of every `[data-id]` element under `root`, relative to the root's top-left, in board units (divided by `scale`: the CSS zoom of the view). */
export function measureBoxes(root: Element, scale = 1): Map<string, Box> {
  const out = new Map<string, Box>()
  const origin = root.getBoundingClientRect()
  root.querySelectorAll("[data-id]").forEach((el) => {
    const r = el.getBoundingClientRect()
    out.set((el as HTMLElement).dataset.id!, { x: (r.left - origin.left) / scale, y: (r.top - origin.top) / scale, w: r.width / scale, h: r.height / scale })
  })
  const id = (root as HTMLElement).dataset?.id
  if (id) out.set(id, { x: 0, y: 0, w: origin.width / scale, h: origin.height / scale })
  return out
}

/** The topmost node under a board point: the last in line order that is visible and unlocked (a child is above its parent). */
export function hitTest(board: Board, boxes: Map<string, Box>, p: Point): CanvasNode | null {
  for (let i = board.nodes.length - 1; i >= 0; i--) {
    const n = board.nodes[i]!
    if (n.visible === false || n.locked) continue
    const b = boxes.get(n.id)
    if (b && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) return n
  }
  return null
}

// ---- rotation: a node turns about its own top-left corner; `rotation` is degrees, counter-clockwise (Figma) ----
/** A vector turned by `deg` clockwise on the screen (y down). */
export const rotateVec = (v: Point, deg: number): Point => {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a)
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c }
}
/** A pointer's screen delta as a delta in the local axes of a node whose ancestors (and itself) turn `rotationCcw` degrees in total. */
export const localDelta = (screenDx: number, screenDy: number, zoom: number, rotationCcw = 0): Point => rotateVec({ x: screenDx / zoom, y: screenDy / zoom }, rotationCcw)
/** The new x/y (in the parent's space) and w/h of a node resized by `handle` with a pointer delta in SCREEN pixels; rotation is respected (the opposite corner stays put). */
export function resizeRotated(node: { x: number; y: number; w: number; h: number; rotation?: number }, handle: Handle, screenDx: number, screenDy: number, zoom: number, o: ResizeOptions = {}): Box {
  const rot = node.rotation ?? 0
  const d = localDelta(screenDx, screenDy, zoom, rot)
  const local = resizeBox({ x: 0, y: 0, w: node.w, h: node.h }, handle, d.x, d.y, o)
  const shift = rotateVec({ x: local.x, y: local.y }, -rot)
  return { x: node.x + shift.x, y: node.y + shift.y, w: local.w, h: local.h }
}

/** The linear map from a node's PARENT space to the board: the product of its ancestors' own transforms, outermost first. */
export function ancestorLin(chain: ReadonlyArray<{ rotation?: number; flip?: Flip }>): Lin {
  let m: Lin = IDENTITY
  for (const n of chain) m = mulLin(m, linOf(n))
  return m
}
/** A delta measured on the board (the pointer's, divided by the zoom) as a delta in the space of a node whose ancestors turn or flip as `parentLin` says. */
export const parentSpaceDelta = (parentLin: Lin, dx: number, dy: number): Point => applyLin(invLin(parentLin), { x: dx, y: dy })

// ---- handles ----
export const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const
export type Handle = (typeof HANDLES)[number]

export function handlePoints(b: Box): Record<Handle, Point> {
  const mx = b.x + b.w / 2, my = b.y + b.h / 2, r = b.x + b.w, bt = b.y + b.h
  return { nw: { x: b.x, y: b.y }, n: { x: mx, y: b.y }, ne: { x: r, y: b.y }, e: { x: r, y: my }, se: { x: r, y: bt }, s: { x: mx, y: bt }, sw: { x: b.x, y: bt }, w: { x: b.x, y: my } }
}

/** The handle within `tolerance` SCREEN pixels of a frame point (corners win over edges), or null. */
export function hitHandle(b: Box, p: Point, zoom: number, tolerance = 8): Handle | null {
  const tol = tolerance / zoom
  let best: { h: Handle; d: number } | null = null
  const pts = handlePoints(b)
  for (const h of HANDLES) {
    const d = Math.max(Math.abs(pts[h].x - p.x), Math.abs(pts[h].y - p.y))
    if (d <= tol && (!best || d < best.d)) best = { h, d }
  }
  return best?.h ?? null
}

export interface ResizeOptions { min?: number; keepRatio?: boolean; fromCenter?: boolean }

/** The box after dragging `handle` by (dx, dy) in frame units. Opposite edges stay put (or mirror with `fromCenter`). */
export function resizeBox(b: Box, handle: Handle, dx: number, dy: number, o: ResizeOptions = {}): Box {
  const min = o.min ?? 1
  const hasW = handle.includes("w"), hasE = handle.includes("e"), hasN = handle.includes("n"), hasS = handle.includes("s")
  let l = b.x, t = b.y, r = b.x + b.w, bt = b.y + b.h
  if (hasW) { l += dx; if (o.fromCenter) r -= dx }
  if (hasE) { r += dx; if (o.fromCenter) l -= dx }
  if (hasN) { t += dy; if (o.fromCenter) bt -= dy }
  if (hasS) { bt += dy; if (o.fromCenter) t -= dy }
  if (o.keepRatio && (hasW || hasE) && (hasN || hasS) && b.w > 0 && b.h > 0) {
    const scale = Math.max((r - l) / b.w, (bt - t) / b.h)
    const w = b.w * scale, h = b.h * scale
    if (o.fromCenter) { const cx = b.x + b.w / 2, cy = b.y + b.h / 2; l = cx - w / 2; r = cx + w / 2; t = cy - h / 2; bt = cy + h / 2 }
    else { if (hasW) l = r - w; else r = l + w; if (hasN) t = bt - h; else bt = t + h }
  }
  if (r - l < min) { if (hasW && !hasE) l = r - min; else if (hasE && !hasW) r = l + min; else { const c = (l + r) / 2; l = c - min / 2; r = c + min / 2 } }
  if (bt - t < min) { if (hasN && !hasS) t = bt - min; else if (hasS && !hasN) bt = t + min; else { const c = (t + bt) / 2; t = c - min / 2; bt = c + min / 2 } }
  return { x: l, y: t, w: r - l, h: bt - t }
}

export const moveBox = (b: Box, dx: number, dy: number): Box => ({ ...b, x: b.x + dx, y: b.y + dy })
export const roundBox = (b: Box): Box => ({ x: Math.round(b.x), y: Math.round(b.y), w: Math.max(1, Math.round(b.w)), h: Math.max(1, Math.round(b.h)) })

// ---- snapping ----
export interface Guide { axis: "x" | "y"; at: number; from: number; to: number }
export interface SnapOptions {
  /** Pull distance in SCREEN pixels. */
  threshold?: number
  /** Round to this step when nothing else pulls (0 = off). */
  grid?: number
  /** Cmd held: no snapping at all. */
  disabled?: boolean
}
const THRESHOLD = 6

const lines = (b: Box, axis: "x" | "y"): number[] => (axis === "x" ? [b.x, b.x + b.w / 2, b.x + b.w] : [b.y, b.y + b.h / 2, b.y + b.h])

function bestPull(mine: number[], theirs: number[], reach: number): { delta: number; at: number } | null {
  let best: { delta: number; at: number } | null = null
  for (const m of mine) for (const t of theirs) {
    const d = t - m
    if (Math.abs(d) <= reach && (!best || Math.abs(d) < Math.abs(best.delta))) best = { delta: d, at: t }
  }
  return best
}

function guidesFor(b: Box, targets: Box[], pullX: { at: number } | null, pullY: { at: number } | null): Guide[] {
  const out: Guide[] = []
  const all = [b, ...targets]
  if (pullX) {
    const hit = all.filter((o) => lines(o, "x").some((v) => Math.abs(v - pullX.at) < 0.01))
    out.push({ axis: "x", at: pullX.at, from: Math.min(...hit.map((o) => o.y)), to: Math.max(...hit.map((o) => o.y + o.h)) })
  }
  if (pullY) {
    const hit = all.filter((o) => lines(o, "y").some((v) => Math.abs(v - pullY.at) < 0.01))
    out.push({ axis: "y", at: pullY.at, from: Math.min(...hit.map((o) => o.x)), to: Math.max(...hit.map((o) => o.x + o.w)) })
  }
  return out
}

/** Snap a moving box (already at its dragged position) to the frame's edges and centre, to the other elements' edges and centres, then to the grid. */
export function snapMove(b: Box, frame: Box, others: Box[], zoom: number, o: SnapOptions = {}): { box: Box; guides: Guide[] } {
  if (o.disabled) return { box: b, guides: [] }
  const reach = (o.threshold ?? THRESHOLD) / zoom
  const targets = [frame, ...others]
  const px = bestPull(lines(b, "x"), targets.flatMap((t) => lines(t, "x")), reach)
  const py = bestPull(lines(b, "y"), targets.flatMap((t) => lines(t, "y")), reach)
  let x = b.x + (px?.delta ?? 0), y = b.y + (py?.delta ?? 0)
  if (!px && o.grid) x = Math.round(x / o.grid) * o.grid
  if (!py && o.grid) y = Math.round(y / o.grid) * o.grid
  const box = { ...b, x, y }
  return { box, guides: guidesFor(box, targets, px, py) }
}

/** Snap only the edges a resize is moving (the opposite edges stay where they were). */
export function snapResize(b: Box, handle: Handle, frame: Box, others: Box[], zoom: number, o: SnapOptions = {}): { box: Box; guides: Guide[] } {
  if (o.disabled) return { box: b, guides: [] }
  const reach = (o.threshold ?? THRESHOLD) / zoom
  const targets = [frame, ...others]
  const tx = targets.flatMap((t) => lines(t, "x")), ty = targets.flatMap((t) => lines(t, "y"))
  let { x, y, w, h } = b
  let pullX: { at: number } | null = null, pullY: { at: number } | null = null
  if (handle.includes("w")) { const p = bestPull([x], tx, reach); if (p) { x += p.delta; w -= p.delta; pullX = p } }
  else if (handle.includes("e")) { const p = bestPull([x + w], tx, reach); if (p) { w += p.delta; pullX = p } }
  if (handle.includes("n")) { const p = bestPull([y], ty, reach); if (p) { y += p.delta; h -= p.delta; pullY = p } }
  else if (handle.includes("s")) { const p = bestPull([y + h], ty, reach); if (p) { h += p.delta; pullY = p } }
  if (!pullX && o.grid && (handle.includes("w") || handle.includes("e"))) {
    if (handle.includes("w")) { const nx = Math.round(x / o.grid) * o.grid; w -= nx - x; x = nx } else w = Math.round((x + w) / o.grid) * o.grid - x
  }
  if (!pullY && o.grid && (handle.includes("n") || handle.includes("s"))) {
    if (handle.includes("n")) { const ny = Math.round(y / o.grid) * o.grid; h -= ny - y; y = ny } else h = Math.round((y + h) / o.grid) * o.grid - y
  }
  const box = { x, y, w: Math.max(1, w), h: Math.max(1, h) }
  return { box, guides: guidesFor(box, targets, pullX, pullY) }
}

/** One whole gesture: from the box at pointer-down and the pointer's SCREEN delta to the box to show, snapped. */
export function dragGesture(start: Box, mode: "move" | Handle, screenDx: number, screenDy: number, view: Pick<View, "zoom">, frame: Box, others: Box[], o: SnapOptions & ResizeOptions = {}): { box: Box; guides: Guide[] } {
  const dx = screenDx / view.zoom, dy = screenDy / view.zoom
  if (mode === "move") return snapMove(moveBox(start, dx, dy), frame, others, view.zoom, o)
  const resized = resizeBox(start, mode, dx, dy, o)
  return o.keepRatio || o.fromCenter ? { box: resized, guides: [] } : snapResize(resized, mode, frame, others, view.zoom, o)
}
