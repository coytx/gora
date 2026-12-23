import "@xyflow/react/dist/style.css"
import "./depth.css"
import { useContext, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type CSSProperties, type MutableRefObject, type ReactNode, type RefObject } from "react"
import { CanvasLeftContext } from "../structure-chrome"
import { Background, Handle, Position, ReactFlow, ReactFlowProvider, ViewportPortal, useReactFlow, useStore, useStoreApi, type Node, type NodeProps } from "@xyflow/react"
import { Maximize2, Minus, Plus } from "../../../icons/gora"
import { useT } from "../../../lib/i18n"
import { degradeTier, easeToward, motionTier, parallaxOffset, shiftPolyline, TIER_STRENGTH, type MotionTier } from "./depth"
import type { Pt, Rect } from "./layout"

/** One laid-out node (the drawing's primitive: the neutral model's `CanvasNode` is what a layer hands to `CanvasView`): `rect` is relative to `parent` (a compound node) when there is one. */
export interface PlacedNode {
  id: string
  type: string
  rect: Rect
  parent?: string
  data: Record<string, unknown>
  /** Depth plane of the node (the map): names its shadow, `shift` is how far it travels with the pointer, in screen px. */
  plane?: string
  shift?: number
  /** A picked card: a little closer than its plane. */
  lift?: boolean
  /** Stacking inside one nesting level: nearer planes over farther ones. */
  z?: number
}
export interface PlacedEdge {
  id: string
  points: Pt[]
  /** `text` may hold a line break (see labelBox): a long label stands in two lines. */
  label?: { text: string; rect: Rect }
  dashed?: boolean
  amber?: boolean
  dim?: boolean
  /** A line of the card that is looked at: drawn firmer than the rest. */
  strong?: boolean
  /** A line of the path that is highlighted (a journey): the brand blue. */
  accent?: boolean
  /** A line that must not take the eye (a link that is only planned): paler than the rest, still readable. */
  quiet?: boolean
  /** Small text at the ends (cardinality 1 / N). */
  fromMark?: string
  toMark?: string
  /** Plane shifts of the two ends: each end of the line follows its own card. */
  fromShift?: number
  toShift?: number
}

/** Moves the drawn edges to a parallax offset (`unit` is the offset of a plane whose shift is 1, in canvas px). */
type EdgeApplier = (unit: Pt) => void

const noop = () => undefined
// (one object for all renders: the library compares its props by identity)
const NO_EDGES: never[] = []
const PRO_OPTIONS = { hideAttribution: true }
const hiddenHandle = "!h-1 !w-1 !border-0 !bg-transparent !opacity-0"

/** Wraps a node renderer with the invisible handles the canvas needs and the exact size the layout computed. */
export function framed<P extends Record<string, unknown>>(Inner: ComponentType<{ data: P; w: number; h: number }>) {
  return memo(function Framed({ data, width, height }: NodeProps<Node<P>> & { width?: number; height?: number }) {
    const size = data as P & { __w?: number; __h?: number; __plane?: string; __shift?: number; __lift?: boolean }
    const w = size.__w ?? width ?? 0
    const h = size.__h ?? height ?? 0
    // The plane wrapper is what the parallax moves; the shadow of the plane reaches the card through a CSS variable
    const style = (size.__plane ? { width: w, height: h, "--plane-shift": size.__shift ?? 0 } : { width: w, height: h }) as CSSProperties
    return (
      <div className={size.__plane ? "gora-plane" : undefined} data-plane={size.__plane} data-lift={size.__lift ? "true" : undefined} style={style}>
        <Handle type="target" position={Position.Left} className={hiddenHandle} />
        <Inner data={data} w={w} h={h} />
        <Handle type="source" position={Position.Right} className={hiddenHandle} />
      </div>
    )
  })
}

