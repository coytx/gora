import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { planeRank, shiftOf, type MapPlane } from "./depth"
import { bundleEdges, focusClosure, focusStarts, gridSpecOf, isBusy, linesOf, type GraphEdgeLike, type GraphNodeLike } from "./graph"
import { GRID_COL_GAP, GRID_ROW_GAP, layoutGrid } from "./grid"
import { aspectOf, CONTROLS_STRIP, FAR_ZOOM, framed, GraphCanvas, usePanelSize, type PlacedEdge, type PlacedNode } from "./graph-canvas"
import { getCanvasKind, sizeOfKind, type GroupCardProps, type NodeCardProps } from "./kinds"
import { PlainGroupCard, PlainNodeCard } from "./cards"
import { sayOnce } from "./said"
import { absoluteRects, labelBox, layoutStructure, type LayoutResult, type LayoutSpecEdge, type LayoutSpecNode, type Pt } from "./layout"
import { edgeId, entriesOf, idOf, parentOf, type CanvasEntry, type CanvasGroup, type CanvasModel, type CanvasNode } from "./model"
import { routeAround } from "./route"

/** What an edge says: its own label, else what `describeEdge` makes of the kinds of link it stands for and how many. */
export interface EdgeSaid {
  relations: readonly string[]
  count: number
  label?: string
}

export interface CanvasViewProps {
  model: CanvasModel
  /** The picked card. */
  selectedId: string | null
  /** A card that can be selected was clicked. */
  onSelect: (id: string) => void
  /** A group was clicked: the owner opens or folds it. */
  onToggleGroup: (id: string) => void
  /** Displayed ids that are lit as a whole (the actions of a process): the path through them, the rest dimmed. null: only the card under the pointer or the picked one. */
  focus?: readonly string[] | null
  /** What a drawn line says when it has no label of its own, or stands for several links (default: its label). */
  describeEdge?: (said: EdgeSaid) => string
  /** The order a merged line names its kinds of link in. */
  relationOrder?: readonly string[]
  /** The column a kind of card stands in on a busy drawing (0 asks, 2 is asked; default 1). */
  bandOf?: (kind: string) => number
  /** A busy drawing keeps the groups in the order the model lists them (route order) instead of by title. */
  keepGroupOrder?: boolean
  /** Changes when the drawing is a new one, not when a group opens: the view fits again. The panel size and the busy state are added here. */
  viewKey?: string
  /** The strip over the drawing for the layer's own buttons; `narrow` is true in a panel under 400 px. */
  children?: (ctx: { narrow: boolean }) => ReactNode
  testId?: string
}

/** A displayed node as the algorithms see it: the type tells a card from a group from a frame, the entry says what it is. */
interface ViewNode extends GraphNodeLike {
  entry: CanvasEntry
  collapsed?: boolean
  kind: string
}
interface ViewEdge extends GraphEdgeLike {
  source: { label?: string; tone?: string; fromMark?: string; toMark?: string }
}
interface ViewGraph {
  nodes: ViewNode[]
  edges: ViewEdge[]
  large: boolean
}

/** The model as the displayed graph the algorithms work on: containers know their members only while they are open. */
function viewGraphOf(model: CanvasModel): ViewGraph {
  const entries = entriesOf(model)
  const members = new Map<string, string[]>()
  for (const e of entries) {
    const parent = parentOf(e)
    if (parent === undefined) continue
    const list = members.get(parent)
    if (list) list.push(idOf(e))
    else members.set(parent, [idOf(e)])
  }
  const nodes: ViewNode[] = entries.map((entry) => {
    if (entry.type === "node") return { id: entry.node.id, type: "leaf", entry, kind: entry.node.kind, parent: entry.node.group }
    const { group } = entry
    return {
      id: group.id,
      type: group.frame ? "unit" : "group",
      entry,
      kind: group.kind ?? (group.frame ? "unit" : "group"),
      collapsed: group.collapsed,
      parent: group.parent,
      children: group.collapsed ? undefined : (members.get(group.id) ?? []),
    }
  })
  const edges: ViewEdge[] = model.edges.map((e) => ({
    id: edgeId(e),
    from: e.from,
    to: e.to,
    relations: e.relations ?? (e.label ? [e.label] : []),
    count: e.count ?? 1,
    planned: !!e.weak,
    likely: false,
    source: { label: e.label, tone: e.tone, fromMark: e.fromMark, toMark: e.toMark },
  }))
  return { nodes, edges, large: !!model.large }
}