/** Polyline whose corners are rounded off wide, so a routed line reads as one smooth curve; the last segment gets the arrow head. */
const CORNER = 26
function pathOf(points: Pt[]): string {
  let d = ""
  points.forEach((p, i) => {
    const a = points[i - 1]
    const c = points[i + 1]
    if (!a) { d = `M${p.x.toFixed(1)} ${p.y.toFixed(1)}`; return }
    const before = Math.hypot(p.x - a.x, p.y - a.y)
    const after = c ? Math.hypot(c.x - p.x, c.y - p.y) : 0
    const r = Math.min(CORNER, before / 2, after / 2)
    if (!c || r < 0.5) { d += ` L${p.x.toFixed(1)} ${p.y.toFixed(1)}`; return }
    d += ` L${(p.x + ((a.x - p.x) * r) / before).toFixed(1)} ${(p.y + ((a.y - p.y) * r) / before).toFixed(1)} Q${p.x.toFixed(1)} ${p.y.toFixed(1)} ${(p.x + ((c.x - p.x) * r) / after).toFixed(1)} ${(p.y + ((c.y - p.y) * r) / after).toFixed(1)}`
  })
  return d
}
function arrow(points: Pt[]): string | null {
  if (points.length < 2) return null
  const b = points[points.length - 1]!
  let a = points[points.length - 2]!
  for (let i = points.length - 2; i >= 0 && Math.hypot(b.x - a.x, b.y - a.y) < 0.5; i--) a = points[i]!
  const ang = Math.atan2(b.y - a.y, b.x - a.x)
  const size = 8
  const l = { x: b.x - size * Math.cos(ang - 0.4), y: b.y - size * Math.sin(ang - 0.4) }
  const r = { x: b.x - size * Math.cos(ang + 0.4), y: b.y - size * Math.sin(ang + 0.4) }
  return `M${l.x.toFixed(1)} ${l.y.toFixed(1)} L${b.x.toFixed(1)} ${b.y.toFixed(1)} L${r.x.toFixed(1)} ${r.y.toFixed(1)} Z`
}
function markAt(points: Pt[], atStart: boolean): Pt {
  const p = atStart ? points[0]! : points[points.length - 1]!
  const q = atStart ? (points[1] ?? p) : (points[points.length - 2] ?? p)
  // 12 px along the edge from the end, 7 px off to the side
  const dx = q.x - p.x
  const dy = q.y - p.y
  const len = Math.hypot(dx, dy) || 1
  return { x: p.x + (dx / len) * 13 - (dy / len) * 8, y: p.y + (dy / len) * 13 + (dx / len) * 8 }
}

function Edges({ edges, applier }: { edges: PlacedEdge[]; applier?: MutableRefObject<EdgeApplier | null> }) {
  const svg = useRef<SVGSVGElement>(null)
  const unit = useRef<Pt>({ x: 0, y: 0 })
  const moved = useRef(false)
  // React draws the edges at rest; the parallax rewrites the paths in place, every frame it moves and after every render
  useLayoutEffect(() => {
    if (!applier) return
    const root = svg.current
    const parts = edges.map((e) => {
      if (!root || !(e.fromShift || e.toShift)) return null
      const g = root.querySelector(`[data-edge="${CSS.escape(e.id)}"]`)
      return g ? { e, line: g.querySelector('[data-part="line"]'), head: g.querySelector('[data-part="head"]'), label: g.querySelector('[data-part="label"]') } : null
    })
    const apply: EdgeApplier = (next) => {
      unit.current = next
      const rest = next.x === 0 && next.y === 0
      if (rest && !moved.current) return
      for (const part of parts) {
        if (!part) continue
        const { e } = part
        const points = rest ? e.points : shiftPolyline(e.points, e.fromShift ?? 0, e.toShift ?? 0, next)
        part.line?.setAttribute("d", pathOf(points))
        const head = arrow(points)
        if (head) part.head?.setAttribute("d", head)
        // The label rides in the middle of the line
        const mid = ((e.fromShift ?? 0) + (e.toShift ?? 0)) / 2
        part.label?.setAttribute("transform", `translate(${(next.x * mid).toFixed(2)} ${(next.y * mid).toFixed(2)})`)
      }
      moved.current = !rest
    }
    applier.current = apply
    // A render put the paths back to rest: move them again
    if (unit.current.x !== 0 || unit.current.y !== 0) moved.current = true
    apply(unit.current)
    return () => { if (applier.current === apply) applier.current = null }
  }, [edges, applier])
  return (
    <svg ref={svg} className="pointer-events-none absolute left-0 top-0 overflow-visible" width={1} height={1} data-testid="structure-graph-edges">
      {edges.map((e) => {
        const head = arrow(e.points)
        const color = e.accent ? "#0034FF" : e.amber ? "rgb(245 158 11)" : e.strong ? "hsl(var(--foreground))" : "hsl(var(--muted-foreground))"
        return (
          <g key={e.id} opacity={e.dim ? 0.2 : e.quiet ? 0.5 : 1} data-testid="structure-graph-edge" data-edge={e.id} data-from-shift={e.fromShift} data-to-shift={e.toShift}>
            <path data-part="line" d={pathOf(e.points)} fill="none" stroke={color} strokeOpacity={e.strong ? 0.9 : 0.6} strokeWidth={e.strong ? 1.5 : 1.25} strokeDasharray={e.dashed ? "1.5 5" : undefined} strokeLinecap={e.dashed ? "round" : undefined} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            {head ? <path data-part="head" d={head} fill={color} fillOpacity={0.8} stroke={color} strokeOpacity={0.8} strokeWidth={1} strokeLinejoin="round" vectorEffect="non-scaling-stroke" /> : null}
            {e.fromMark ? <text className="gora-lod-aux" {...markAt(e.points, true)} fontSize={10} textAnchor="middle" dominantBaseline="middle" fill="hsl(var(--muted-foreground))">{e.fromMark}</text> : null}
            {e.toMark ? <text className="gora-lod-aux" {...markAt(e.points, false)} fontSize={10} textAnchor="middle" dominantBaseline="middle" fill="hsl(var(--muted-foreground))">{e.toMark}</text> : null}
            {e.label ? (
              <g data-part="label" className="gora-lod-aux">
                <rect x={e.label.rect.x} y={e.label.rect.y} width={e.label.rect.w} height={e.label.rect.h} rx={Math.min(e.label.rect.h / 2, 12)} fill="hsl(var(--background))" stroke="hsl(var(--foreground) / 0.22)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                {e.label.text.split("\n").map((line, i, all) => (
                  <text key={i} x={e.label!.rect.x + e.label!.rect.w / 2} y={e.label!.rect.y + e.label!.rect.h / 2 + (i - (all.length - 1) / 2) * 14} fontSize={11} textAnchor="middle" style={{ textAnchor: "middle" }} dominantBaseline="central" fill="hsl(var(--foreground) / 0.75)">{line}</text>
                ))}
              </g>
            ) : null}
          </g>
        )
      })}
    </svg>
  )
}

const FIT_PAD = 16
/**
 * The whole drawing is shown down to this scale. Below it the drawing is panned, not shrunk: with READABLE the
 * smallest label (a group header, 12 px) stays at 11 px on screen from here up.
 */
export const MIN_FIT_ZOOM = 0.5
/** Nothing is zoomed out further than this: the titles (enlarged, see ZoomDetail) still read there. */
export const MIN_ZOOM = 0.3
/** The strip at the top of a panel where its controls stand (zoom on the left, the view's buttons on the right): the drawing is fitted under it. */
export const CONTROLS_STRIP = 40
/** Titles are kept at about this share of their size on screen while the map is zoomed out. */
const READABLE = 0.92
const MAX_DETAIL = READABLE / MIN_FIT_ZOOM
/** Titles grow in steps of this: a new size for every frame of a zoom would lay out every card again and again. */
const DETAIL_STEP = 0.12
/** From this many cards on only those in view are in the page. */
const CULL_FROM = 150
/** Below this scale the small print (second lines, counts, line labels) could not be read: it is not drawn. */
export const FAR_ZOOM = 0.6