interface NodeCommon extends Record<string, unknown> {
  dim: boolean
  /** The card is at the other end of a link of the looked-at card: what that link is and how many. */
  link?: string
  onHover: (id: string | null) => void
  onClick: (id: string) => void
}
interface LeafData extends NodeCommon { id: string; node: CanvasNode; selected: boolean }
interface GroupData extends NodeCommon { id: string; group: CanvasGroup; open: boolean }

const LeafHost = framed<LeafData>(function LeafHost({ data, w, h }) {
  const Card = (getCanvasKind(data.node.kind).node ?? PlainNodeCard) as (props: NodeCardProps) => ReactNode
  return <Card node={data.node} w={w} h={h} selected={data.selected} dim={data.dim} link={data.link} onClick={() => data.onClick(data.id)} onHover={(over) => data.onHover(over ? data.id : null)} />
})
const GroupHost = framed<GroupData>(function GroupHost({ data, w, h }) {
  const Card = (getCanvasKind(data.group.kind).group ?? PlainGroupCard) as (props: GroupCardProps) => ReactNode
  return <Card group={data.group} w={w} h={h} open={data.open} dim={data.dim} link={data.link} onClick={() => data.onClick(data.id)} onHover={(over) => data.onHover(over ? data.id : null)} />
})
const NODE_TYPES = { leaf: LeafHost, cluster: GroupHost }

/** The layout's input for a drawing that draws every line: the displayed nodes and the lines, each with room for its label. */
function specOf(graph: ViewGraph, textOf: (e: ViewEdge) => string): { nodes: LayoutSpecNode[]; edges: LayoutSpecEdge[]; edgeText: Map<string, string> } {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  // Containers nest: a service holds groups and leaves, a group holds leaves
  const spec = (n: ViewNode): LayoutSpecNode => ({ id: n.id, ...sizeOfKind(n.kind), children: n.children?.map((c) => spec(byId.get(c)!)) })
  const nodes: LayoutSpecNode[] = graph.nodes.filter((n) => !n.parent).map(spec)
  const edgeText = new Map<string, string>()
  const edges: LayoutSpecEdge[] = graph.edges.map((e) => {
    // a long relation stands in two lines
    const box = labelBox(textOf(e))
    edgeText.set(e.id, box.text)
    return { id: e.id, from: e.from, to: e.to, label: { w: box.w, h: box.h, text: box.text } }
  })
  return { nodes, edges, edgeText }
}

/** The box of a laid-out drawing with its lines and their labels. */
function extentOf(nodes: readonly LayoutSpecNode[], result: LayoutResult): { w: number; h: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  const add = (x: number, y: number) => { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
  for (const n of nodes) { const r = result.nodes.get(n.id); if (r) { add(r.x, r.y); add(r.x + r.w, r.y + r.h) } }
  for (const e of result.edges.values()) {
    for (const p of e.points) add(p.x, p.y)
    if (e.label) { add(e.label.x, e.label.y); add(e.label.x + e.label.w, e.label.y + e.label.h) }
  }
  return x0 === Infinity ? { w: 0, h: 0 } : { w: x1 - x0, h: y1 - y0 }
}

/** The lines a busy drawing draws while nothing is looked at: what is built, one line between two neighbours; none when they are many. */
const REST_LINES = 10
/** With more cards than this the pointer must rest on one for a moment before its lines are drawn. */
const PATIENT_FROM = 120
const HOVER_DWELL_MS = 90
const STREETS = { streetX: GRID_COL_GAP / 2, streetY: GRID_ROW_GAP / 2 }

const defaultPlane = (n: ViewNode): MapPlane => (n.type !== "leaf" && !n.collapsed ? "floor" : "api")
const planeOfEntry = (n: ViewNode): MapPlane => (n.entry.type === "node" ? n.entry.node.plane : n.entry.group.plane) ?? getCanvasKind(n.kind).plane ?? defaultPlane(n)

/**
 * The canvas. Left to right: what asks, what is asked, what is stored (the layer decides through the order of the model
 * and `bandOf`). Groups are folded or open frames; the toggling is the owner's (`onToggleGroup`).
 *
 * A small drawing draws every line (layout.ts): columns left to right, wrapped toward the panel's shape; the lines of
 * one card that say the same share a trunk and one label at that card. A click on a card follows its path and dims the
 * rest.
 *
 * A busy drawing (a large one, or more than DENSE_EDGES links; also a small one in a panel too small to read its lines
 * in) shows structure, not lines: a grid of tiles (grid.ts), fitted whole to the panel. The links of a card appear when
 * the pointer is on it or it is picked: routed around the cards on the spot (route.ts), and every card at the other end
 * says on itself what the link is and how many there are. Too many links of one card are drawn to the frames of the
 * other ends. While nothing is looked at only the few lines of what is built are drawn, none when they are many. Opening
 * a group keeps the order and the clicked tile stays where it was on screen. Zoomed out, the titles stay readable and
 * the small print is dropped.
 *
 * Depth (always on): the cards stay flat but stand on planes by their role (depth.ts), which shift against each other
 * with the pointer and cast softer shadows the nearer they are.
 */
export const CanvasView = memo(function CanvasView({ model, selectedId, onSelect, onToggleGroup, focus = null, describeEdge, relationOrder, bandOf, keepGroupOrder, viewKey = "", children, testId = "structure-map" }: CanvasViewProps) {
  const graph = useMemo(() => viewGraphOf(model), [model])
  const [hovered, setHovered] = useState<string | null>(null)
  const [pinned, setPinned] = useState<string | null>(null)
  /** The card clicked last: it stays where it is on screen when the drawing moves around it. */
  const [anchor, setAnchor] = useState<string | null>(null)

  // On a busy drawing the lines of a card are found and routed when the pointer is on it: only once it stays, not for every card it crosses
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const patient = useRef(false)
  const stopHover = () => clearTimeout(hoverTimer.current)
  const onHover = useCallback((id: string | null) => {
    clearTimeout(hoverTimer.current)
    if (!patient.current) { setHovered(id); return }
    hoverTimer.current = setTimeout(() => setHovered(id), HOVER_DWELL_MS)
  }, [])
  useEffect(() => () => clearTimeout(hoverTimer.current), [])

  const said = useCallback((e: EdgeSaid) => e.label ?? describeEdge?.(e) ?? "", [describeEdge])
  const textOf = useCallback((e: ViewEdge) => said({ relations: e.relations, count: e.count, label: e.source.label }), [said])

  // Layout, once the panel is measured; again when the panel changes its size. A busy drawing is a grid without lines;
  // a small one has its lines routed with it, unless the panel is so small that they could not be read there: then
  // it is a grid too, and shows whole
  const dense = isBusy(graph)
  const lineSpec = useMemo(() => (dense ? null : specOf(graph, textOf)), [graph, dense, textOf])
  const gridSpec = useMemo(
    () =>
      gridSpecOf(graph, {
        band: (n) => bandOf?.(n.kind) ?? 1,
        rank: (n) => (n.type === "unit" ? 0 : n.type === "group" ? (n.entry.type === "group" && n.entry.group.minor ? 2 : 1) : 3),
        label: (n) => (!keepGroupOrder && n.type === "group" && n.entry.type === "group" && !n.entry.group.minor ? n.entry.group.title : null),
      }, 210, 46, (n) => sizeOfKind(n.kind)),
    [graph, bandOf, keepGroupOrder],
  )
  const signature = useMemo(() => `${graph.nodes.map((n) => `${n.id}${n.collapsed ? "!" : ""}`).join("|")}#${dense ? "" : graph.edges.map((e) => e.id).join("|")}`, [graph, dense])
  const frame = useRef<HTMLDivElement>(null)
  const size = usePanelSize(frame)
  const layoutKey = `${dense ? "grid" : "lines"}:${signature}@${size ? `${size.w}x${size.h}` : ""}`
  const laid = useMemo(() => {
    if (!size) return null
    const started = performance.now()
    const room = { width: size.w - 32, height: size.h - CONTROLS_STRIP - 32 }
    let lines: LayoutResult | null = null
    if (lineSpec) {
      // Every drawing is wrapped toward the panel's shape: a rank too tall for it stands in several columns
      lines = layoutStructure(lineSpec.nodes, lineSpec.edges, { aspect: aspectOf(size) })
      const box = extentOf(lineSpec.nodes, lines)
      if (Math.min(room.width / Math.max(box.w, 1), room.height / Math.max(box.h, 1)) < FAR_ZOOM) lines = null
    }
    const result = lines ?? layoutGrid(gridSpec, room)
    return { result, grid: !lines, ms: performance.now() - started }
    // the specs follow the signature
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKey])
  const ready = laid?.result ?? null
  const busy = laid ? laid.grid : dense
  patient.current = busy && graph.nodes.length > PATIENT_FROM
  const spec = useMemo(() => (busy || !lineSpec ? { nodes: gridSpec as LayoutSpecNode[], edges: [] as LayoutSpecEdge[], edgeText: new Map<string, string>() } : lineSpec), [busy, lineSpec, gridSpec])

  const clicked = (id: string) => {
    stopHover()
    const node = graph.nodes.find((n) => n.id === id)
    if (!node) return
    setAnchor(id)
    // the tile under the pointer is about to become something else: nothing is looked at until the pointer moves
    if (node.type !== "leaf") { setHovered(null); onToggleGroup(id); return }
    setPinned((prev) => (prev === id ? null : id))
    if (node.entry.type === "node" && node.entry.node.selectable !== false) onSelect(id)
  }
  // The cards keep one handler for good: a new one would draw every card again
  const onClicked = useRef(clicked)
  onClicked.current = clicked
  const onClick = useCallback((id: string) => onClicked.current(id), [])

  // What is looked at: the lit ids of a process, else the picked card, else the card under the pointer
  const starts = useMemo(() => {
    if (focus) return [...focus]
    const id = [pinned, hovered].find((x) => x !== null && graph.nodes.some((n) => n.id === x))
    return id ? [id] : []
  }, [graph, focus, pinned, hovered])

  // A small drawing: the whole path through the looked-at card, the rest dimmed
  const path = useMemo(() => (!busy && starts.length ? focusClosure(graph.edges, focus ? starts : starts.flatMap((s) => focusStarts(graph, s))) : null), [busy, graph, starts, focus])

  // A busy drawing: the links of the looked-at card only, each to the card (or the frame) at its other end
  const cardLines = useMemo(() => { const found = busy && starts.length ? linesOf(graph, starts, undefined, relationOrder) : []; return found.length ? found : null }, [busy, graph, starts, relationOrder])
  const restLines = useMemo(() => { if (!busy) return []; const built = bundleEdges(graph, relationOrder).filter((l) => !l.planned && !l.likely); return built.length <= REST_LINES ? built : [] }, [busy, graph, relationOrder])
  const routed = useMemo(() => {
    if (!ready || !busy) return null
    const drawn = cardLines ?? restLines
    if (!drawn.length) return { drawn, routes: new Map<string, Pt[]>(), ms: 0 }
    const started = performance.now()
    const { rects, containers } = absoluteRects(spec.nodes, ready)
    // lines that are not of one card must not run together: one that finds no way of its own waits for the pointer
    const routes = routeAround(rects, containers, drawn, { ...STREETS, apart: !cardLines })
    return { drawn, routes, ms: performance.now() - started }
  }, [ready, busy, cardLines, restLines, spec])
  // (how long the main thread was held: read by the QA harness)
  useEffect(() => { if (laid && frame.current) frame.current.dataset.layoutMs = laid.ms.toFixed(1) }, [laid])
  useEffect(() => { if (routed && frame.current) frame.current.dataset.routeMs = routed.ms.toFixed(1) }, [routed])

  const byEdgeId = useMemo(() => new Map(graph.edges.map((e) => [e.id, e])), [graph])
  const bundleText = useCallback((l: { relations: string[]; count: number; members: string[] }) => {
    const labels = new Set(l.members.map((m) => byEdgeId.get(m)?.source.label).filter((x): x is string => !!x))
    return said({ relations: l.relations, count: l.count, label: labels.size === 1 ? [...labels][0] : undefined })
  }, [byEdgeId, said])

  // What every card at the other end of a drawn link says about it
  const link = useMemo(() => {
    if (!cardLines) return new Map<string, string>()
    const mine = new Set(starts)
    // several lines of one card may say the same thing: each wording once
    return sayOnce(cardLines.map((l) => [mine.has(l.from) ? l.to : l.from, bundleText(l)] as const))
  }, [cardLines, starts, bundleText])

  const held = !!cardLines && (focus !== null || (pinned !== null && starts[0] === pinned))

  // Plane of every displayed node; the picked card comes a little closer than its plane
  const planes = useMemo(() => new Map(graph.nodes.map((n) => {
    const plane = planeOfEntry(n)
    const lift = n.type === "leaf" && (n.id === pinned || n.id === selectedId)
    return [n.id, { plane, lift, shift: shiftOf(plane, lift), z: planeRank(plane) + (lift ? 5 : 0) }]
  })), [graph, pinned, selectedId])
  const nodes: PlacedNode[] = useMemo(() => {
    if (!ready) return []
    const out: PlacedNode[] = []
    const mine = new Set(starts)
    for (const n of graph.nodes) {
      const rect = ready.nodes.get(n.id)
      if (!rect) continue
      const depth = planes.get(n.id)!
      const frameOpen = n.type !== "leaf" && !n.collapsed
      // (a busy drawing steps back only around a card that is held: the pointer passing over the tiles must not make it flicker)
      const dim = busy ? held && !mine.has(n.id) && !link.has(n.id) && !frameOpen : !!path && !path.nodes.has(n.id) && !frameOpen
      const common: NodeCommon = { dim, link: link.get(n.id), onHover, onClick }
      if (n.entry.type === "group") {
        out.push({ id: n.id, type: "cluster", rect, parent: n.parent, ...depth, data: { ...common, id: n.id, group: n.entry.group, open: !n.collapsed } satisfies GroupData })
      } else {
        out.push({ id: n.id, type: "leaf", rect, parent: n.parent, ...depth, data: { ...common, id: n.id, node: n.entry.node, selected: n.id === selectedId } satisfies LeafData })
      }
    }
    return out
  }, [ready, graph, busy, path, held, link, starts, selectedId, onClick, planes])

  const edges: PlacedEdge[] = useMemo(() => {
    if (!ready) return []
    const shifts = (e: { from: string; to: string }) => ({ fromShift: planes.get(e.from)?.shift ?? 0, toShift: planes.get(e.to)?.shift ?? 0 })
    if (busy) {
      const out: PlacedEdge[] = []
      for (const l of routed?.drawn ?? []) {
        const points = routed!.routes.get(l.id)
        if (points) out.push({ id: l.id, points, dashed: l.planned || l.likely, strong: !!cardLines, ...shifts(l) })
      }
      return out
    }
    const back: PlacedEdge[] = []
    const front: PlacedEdge[] = []
    // The lines of one card that say the same share one label box: it is drawn once, with the picked path first
    const labelled = new Set<string>()
    const drawn = graph.edges.map((e) => ({ e, onPath: path ? path.edges.has(e.id) : false }))
    for (const { e, onPath } of [...drawn.filter((l) => l.onPath), ...drawn.filter((l) => !l.onPath)]) {
      const line = ready.edges.get(e.id)
      if (!line) continue
      const text = spec.edgeText.get(e.id) ?? ""
      const place = line.label ? `${line.label.x}:${line.label.y}:${text}` : ""
      const label = line.label && text && (!path || onPath) && !labelled.has(place) ? { text, rect: line.label } : undefined
      if (label) labelled.add(place)
      const tone = e.source.tone
      const edge: PlacedEdge = { id: e.id, points: line.points, label, dashed: e.planned || e.likely, dim: path ? !onPath : false, accent: tone === "accent", amber: tone === "amber", quiet: tone === "quiet", fromMark: e.source.fromMark, toMark: e.source.toMark, ...shifts(e) }
      if (onPath) front.push(edge)
      else back.push(edge)
    }
    return [...back, ...front]
  }, [ready, busy, graph, path, routed, cardLines, spec, planes])

  // The view is fitted for a new drawing (another set of services, files shown, a filter, a panel of another size), not for a group that opens
  const fitKey = `${viewKey}|${busy ? "g" : "l"}|${size ? `${size.w}x${size.h}` : ""}`
  // In a narrow panel the buttons of the strip keep their icons only
  const narrow = !!size && size.w < 400
  return (
    <div ref={frame} className="relative h-full min-h-[260px] min-w-0 overflow-hidden bg-background" data-testid={testId} data-busy={busy ? "true" : "false"}>
      <GraphCanvas nodes={nodes} edges={edges} nodeTypes={NODE_TYPES as never} signature={fitKey} anchor={anchor} onBackground={() => { setPinned(null); setHovered(null) }} depth={{ on: true, focus: pinned ? "pinned" : null }}>
        {children?.({ narrow })}
      </GraphCanvas>
    </div>
  )
})