/** The box of everything drawn: the top-level nodes (members sit inside them), the lines and their labels. */
function drawnBounds(nodes: readonly PlacedNode[], edges: readonly PlacedEdge[]): Rect | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  const add = (x: number, y: number) => { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
  for (const n of nodes) if (n.parent === undefined) { add(n.rect.x, n.rect.y); add(n.rect.x + n.rect.w, n.rect.y + n.rect.h) }
  if (x0 === Infinity) return null
  for (const e of edges) {
    for (const p of e.points) add(p.x, p.y)
    if (e.label) { add(e.label.rect.x, e.label.rect.y); add(e.label.rect.x + e.label.rect.w, e.label.rect.y + e.label.rect.h) }
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/**
 * Where the view starts for a drawing in a panel: the whole of it, in the middle, at no more than full size; a
 * drawing that would need less than `minZoom` starts at that scale from its top left corner (where the reading
 * starts) and is panned, instead of being shrunk until nothing reads.
 */
export function fitViewport(bounds: Rect, width: number, height: number, minZoom = MIN_FIT_ZOOM, top = 0, left = 0): { x: number; y: number; zoom: number } {
  // `top`: a strip of controls the drawing is kept clear of; `left`: what floats over its left edge
  const room = Math.max(height - top, 1)
  const across = Math.max(width - left, 1)
  const natural = Math.min((across - FIT_PAD * 2) / Math.max(bounds.w, 1), (room - FIT_PAD * 2) / Math.max(bounds.h, 1))
  const zoom = Math.min(1, Math.max(minZoom, natural))
  const place = (size: number, content: number, origin: number) => (content * zoom + FIT_PAD * 2 <= size ? (size - content * zoom) / 2 : FIT_PAD) - origin * zoom
  return { x: left + place(across, bounds.w, bounds.x), y: top + place(room, bounds.h, bounds.y), zoom }
}

/** Fits the drawing to the view (see fitViewport). The canvas library's own fit is not used: it knows nothing of the lines. */
function useFit(bounds: Rect | null, minZoom?: number, top = 0) {
  const { setViewport } = useReactFlow()
  const wrapper = useStore((st) => st.domNode)
  const ready = useStore((st) => !!st.panZoom)
  const left = useContext(CanvasLeftContext)
  const box = useRef(bounds)
  box.current = bounds
  return useCallback((duration = 0): boolean => {
    const width = wrapper?.clientWidth ?? 0
    const height = wrapper?.clientHeight ?? 0
    if (!ready || !box.current || width <= 0 || height <= 0) return false
    void setViewport(fitViewport(box.current, width, height, minZoom, top, left), { duration })
    return true
  }, [wrapper, ready, minZoom, top, left, setViewport])
}

/** Where every node stands on the canvas (a member's box is relative to its container). */
function absolutePlaces(nodes: readonly PlacedNode[]): Map<string, Pt> {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const out = new Map<string, Pt>()
  const at = (n: PlacedNode, depth = 0): Pt => {
    const known = out.get(n.id)
    if (known) return known
    const parent = n.parent !== undefined && depth < 8 ? byId.get(n.parent) : undefined
    const base = parent ? at(parent, depth + 1) : { x: 0, y: 0 }
    const p = { x: base.x + n.rect.x, y: base.y + n.rect.y }
    out.set(n.id, p)
    return p
  }
  for (const n of nodes) at(n)
  return out
}

/**
 * Keeps the view. A new drawing (`signature`) is fitted before the paint, so it never shows at a scale or a place it
 * was not meant for; the panel changing its size fits it again. A drawing that only moved (a group was opened, a
 * table shows its fields) is not fitted again: the view is shifted so that `anchor`, the card that was clicked, stays
 * where it was under the pointer.
 */
function ViewKeeper({ signature, nodes, bounds, minZoom, top, anchor }: { signature: string; nodes: readonly PlacedNode[]; bounds: Rect | null; minZoom?: number; top?: number; anchor?: string | null }) {
  const fit = useFit(bounds, minZoom, top)
  const left = useContext(CanvasLeftContext)
  const store = useStoreApi()
  const { setViewport } = useReactFlow()
  const wrapper = useStore((st) => st.domNode)
  useEffect(() => {
    if (!wrapper || typeof ResizeObserver === "undefined") return
    let timer: ReturnType<typeof setTimeout> | undefined
    let first = true
    const observer = new ResizeObserver(() => {
      if (first) { first = false; return }
      clearTimeout(timer)
      timer = setTimeout(() => fit(0), 120)
    })
    observer.observe(wrapper)
    return () => { observer.disconnect(); clearTimeout(timer) }
  }, [wrapper, fit])
  const places = useMemo(() => absolutePlaces(nodes), [nodes])
  const fitted = useRef<string | null>(null)
  const before = useRef<Map<string, Pt>>(new Map())
  useLayoutEffect(() => {
    // nothing is drawn (the layout is on its way): what was there is remembered
    if (!bounds) return
    if (fitted.current !== signature) {
      if (fit(0)) fitted.current = signature
    } else if (anchor) {
      const was = before.current.get(anchor)
      const now = places.get(anchor)
      if (was && now && (Math.abs(was.x - now.x) > 0.5 || Math.abs(was.y - now.y) > 0.5)) {
        const [x, y, zoom] = store.getState().transform
        const width = wrapper?.clientWidth ?? 0
        const height = wrapper?.clientHeight ?? 0
        // ...as far as the drawing still fills the panel: no empty margin on one side while it is cut on the other
        const settle = (at: number, size: number, origin: number, from: number, to: number): number => {
          if (to <= from) return at
          const content = size * zoom
          if (content + FIT_PAD * 2 <= to - from) return from + (to - from - content) / 2 - origin * zoom
          return Math.min(from + FIT_PAD - origin * zoom, Math.max(to - FIT_PAD - content - origin * zoom, at))
        }
        void setViewport({ x: settle(x + (was.x - now.x) * zoom, bounds.w, bounds.x, left, width), y: settle(y + (was.y - now.y) * zoom, bounds.h, bounds.y, top ?? 0, height), zoom })
      }
    }
    before.current = places
  }, [signature, places, bounds, anchor, fit, store, setViewport, wrapper, top, left])
  return null
}

/**
 * Detail by scale. Zoomed out, a card keeps its title readable: the canvas root carries `--lod`, the factor the
 * titles grow by (1 at a readable scale), and `data-lod="far"` once the small print could not be read any more, which
 * drops second lines, counts, icons and line labels. Written straight to the DOM: zooming renders nothing.
 */
function ZoomDetail({ root }: { root: RefObject<HTMLDivElement | null> }) {
  const store = useStoreApi()
  useEffect(() => {
    const el = root.current
    if (!el) return
    let last = -1
    let detailed = ""
    const apply = (zoom: number) => {
      if (zoom === last) return
      last = zoom
      const detail = Math.min(MAX_DETAIL, Math.max(1, READABLE / Math.max(zoom, 0.05)))
      const next = Math.min(MAX_DETAIL, 1 + Math.ceil((detail - 1) / DETAIL_STEP - 1e-6) * DETAIL_STEP).toFixed(3)
      const far = zoom < FAR_ZOOM ? "far" : "near"
      if (next !== detailed) el.style.setProperty("--lod", (detailed = next))
      if (el.dataset.lod !== far) el.dataset.lod = far
    }
    apply(store.getState().transform[2])
    return store.subscribe((state) => apply(state.transform[2]))
  }, [root, store])
  return null
}

function ZoomButtons({ bounds, minZoom, top }: { bounds: Rect | null; minZoom?: number; top?: number }) {
  const t = useT()
  const { zoomIn, zoomOut } = useReactFlow()
  const fit = useFit(bounds, minZoom, top)
  const btn = "flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
  // In the strip at the top, like the buttons of the view on the right: never over the fitted drawing
  return (
    <div className="absolute left-[var(--canvas-corner,8px)] top-2 z-10 flex gap-0.5 rounded-md bg-muted p-0.5" data-testid="structure-zoom">
      <button type="button" className={btn} title={t("structure.map.zoomIn")} aria-label={t("structure.map.zoomIn")} onClick={() => void zoomIn()}><Plus className="h-3.5 w-3.5" /></button>
      <button type="button" className={btn} title={t("structure.map.zoomOut")} aria-label={t("structure.map.zoomOut")} onClick={() => void zoomOut()}><Minus className="h-3.5 w-3.5" /></button>
      <button type="button" className={btn} title={t("structure.map.fit")} aria-label={t("structure.map.fit")} onClick={() => fit(200)}><Maximize2 className="h-3.5 w-3.5" /></button>
    </div>
  )
}

/**
 * The size of a panel in px (in steps of 16, so a pixel of jitter lays nothing out again); null until it is measured.
 * It follows the panel: a dock panel made full-size lays the drawing out again.
 */
export function usePanelSize(ref: RefObject<HTMLElement | null>): { w: number; h: number } | null {
  const left = useContext(CanvasLeftContext)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    const read = () => {
      const w = Math.round(Math.max(0, (el?.clientWidth ?? 0) - left) / 16) * 16
      const h = Math.round((el?.clientHeight ?? 0) / 16) * 16
      // (a panel that cannot be measured, like in a test, counts as a usual one)
      const next = w > 0 && h > 0 ? { w, h } : { w: 960, h: 640 }
      setSize((prev) => (prev && prev.w === next.w && prev.h === next.h ? prev : next))
    }
    read()
    if (!el || typeof ResizeObserver === "undefined") return
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(read, 150) })
    observer.observe(el)
    return () => { observer.disconnect(); clearTimeout(timer) }
  }, [ref, left])
  return size
}
/** Width / height of a panel for the layout to wrap toward: 0.5 … 3, in steps of a tenth. */
export const aspectOf = (size: { w: number; h: number }): number => Math.round(Math.min(3, Math.max(0.5, size.w / size.h)) * 10) / 10

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)"
function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(REDUCED_MOTION).matches)
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return
    const query = window.matchMedia(REDUCED_MOTION)
    const sync = () => setReduced(query.matches)
    sync()
    query.addEventListener?.("change", sync)
    return () => query.removeEventListener?.("change", sync)
  }, [])
  return reduced
}

/** A pan of this many px per frame counts as a full pointer deflection. */
const PAN_FULL = 24
const unitClamp = (v: number) => Math.min(1, Math.max(-1, v))

/**
 * Drives the parallax. The pointer over the map (normalised to -1..1 from its middle) is eased frame by frame; a pan
 * adds a push in its own direction, so near planes run ahead of far ones while the map is dragged. One pair of CSS
 * variables on the canvas root moves every plane on the compositor; the edges are rewritten through `applier`. The
 * loop sleeps when nothing moves. Crowded maps and slow frames get less motion or none; reduced motion gets none.
 */
function ParallaxDriver({ root, on, count, applier }: { root: RefObject<HTMLDivElement | null>; on: boolean; count: number; applier: MutableRefObject<EdgeApplier | null> }) {
  const store = useStoreApi()
  const reduced = useReducedMotion()
  const crowd = motionTier(count)
  useEffect(() => {
    const el = root.current
    if (!el) return
    const write = (unit: Pt) => {
      el.style.setProperty("--depth-x", `${unit.x.toFixed(3)}px`)
      el.style.setProperty("--depth-y", `${unit.y.toFixed(3)}px`)
      applier.current?.(unit)
    }
    let tier: MotionTier = on && !reduced ? crowd : "still"
    el.dataset.depthMotion = tier
    if (tier === "still") { write({ x: 0, y: 0 }); return }
    let pointer: Pt = { x: 0, y: 0 }
    let current: Pt = { x: 0, y: 0 }
    let raf = 0
    let last = 0
    let view: readonly [number, number, number] | null = null
    let average = 16
    let frames = 0
    let odd = false
    const tick = (now: number) => {
      raf = 0
      const dt = last ? Math.min(now - last, 64) : 16
      last = now
      const [tx, ty, zoom] = store.getState().transform
      // A zoom moves the origin too; only a plain pan pushes the planes
      const push = view && view[2] === zoom ? { x: (tx - view[0]) / PAN_FULL, y: (ty - view[1]) / PAN_FULL } : { x: 0, y: 0 }
      view = [tx, ty, zoom]
      const goal = { x: unitClamp(pointer.x - push.x), y: unitClamp(pointer.y - push.y) }
      current = easeToward(current, goal, dt)
      odd = !odd
      // The lighter tier redraws every other frame
      if (tier === "full" || odd) write(parallaxOffset(current, 1, { enabled: true, reducedMotion: false, strength: TIER_STRENGTH[tier], zoom }))
      average += (dt - average) * 0.1
      frames += 1
      if (frames >= 30) {
        const next = degradeTier(tier, average)
        if (next !== tier) {
          tier = next
          el.dataset.depthMotion = tier
          frames = 0
          average = 16
          if (tier === "still") { write({ x: 0, y: 0 }); return }
        }
      }
      if (Math.abs(goal.x - current.x) > 0.002 || Math.abs(goal.y - current.y) > 0.002 || push.x !== 0 || push.y !== 0) raf = requestAnimationFrame(tick)
      else last = 0
    }
    const wake = () => { if (!raf && tier !== "still") raf = requestAnimationFrame(tick) }
    const onMove = (e: PointerEvent) => {
      // While a button is down the map is being dragged: the pan drives the planes, the pointer waits
      if (e.buttons === 0) {
        const box = el.getBoundingClientRect()
        if (box.width > 0 && box.height > 0) pointer = { x: ((e.clientX - box.left) / box.width) * 2 - 1, y: ((e.clientY - box.top) / box.height) * 2 - 1 }
      }
      wake()
    }
    const onLeave = () => { pointer = { x: 0, y: 0 }; wake() }
    el.addEventListener("pointermove", onMove)
    el.addEventListener("pointerleave", onLeave)
    const unsubscribe = store.subscribe((state, prev) => { if (state.transform !== prev.transform) wake() })
    return () => {
      el.removeEventListener("pointermove", onMove)
      el.removeEventListener("pointerleave", onLeave)
      unsubscribe()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [root, store, applier, on, reduced, crowd])
  return null
}

const plain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype
/** Equal by value, `depth` levels of plain objects down; anything else by identity. */
function sameValue(a: unknown, b: unknown, depth: number): boolean {
  if (Object.is(a, b)) return true
  if (depth === 0 || !plain(a) || !plain(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && sameValue(a[k], b[k], depth - 1))
}

/**
 * The library's nodes, each kept as the same object while nothing about it changed: a card is drawn again only for a change of its own.
 * (Every pass of the pointer over a card used to make all of them anew, and hundreds of cards were drawn again each time.)
 */
export function useStableNodes(next: readonly { placed: PlacedNode; zIndex: number }[]): Node[] {
  const kept = useRef(new Map<string, { placed: PlacedNode; zIndex: number; node: Node }>())
  return useMemo(() => {
    const now = new Map<string, { placed: PlacedNode; zIndex: number; node: Node }>()
    const out = next.map(({ placed: n, zIndex }) => {
      const old = kept.current.get(n.id)
      // rect and data one level down, the card's own model (`data.node`, `data.group`) two
      const entry = old && old.zIndex === zIndex && sameValue(old.placed, n, 3) ? old : {
        placed: n,
        zIndex,
        node: {
          id: n.id,
          type: n.type,
          position: { x: n.rect.x, y: n.rect.y },
          parentId: n.parent,
          data: { ...n.data, __w: n.rect.w, __h: n.rect.h, __plane: n.plane, __shift: n.shift, __lift: n.lift },
          width: n.rect.w,
          height: n.rect.h,
          draggable: false,
          connectable: false,
          selectable: false,
          zIndex,
        } satisfies Node,
      }
      now.set(n.id, entry)
      return entry.node
    })
    kept.current = now
    return out
  }, [next])
}

/**
 * The shared canvas of the map and the data view: pan and zoom from React Flow, nodes laid out by structure-layout,
 * edges drawn by us as polylines through the routed points. Read-only; clicking the background reports it.
 */
export function GraphCanvas({
  nodes,
  edges,
  nodeTypes,
  signature,
  minFitZoom,
  anchor,
  onBackground,
  depth,
  children,
}: {
  nodes: PlacedNode[]
  edges: PlacedEdge[]
  nodeTypes: Record<string, ComponentType<NodeProps<Node<never>>>>
  /** Changes whenever the layout does: the view fits again. */
  signature: string
  /** Fit-to-view does not shrink below this scale (MIN_FIT_ZOOM when not given); the content is panned instead. */
  minFitZoom?: number
  /** The card that was clicked last: when the drawing moves without being a new one, it stays where it was on screen. */
  anchor?: string | null
  onBackground?: () => void
  /** Planes, parallax and shadows (the map). `on` is the owner's toggle; `focus` deepens the dimming around a picked node. */
  depth?: { on: boolean; focus?: "pinned" | null }
  children?: ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const applier = useRef<EdgeApplier | null>(null)
  const bounds = useMemo(() => drawnBounds(nodes, edges), [nodes, edges])
  // Containers before their members, however deep they nest: a parent must come first
  const ordered = useMemo(() => {
    const parentOf = new Map(nodes.map((n) => [n.id, n.parent]))
    const depthOf = (id: string): number => {
      let depth = 0
      for (let parent = parentOf.get(id); parent !== undefined && depth < 8; parent = parentOf.get(parent)) depth += 1
      return depth
    }
    return nodes
      .map((placed) => { const level = depthOf(placed.id); return { placed, level, zIndex: 1 + level * 10 + (placed.z ?? 0) } })
      .sort((a, b) => a.level - b.level)
  }, [nodes])
  const flowNodes = useStableNodes(ordered)
  // While the drawing is moved it is one layer and the cards do not answer the pointer; written straight to the DOM
  const resting = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onMoveStart = useCallback(() => { clearTimeout(resting.current); if (root.current) root.current.dataset.moving = "true" }, [])
  const onMoveEnd = useCallback(() => {
    clearTimeout(resting.current)
    // (a wheel ends its move between two notches)
    resting.current = setTimeout(() => { if (root.current) delete root.current.dataset.moving }, 160)
  }, [])
  useEffect(() => () => clearTimeout(resting.current), [])
  return (
    <ReactFlowProvider>
      <div ref={root} className={depth ? "gora-graph gora-depth relative h-full min-h-0 w-full overflow-hidden" : "gora-graph relative h-full min-h-0 w-full overflow-hidden"} data-depth={depth ? (depth.on ? "on" : "off") : undefined} data-depth-focus={depth?.on && depth.focus ? depth.focus : undefined} data-testid="structure-graph">
        <ReactFlow
          nodes={flowNodes}
          edges={NO_EDGES}
          onlyRenderVisibleElements={nodes.length >= CULL_FROM}
          onMoveStart={onMoveStart}
          onMoveEnd={onMoveEnd}
          nodeTypes={nodeTypes as never}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          minZoom={MIN_ZOOM}
          maxZoom={1.6}
          onPaneClick={onBackground}
          // React Flow turns pointer events off on nodes that are neither draggable nor clickable; the node bodies handle their own clicks
          onNodeClick={noop}
          proOptions={PRO_OPTIONS}
        >
          <ViewportPortal><Edges edges={edges} applier={depth ? applier : undefined} /></ViewportPortal>
          {depth ? <ParallaxDriver root={root} on={depth.on} count={nodes.length} applier={applier} /> : null}
          <ViewKeeper signature={signature} nodes={nodes} bounds={bounds} minZoom={minFitZoom} top={CONTROLS_STRIP} anchor={anchor} />
          <ZoomDetail root={root} />
          <Background gap={24} size={1} color="hsl(var(--foreground) / 0.09)" />
        </ReactFlow>
        <ZoomButtons bounds={bounds} minZoom={minFitZoom} top={CONTROLS_STRIP} />
        {children}
      </div>
    </ReactFlowProvider>
  )
}
