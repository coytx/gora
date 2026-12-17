"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react"
import { ancestorLin, boundsOf, clampZoom, dragGesture, fitView, HANDLES, handlePoints, measureBoxes, parentSpaceDelta, worldToScreen, zoomAt, type Box, type Guide, type Handle, type View } from "../../../../../shared/design-canvas/geometry"
import { setFields, setText } from "../../../../../shared/design-canvas/edit"
import type { Board, CanvasDocument, CanvasNode } from "../../../../../shared/design-canvas/model"
import { flattenResolved, renderBoard, resolveBoard, type RNode } from "../../../../../shared/design-canvas/render"
import type { CanvasTheme } from "../../../../../shared/design-canvas/tokens"
import { isIdentity, linOf, type Lin } from "../../../../../shared/design-canvas/transform"
import { colorResolver } from "../../../../../shared/design-canvas/variables"
import { Check, ChevronDown, ChevronRight, ChevronsUpDown, Laptop, Loader2, Monitor, MoreHorizontal, PanelLeft, PanelRight, Plus, Redo2, Smartphone, Undo2, X } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { cn } from "../../../../lib/utils"
import { headerBtn, headerIcon, MenuLine, MenuRow, TextMenu } from "../../text-menu"
import { buildAskMessage } from "./ask-message"
import { boardQaLines } from "./board-qa"
import { BottomBar, type Tool } from "./bottom-bar"
import { BoardChecks, BoardPanel, Inspector } from "./inspector"
import { LayersPanel } from "./layers-panel"
import { distanceMarks, type Mark } from "./measure"
import { RNodeView } from "./rnode-react"
import { applyBindOp, applyLinkOp, bindOf, labelOfNode, overviewArrows, readLinks, type BindOp, type BindSuggestion, type LinkBox, type LinkFinding, type LinkOp, type OpResult } from "../../../../../shared/design-canvas/links"
import { DataPanel, type EndpointOption } from "./data-panel"
import { LinksOverlay } from "./links-overlay"
import { LinksPanel } from "./links-panel"
import { alignNodes, canHold, copyNodes, deleteNodes, duplicateNodes, groupNodes, insertNode, isFlowNode, isVirtualId, makeNode, moveNodes, newId, pasteNodes, renameNode, revokeApproval, shiftOrder, topLevelIds, ungroupNode, unionOf, type AlignHow, type Clip, type ShapeKind } from "./tree-ops"

export interface CanvasEditorViewProps {
  doc: CanvasDocument
  media: Record<string, string>
  /** The `@font-face` text of the embedded font (the editor measures text like the server PNG does). */
  fontCss: string
  /** Families the project carries @font-face for (see fontCss): boards draw text in them. */
  fonts?: string[]
  /** Only the owner edits; anyone else sees and pans. */
  readOnly: boolean
  dirty: ReadonlySet<string>
  /** Boards of the old format: shown, never saved. */
  v1: ReadonlySet<string>
  /** A change of one board (every committed gesture or field edit). Edits with the same `group` in a row are one step of the history. */
  onEdit: (boardId: string, next: Board, group?: string) => void
  onUndo: () => void
  onRedo: () => void
  canUndo: boolean
  canRedo: boolean
  onSave?: () => void
  saving?: boolean
  /** The picked theme (light/dark mode of the design variables). */
  theme: CanvasTheme
  onTheme: (t: CanvasTheme) => void
  initialSelection?: string | null
  initialView?: View
  /** The links mode of the editor (transitions as arrows, the transition and data panels): what the server knows for the pickers and the findings. */
  links?: { endpoints: readonly EndpointOption[]; findings: readonly LinkFinding[]; suggestions: readonly BindSuggestion[] }
  initialLinks?: boolean
  initialLinkSelection?: string | null
  testId?: string
  onBack?: () => void
  /** Sends the owner's request (with the selection named in it) to the project's chat; false when it did not go. */
  onAsk?: (message: string) => Promise<boolean>
  /** The owner approves a board as it is now (saves it with the status «утверждён») or takes the approval back. */
  onApprove?: (boardId: string, approved: boolean) => void
  /** A new empty screen of a device size. */
  onAddBoard?: (board: Board) => void
  /** Rare actions of the host, as rows at the end of the «⋯» menu, and the popovers they open (rendered at the menu button). */
  menuActions?: ReadonlyArray<{ id: string; label: string; onSelect: () => void }>
  menuPopovers?: ReactNode
  /** What an agent just drew, with the way to take it back. */
  agent?: { text: string; onUndo: () => void } | null
}

const isFlowParent = (p: CanvasNode | undefined): boolean => isFlowNode(p)
const DEVICE_SIZES = { phone: { dev: "m390", w: 390, h: 844 }, web: { dev: "web1200", w: 1200, h: 800 }, tablet: { dev: "t768", w: 768, h: 1024 } } as const
type DeviceKind = keyof typeof DEVICE_SIZES
const kindOf = (dev: string | undefined): DeviceKind => (dev?.startsWith("web") ? "web" : dev?.startsWith("t") ? "tablet" : "phone")
const DEVICE_ICON: Record<DeviceKind, typeof Smartphone> = { phone: Smartphone, tablet: Laptop, web: Monitor }
/** Below this width of the editor (a phone, a narrow dock) the side panels stop taking room from the canvas: they open over it. */
const COMPACT_BELOW = 720
/** From this width the properties stand beside the canvas by themselves; narrower, the owner opens them. */
const INSPECTOR_FROM = 900
/** The bottom of the canvas is under the tool pill: a fit keeps the screens above it. */
const BOTTOM_INSET = 72
const PANELS_KEY = "gora.canvasPanels"
type Panels = { left?: boolean; right?: boolean }
function readPanels(): Panels {
  try { const v = JSON.parse(localStorage.getItem(PANELS_KEY) ?? "{}") as Panels; return v && typeof v === "object" ? { left: typeof v.left === "boolean" ? v.left : undefined, right: typeof v.right === "boolean" ? v.right : undefined } : {} } catch { return {} }
}
/** Boards this far (screen px) outside the viewport are still drawn, so a pan never shows an empty frame. */
const DRAW_MARGIN = 240
const MIN_SIDE = 16
const round2 = (v: number): number => Math.round(v * 100) / 100
/** An id inside a quoted attribute selector. */
const esc = (s: string): string => s.replace(/["\\]/g, "\\$&")
const moveHeader = (b: Board, x: number, y: number): Board => ({ ...b, header: { ...b.header, x, y } })
const SHAPE: Record<string, ShapeKind> = { frame: "FRAME", rect: "RECTANGLE", ellipse: "ELLIPSE", text: "TEXT" }
const KEY_TOOL: Record<string, Tool> = { v: "select", f: "frame", r: "rect", o: "ellipse", t: "text", c: "note" }
const HANDLE_CLASS = "pointer-events-auto absolute h-2 w-2 border border-[#0a4dff] bg-white shadow-[0_0_0_1px_rgba(255,255,255,0.7)] dark:border-[#7b95ff]"

interface Resolved { n: CanvasNode; depth: number; parent: string | null }
/** The ancestors of a node, outermost first (the root board node first). */
function ancestorsOf(items: Map<string, Resolved>, parentId: string | null): CanvasNode[] {
  const out: CanvasNode[] = []
  let id = parentId
  for (let i = 0; id && i < 400; i++) {
    const r = items.get(id)
    if (!r) break
    out.push(r.n)
    id = r.parent
  }
  return out.reverse()
}

/** One node of a gesture: what it was when the pointer went down. */
interface Item { id: string; node: CanvasNode; startBox: Box; local: Box; lin: Lin; flow: boolean; root: boolean }
interface DragGesture {
  k: "drag"
  kind: "move" | Handle
  boardId: string
  items: Item[]
  union: Box
  startX: number
  startY: number
  base: Board
  frame: Box
  others: Box[]
  moved: boolean
  /** No snapping inside a turned frame, and none for a board itself. */
  plain: boolean
  /** Pressed on one of several selected nodes without moving: the click narrows the selection to it. */
  clickId: string | null
  /** Alt held: the nodes are copied first and the copies are dragged. */
  alt: boolean
}
/** A pan; a finger that only tapped (`tap` set, never moved) selects what it touched instead. */
interface PanGesture { k: "pan"; startX: number; startY: number; view: View; tap?: { id: string; boardId: string; title: boolean } | "none"; moved?: boolean }
/** Two fingers: the canvas follows their middle and zooms by their distance. */
interface PinchGesture { k: "pinch"; dist: number; mid: { x: number; y: number }; view: View }
interface MarqueeGesture { k: "marquee"; startX: number; startY: number; only: string | null; base: string[]; clickId: string | null; moved: boolean; info: Array<{ boardId: string; kids: string[] }> }
interface CreateGesture { k: "create"; kind: ShapeKind; boardId: string; parent: string; origin: { x: number; y: number }; start: { x: number; y: number }; box: Box | null; startX: number; startY: number }
type Gesture = DragGesture | PanGesture | PinchGesture | MarqueeGesture | CreateGesture

/** The module holds the copied nodes (the clipboard of the canvas); a paste may land in another board. */
let canvasClip: Clip | null = null

function itemPatch(it: Item, nb: Box, resize: boolean): Record<string, unknown> | null {
  if (it.root) return resize ? sizePatch(it, nb) : null
  if (resize && !isIdentity(it.lin)) return null
  if (!resize && it.flow) return null
  const l = parentSpaceDelta(it.lin, nb.x - it.startBox.x, nb.y - it.startBox.y)
  let patch: Record<string, unknown> = {}
  if (!resize || !it.flow) patch = { x: round2(it.local.x + l.x), y: round2(it.local.y + l.y) }
  return resize ? { ...patch, ...sizePatch(it, nb) } : patch
}
function sizePatch(it: Item, nb: Box): Record<string, unknown> {
  const patch: Record<string, unknown> = { w: round2(nb.w), h: round2(nb.h) }
  if (Math.abs(nb.w - it.startBox.w) > 0.01) patch.layoutSizingHorizontal = "FIXED"
  if (Math.abs(nb.h - it.startBox.h) > 0.01) patch.layoutSizingVertical = "FIXED"
  const node = it.node
  if (node.layoutMode === "HORIZONTAL" || node.layoutMode === "VERTICAL") { patch.primaryAxisSizingMode = "FIXED"; patch.counterAxisSizingMode = "FIXED" }
  if (node.type === "TEXT" && node.style) {
    const ar = node.style.textAutoResize
    if (Math.abs(nb.h - it.startBox.h) > 0.01) patch.style = { ...node.style, textAutoResize: "NONE" }
    else if (ar === "WIDTH_AND_HEIGHT" && Math.abs(nb.w - it.startBox.w) > 0.01) patch.style = { ...node.style, textAutoResize: "HEIGHT" }
  }
  return patch
}
/** The items moved or scaled from `from` (their union at the start) to `to`; a single item is simply placed in `to`. */
function applyItems(base: Board, items: readonly Item[], from: Box, to: Box, resize: boolean): Board {
  const sx = from.w > 0 ? to.w / from.w : 1, sy = from.h > 0 ? to.h / from.h : 1
  let next = base
  for (const it of items) {
    const nb: Box = items.length === 1 ? to : { x: to.x + (it.startBox.x - from.x) * sx, y: to.y + (it.startBox.y - from.y) * sy, w: it.startBox.w * sx, h: it.startBox.h * sy }
    if (it.root) {
      if (!resize) next = moveHeader(next, Math.round(base.header.x + (nb.x - it.startBox.x)), Math.round(base.header.y + (nb.y - it.startBox.y)))
    }
    const patch = itemPatch(it, nb, resize)
    if (patch && Object.keys(patch).length) next = setFields(next, it.id, patch as never)
  }
  return next
}

/**
 * The canvas editor, laid out like a design tool: on the left one panel (the pages, then the screens of the picked page as a tree
 * whose rows unfold into their layers); the canvas in the middle with nothing over it but a strip in its top right corner (the zoom,
 * the screen's own action, a menu of everything rare) and the tool pill with «Спросить ИИ» over its bottom; on the right the inspector
 * with two tabs (the properties of what is picked, the checks of its screen). Both side panels fold away; on a narrow editor (the
 * dock at its usual width, a phone) they open over the canvas instead of squeezing it, a finger pans, two fingers zoom. It draws no
 * header and no frame of its own: the section it is shown in stands in the rail of the Схема tab. Pure in its props (no server): the
 * container feeds it. Boards are drawn by `renderBoard` (the server's own drawing), only those that are on screen; a pointer works on
 * the boxes the browser really laid out (`measureBoxes`), so auto-layout and instances select and move like anything else. Several
 * nodes can be selected (shift, the marquee, the layers) and are moved, scaled, copied, grouped and edited together.
 */
export function CanvasEditorView(p: CanvasEditorViewProps) {
  const t = useT()
  const ke = (s: string, v?: Record<string, string | number>) => t(`structure.designCanvasEditor.${s}`, v)
  const { doc, theme } = p
  const pages = doc.index.pages.filter((pg) => doc.boards.some((b) => b.header.page === pg.id))
  const [pageId, setPageId] = useState<string>(() => pages[0]?.id ?? "")
  const page = pages.find((pg) => pg.id === pageId) ?? pages[0]
  const pageBoards = useMemo(() => doc.boards.filter((b) => b.header.page === page?.id), [doc.boards, page?.id])
  const kinds = useMemo(() => [...new Set(pageBoards.map((b) => kindOf(b.header.dev)))], [pageBoards])
  const [device, setDevice] = useState<DeviceKind | "all">("all")
  const deviceNow = device !== "all" && kinds.includes(device) ? device : "all"
  const boards = useMemo(() => (deviceNow === "all" ? pageBoards : pageBoards.filter((b) => kindOf(b.header.dev) === deviceNow)), [pageBoards, deviceNow])
  // the list reads like the canvas does: rows top to bottom, each left to right (the files' own order says nothing to the owner)
  const listBoards = useMemo(() => [...boards].sort((a, b) => a.header.y - b.header.y || a.header.x - b.header.x), [boards])
  const [view, setView] = useState<View>(p.initialView ?? { x: 0, y: 0, zoom: 1 })
  const [sel, setSel] = useState<string[]>(p.initialSelection ? [p.initialSelection] : [])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [tool, setTool] = useState<Tool>("select")
  const [preview, setPreview] = useState<Board | null>(null)
  const [guides, setGuides] = useState<Array<Guide & { boardId: string }>>([])
  const [marks, setMarks] = useState<Array<Mark & { boardId: string }>>([])
  const [marquee, setMarquee] = useState<Box | null>(null)
  const [draft, setDraft] = useState<(Box & { boardId: string }) | null>(null)
  const [editing, setEditing] = useState<{ id: string; fresh: boolean } | null>(null)
  const [noteFocus, setNoteFocus] = useState(0)
  const [addOpen, setAddOpen] = useState(false)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [boxes, setBoxes] = useState<Map<string, Box>>(new Map())
  const [markers, setMarkers] = useState<Array<{ id: string; boardId: string; x: number; y: number; note: string }>>([])
  const rootEl = useRef<HTMLDivElement | null>(null)
  const [rootW, setRootW] = useState(0)
  const [panels, setPanels] = useState<Panels>(readPanels)
  /** A narrow editor: the layers open over the canvas as a drawer (`sheet`), the inspector stands under the canvas (`low`), so what is picked stays in sight. */
  const [sheet, setSheet] = useState<"left" | null>(null)
  const [low, setLow] = useState(false)
  /** The picked screen shows its layers under its row unless the owner folded it. */
  const [folded, setFolded] = useState(false)
  const [foldAllKey, setFoldAllKey] = useState(0)
  const [inspTab, setInspTab] = useState<"props" | "checks">("props")
  const touches = useRef(new Map<number, { x: number; y: number }>())
  const viewport = useRef<HTMLDivElement | null>(null)
  const boardEls = useRef(new Map<string, HTMLElement>())
  const gesture = useRef<Gesture | null>(null)
  const space = useRef(false)
  const fitKey = useRef("")
  const [linkMode, setLinkMode] = useState(!!p.initialLinks)
  const [selectedLink, setSelectedLink] = useState<string | null>(p.initialLinkSelection ?? null)
  const [pickThen, setPickThen] = useState<{ run: (boardId: string) => void } | null>(null)
  const [linkBoxes, setLinkBoxes] = useState<Map<string, LinkBox>>(new Map())

  const live = useCallback((b: Board): Board => (preview && preview.header.id === b.header.id ? preview : b), [preview])
  const liveBoards = useMemo(() => doc.boards.map((b) => live(b)), [doc.boards, live])
  const docLive = useMemo(() => ({ boards: liveBoards, variables: doc.variables }), [liveBoards, doc.variables])
  const options = useMemo(() => ({ theme, doc: docLive, media: (src: string) => p.media[src], fonts: p.fonts }), [theme, docLive, p.media, p.fonts])
  const resolver = useMemo(() => colorResolver(doc.variables, theme), [doc.variables, theme])

  // a board's tree is built once per change and only when the board is near the viewport (a canvas of hundreds of screens stays light)
  const trees = useRef<{ options: unknown; map: Map<string, { board: Board; tree: RNode }> }>({ options: null, map: new Map() })
  const treeFor = (b: Board): RNode => {
    const c = trees.current
    if (c.options !== options) { c.options = options; c.map.clear() }
    const lb = live(b)
    const hit = c.map.get(b.header.id)
    if (hit && hit.board === lb) return hit.tree
    const tree = renderBoard(lb, options)
    c.map.set(b.header.id, { board: lb, tree })
    return tree
  }
  const isVisible = (b: Board): boolean => {
    if (size.w <= 0 || size.h <= 0) return true
    const lb = live(b)
    const x0 = view.x + lb.header.x * view.zoom, y0 = view.y + lb.header.y * view.zoom
    const x1 = x0 + (lb.nodes[0]?.w ?? 0) * view.zoom, y1 = y0 + (lb.nodes[0]?.h ?? 0) * view.zoom
    return x1 > -DRAW_MARGIN && x0 < size.w + DRAW_MARGIN && y1 > -DRAW_MARGIN && y0 < size.h + DRAW_MARGIN
  }

  // the board the selection lives in (or the last one picked, or the first one): its layers and boxes
  const selectedBoardId = useMemo(() => {
    const first = sel[0]
    if (first) {
      const real = first.startsWith("I") && first.includes(";") ? first.slice(1, first.indexOf(";")) : first
      const hit = boards.find((b) => b.nodes.some((n) => n.id === real))?.header.id
      if (hit) return hit
    }
    return boards.find((b) => b.header.id === activeId)?.header.id ?? listBoards[0]?.header.id ?? null
  }, [sel, boards, listBoards, activeId])
  const activeBoard = boards.find((b) => b.header.id === selectedBoardId)
  const resolved = useMemo(() => (activeBoard ? flattenResolved(resolveBoard(live(activeBoard), options)) : []), [activeBoard, live, options])
  const byId = useMemo(() => new Map(resolved.map((r) => [r.n.id, r])), [resolved])
  const selNodes = useMemo(() => sel.map((id) => byId.get(id)).filter((r): r is Resolved => !!r), [sel, byId])
  const primary = selNodes[0]
  const primaryParent = primary?.parent ? byId.get(primary.parent)?.n : undefined
  const anyVirtual = selNodes.some((r) => isVirtualId(r.n.id))
  const canEdit = !p.readOnly && !!activeBoard && !p.v1.has(activeBoard.header.id)
  const singleRoot = selNodes.length === 1 && primary?.parent === null
  const lins = useMemo(() => selNodes.map((r) => ancestorLin(ancestorsOf(byId, r.parent))), [selNodes, byId])
  // a turned or flipped node, or one inside such a frame: its box on screen is not its own w x h, so it has no resize handles
  const transformed = selNodes.some((r, i) => !isIdentity(lins[i]!) || !isIdentity(linOf(r.n)))
  const flowSel = selNodes.map((r) => isFlowParent(r.parent ? byId.get(r.parent)?.n : undefined) && r.n.layoutPositioning !== "ABSOLUTE")

  const select = useCallback((ids: string[], boardId?: string | null) => { setSel(ids); if (boardId) setActiveId(boardId) }, [])

  // ---- the frame of the editor: how wide it is, which panels stand open ----
  useLayoutEffect(() => {
    const el = rootEl.current
    if (!el) return
    const measure = () => setRootW(el.clientWidth)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const compact = rootW > 0 && rootW < COMPACT_BELOW
  const leftOpen = compact ? sheet === "left" : panels.left ?? true
  const rightOpen = compact ? low : panels.right ?? (rootW === 0 || rootW >= INSPECTOR_FROM)
  const togglePanel = (side: "left" | "right") => {
    if (compact) { if (side === "left") setSheet((cur) => (cur ? null : "left")); else setLow((on) => !on); return }
    const next = { ...panels, [side]: !(side === "left" ? leftOpen : rightOpen) }
    setPanels(next)
    try { localStorage.setItem(PANELS_KEY, JSON.stringify(next)) } catch { /* private mode: not remembered */ }
  }
  // an element picked inside a screen shows where it is in the tree
  const firstSel = sel[0]
  useEffect(() => {
    if (firstSel && !doc.boards.some((b) => b.header.id === firstSel || b.nodes[0]?.id === firstSel)) { setFolded(false); setInspTab("props") }
    // only when the selection changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstSel])

  // ---- links mode: the transitions of every board as arrows, the panels of the selected element ----
  const boardBoxOf = useCallback((id: string): LinkBox | null => { const b = liveBoards.find((x) => x.header.id === id); return b ? { x: b.header.x, y: b.header.y, w: b.nodes[0]?.w ?? 0, h: b.nodes[0]?.h ?? 0 } : null }, [liveBoards])
  const allLinks = useMemo(() => (linkMode ? readLinks({ boards: liveBoards.filter((b) => b.header.page === page?.id) }) : []), [linkMode, liveBoards, page?.id])
  const drawnKey = boards.filter(isVisible).map((b) => b.header.id).join(",")
  useLayoutEffect(() => {
    if (!linkMode) { setLinkBoxes((m) => (m.size ? new Map() : m)); return }
    const next = new Map<string, LinkBox>()
    for (const id of new Set(allLinks.map((l) => l.board))) {
      const b = liveBoards.find((x) => x.header.id === id)
      const root = boardEls.current.get(id)?.querySelector("[data-board]")
      if (!b || !root) continue
      for (const [nid, bx] of measureBoxes(root, view.zoom)) next.set(`${id}|${nid}`, { x: b.header.x + bx.x, y: b.header.y + bx.y, w: bx.w, h: bx.h })
    }
    setLinkBoxes(next)
    // the boxes are re-measured when a board is drawn, the links or the zoom change (a pan moves nothing in board units)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkMode, allLinks, liveBoards, view.zoom, size.w, drawnKey])
  const arrows = useMemo(() => overviewArrows(allLinks, { board: boardBoxOf, node: (b, n) => linkBoxes.get(`${b}|${n}`) ?? null, all: () => liveBoards.filter((b) => b.header.page === page?.id).flatMap((b) => { const box = boardBoxOf(b.header.id); return box ? [box] : [] }), unit: 1 / view.zoom }), [allLinks, boardBoxOf, linkBoxes, liveBoards, page?.id, view.zoom])
  const danglingMarks = useMemo(() => allLinks.flatMap((l) => { const box = l.dangling ? linkBoxes.get(`${l.board}|${l.node}`) : undefined; return box ? [{ id: l.id, label: l.nodeName, box }] : [] }), [allLinks, linkBoxes])
  const commitOp = (r: OpResult): string | null => {
    if (!r.ok) return r.error
    for (const id of r.changed) { const nb = r.doc.boards.find((b) => b.header.id === id); if (nb) { const prev = doc.boards.find((b) => b.header.id === id); p.onEdit(id, prev ? revokeApproval(prev, nb) : nb) } }
    return null
  }
  const linkDoc = { ...doc, boards: liveBoards }
  const onLinkOp = (op: LinkOp): string | null => {
    const r = applyLinkOp(linkDoc, op)
    const err = commitOp(r)
    if (!err && r.ok) setSelectedLink(op.op === "remove" || op.op === "clear" ? null : r.link?.id ?? null)
    setPickThen(null)
    return err
  }
  const onBindOp = (op: BindOp): string | null => commitOp(applyBindOp(linkDoc, op))
  const selectLink = (id: string | null) => {
    setSelectedLink(id)
    const l = id ? allLinks.find((x) => x.id === id) : null
    if (l) select([l.node], l.board)
  }

  // the viewport size, the first fit
  useLayoutEffect(() => {
    const el = viewport.current
    if (!el) return
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // the boards' names sit over them; with the transitions shown the arrows run above the row too
  // also the floating strips in the corners of the canvas: 36 px high, and taller where the phone shell grows their controls
  const toolbarEl = useRef<HTMLDivElement | null>(null)
  const [barExtra, setBarExtra] = useState(0)
  useLayoutEffect(() => { setBarExtra(Math.max(0, (toolbarEl.current?.offsetHeight ?? 0) - 36)) }, [size.w, size.h])
  const topInset = (linkMode ? 108 : 78) + barExtra
  const boxOfBoard = (x: Board): Box => ({ x: x.header.x, y: x.header.y, w: x.nodes[0]?.w ?? 0, h: x.nodes[0]?.h ?? 0 })
  const fit = useCallback(() => {
    const b = boundsOf(boards.map(boxOfBoard))
    if (!b || size.w <= 0) return
    const pad = compact ? 16 : 40
    const v = fitView(b, { w: size.w, h: Math.max(1, size.h - BOTTOM_INSET) }, pad, topInset)
    // more screens than the smallest zoom can show at once: the row starts at the left edge instead of being cut on both sides
    setView(b.w * v.zoom > size.w - pad ? { ...v, x: pad - b.x * v.zoom } : v)
  }, [boards, size, topInset, compact])
  /** One screen at a size it can be read at: as tall as the canvas allows (never above 100%), clear of the bar at the bottom. */
  const boardView = useCallback((b: Box, align: "center" | "start"): View => {
    const pad = compact ? 12 : 28
    const availH = Math.max(1, size.h - topInset - BOTTOM_INSET - pad)
    const zoom = clampZoom(Math.min(availH / Math.max(1, b.h), (size.w - pad * 2) / Math.max(1, b.w), 1))
    const x = align === "start" && b.w * zoom < size.w - pad * 2 ? pad : (size.w - b.w * zoom) / 2
    return { zoom, x: x - b.x * zoom, y: topInset + Math.max(0, (availH - b.h * zoom) / 2) - b.y * zoom }
  }, [size, topInset, compact])
  /**
   * How the page opens: everything at once when that still reads (the screens no smaller than about a third); a long row of screens
   * opens on its first one at a readable size, the next ones in sight, instead of a strip of thumbnails nobody can read.
   */
  const home = useCallback(() => {
    const first = listBoards[0]
    const all = boundsOf(boards.map(boxOfBoard))
    if (!first || !all || size.w <= 0) return
    const whole = fitView(all, { w: size.w, h: Math.max(1, size.h - BOTTOM_INSET) }, compact ? 16 : 40, topInset)
    const one = boardView(boxOfBoard(first), "start")
    setView(whole.zoom >= Math.min(0.34, one.zoom) ? whole : one)
  }, [boards, listBoards, size, topInset, compact, boardView])
  useEffect(() => {
    const key = `${page?.id}|${deviceNow}`
    if (fitKey.current === key || size.w <= 0 || boards.length === 0) return
    const first = fitKey.current === ""
    fitKey.current = key
    if (!(first && p.initialView)) home()
  }, [home, size.w, boards.length, page?.id, deviceNow, p.initialView])
  const focusBoard = (b: Board) => {
    select([b.header.id], b.header.id)
    if (size.w > 0) setView(boardView(boxOfBoard(b), "center"))
  }
  const fitSelection = () => {
    const bs = sel.map((id) => boxes.get(id)).filter((b): b is Box => !!b)
    if (!bs.length || !activeBoard || size.w <= 0) return
    const u = unionOf(bs)
    setView(fitView({ x: u.x + activeBoard.header.x, y: u.y + activeBoard.header.y, w: u.w, h: u.h }, { w: size.w, h: Math.max(1, size.h - BOTTOM_INSET) }, compact ? 24 : 96, topInset))
  }

  // the real boxes of the active board, measured after every draw (only this one, and only while it is on screen)
  const activeTree = activeBoard && isVisible(activeBoard) ? treeFor(activeBoard) : null
  useLayoutEffect(() => {
    const el = selectedBoardId ? boardEls.current.get(selectedBoardId) : null
    const root = activeTree ? el?.querySelector("[data-board]") : null
    setBoxes(root ? measureBoxes(root, view.zoom) : new Map())
  }, [activeTree, selectedBoardId, view.zoom, size.w])

  // owner's notes: a marker on every element that has one
  useLayoutEffect(() => {
    const vp = viewport.current
    if (!vp) return
    const o = vp.getBoundingClientRect()
    const next: typeof markers = []
    for (const b of boards) {
      const lb = live(b)
      const el = boardEls.current.get(b.header.id)
      if (!el || !isVisible(b)) continue
      for (const n of lb.nodes) {
        const note = n.gora?.note
        if (!note) continue
        const target = el.querySelector(`[data-id="${esc(n.id)}"]`)
        if (!target) continue
        const r = target.getBoundingClientRect()
        next.push({ id: n.id, boardId: b.header.id, x: r.right - o.left, y: r.top - o.top, note })
      }
    }
    setMarkers((cur) => (cur.length === next.length && cur.every((m, i) => m.id === next[i]!.id && m.x === next[i]!.x && m.y === next[i]!.y && m.note === next[i]!.note) ? cur : next))
    // the markers follow what is drawn
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveBoards, view, size, boards, theme])

  // wheel: pan, ctrl/pinch: zoom at the pointer
  useEffect(() => {
    const el = viewport.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) setView((v) => zoomAt(v, v.zoom * Math.exp(-e.deltaY * 0.01), { x: e.clientX - rect.left, y: e.clientY - rect.top }))
      else setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }))
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  const commit = useCallback((board: Board, group?: string) => {
    const prev = doc.boards.find((b) => b.header.id === board.header.id)
    p.onEdit(board.header.id, prev ? revokeApproval(prev, board) : board, group)
  }, [p, doc.boards])
  const edit = useCallback((fn: (b: Board) => Board, group?: string) => {
    if (!activeBoard || !canEdit) return
    const next = fn(activeBoard)
    if (next !== activeBoard) commit(next, group)
  }, [activeBoard, canEdit, commit])
  const patchEach = useCallback((fn: (n: CanvasNode) => Partial<Record<string, unknown>>, group?: string) => {
    edit((b) => {
      let out = b
      for (const r of selNodes) { const patch = fn(r.n); if (Object.keys(patch).length) out = setFields(out, r.n.id, patch as never) }
      return out
    }, group ? `${group}:${selNodes.map((r) => r.n.id).join(",")}` : group)
  }, [edit, selNodes])

  // ---- pointer ----
  const hitAt = (target: EventTarget | null): { id: string; boardId: string; title: boolean } | null => {
    let el = target instanceof Element ? target : null
    const title = el?.closest("[data-board-title]") as HTMLElement | null
    if (title) {
      const wrap = title.closest("[data-board-wrap]") as HTMLElement | null
      const b = wrap ? doc.boards.find((x) => x.header.id === wrap.dataset.boardWrap) : undefined
      return b ? { id: b.nodes[0]!.id, boardId: b.header.id, title: true } : null
    }
    while (el && el !== viewport.current) {
      const id = (el as HTMLElement).dataset?.id
      if (id && (el as HTMLElement).dataset.locked !== "1") {
        const wrap = el.closest("[data-board-wrap]") as HTMLElement | null
        if (wrap) return { id, boardId: wrap.dataset.boardWrap!, title: false }
      }
      el = el.parentElement
    }
    return null
  }

  const itemsFor = (ids: readonly string[], board: Board, measured: Map<string, Box>): { items: Item[]; map: Map<string, Resolved> } => {
    const map = new Map(flattenResolved(resolveBoard(live(board), options)).map((r) => [r.n.id, r]))
    const items: Item[] = []
    for (const id of ids) {
      const entry = map.get(id)
      const sb = measured.get(id)
      if (!entry || !sb) continue
      const parent = entry.parent ? map.get(entry.parent) : undefined
      items.push({ id, node: entry.n, startBox: sb, local: { x: entry.n.x ?? 0, y: entry.n.y ?? 0, w: entry.n.w ?? sb.w, h: entry.n.h ?? sb.h }, lin: ancestorLin(ancestorsOf(map, entry.parent)), flow: isFlowParent(parent?.n) && entry.n.layoutPositioning !== "ABSOLUTE", root: entry.parent === null })
    }
    return { items, map }
  }

  const startDrag = (e: ReactPointerEvent<HTMLDivElement>, ids: string[], boardId: string, kind: "move" | Handle, clickId: string | null) => {
    const board = boards.find((b) => b.header.id === boardId)
    const rootEl = boardEls.current.get(boardId)?.querySelector("[data-board]")
    if (!board || !rootEl || p.v1.has(boardId) || p.readOnly) return
    const measured = measureBoxes(rootEl, view.zoom)
    let { items, map } = itemsFor(ids, board, measured)
    if (items.length === 0) return
    if (kind === "move") items = items.filter((it) => !it.flow && !isVirtualId(it.id))
    else items = items.filter((it) => isIdentity(it.lin) && isIdentity(linOf(it.node)) && !isVirtualId(it.id))
    if (items.length === 0) return
    if (items.some((it) => it.root)) items = items.filter((it) => it.root).slice(0, 1)
    const first = items[0]!
    const sibs = [...map.values()].filter((r) => r.parent === (first.root ? null : map.get(first.id)?.parent) && !items.some((it) => it.id === r.n.id) && r.n.visible !== false)
    const others = first.root ? [] : sibs.flatMap((r) => { const b = measured.get(r.n.id); return b ? [b] : [] })
    const parentId = map.get(first.id)?.parent
    const frame = (parentId ? measured.get(parentId) : undefined) ?? { x: 0, y: 0, w: board.nodes[0]?.w ?? 0, h: board.nodes[0]?.h ?? 0 }
    gesture.current = { k: "drag", kind, boardId, items, union: unionOf(items.map((it) => it.startBox)), startX: e.clientX, startY: e.clientY, base: board, frame, others, moved: false, plain: items.every((it) => isIdentity(it.lin)) && !first.root, clickId, alt: e.altKey && kind === "move" && !first.root }
    viewport.current!.setPointerCapture(e.pointerId)
  }

  const startCreate = (e: ReactPointerEvent<HTMLDivElement>) => {
    const wrap = (e.target as Element).closest("[data-board-wrap]") as HTMLElement | null
    const boardId = wrap?.dataset.boardWrap
    const board = boards.find((b) => b.header.id === boardId)
    const rootEl = boardId ? boardEls.current.get(boardId)?.querySelector("[data-board]") : null
    if (!board || !rootEl || p.v1.has(board.header.id) || p.readOnly) return
    const o = rootEl.getBoundingClientRect()
    // the container: the deepest frame or group under the pointer that is drawn as it is stored; else the board
    const map = new Map(flattenResolved(resolveBoard(live(board), options)).map((r) => [r.n.id, r]))
    let parent = board.nodes[0]!.id
    let el: Element | null = e.target as Element
    while (el && el !== rootEl.parentElement) {
      const id = (el as HTMLElement).dataset?.id
      const r = id ? map.get(id) : undefined
      if (r && !isVirtualId(r.n.id) && canHold(r.n) && isIdentity(ancestorLin(ancestorsOf(map, r.parent))) && isIdentity(linOf(r.n))) { parent = r.n.id; break }
      el = el.parentElement
    }
    const pe = parent === board.nodes[0]!.id ? rootEl : rootEl.querySelector(`[data-id="${esc(parent)}"]`)
    const pr = pe?.getBoundingClientRect() ?? o
    const origin = { x: (pr.left - o.left) / view.zoom, y: (pr.top - o.top) / view.zoom }
    const start = { x: (e.clientX - o.left) / view.zoom, y: (e.clientY - o.top) / view.zoom }
    gesture.current = { k: "create", kind: SHAPE[tool]!, boardId: board.header.id, parent, origin, start, box: null, startX: e.clientX, startY: e.clientY }
    viewport.current!.setPointerCapture(e.pointerId)
  }

  const startMarquee = (e: ReactPointerEvent<HTMLDivElement>, only: string | null, clickId: string | null) => {
    const info: MarqueeGesture["info"] = []
    for (const b of boards) {
      if (only && b.header.id !== only) continue
      if (!isVisible(b) || p.v1.has(b.header.id)) continue
      const rows = flattenResolved(resolveBoard(live(b), options))
      const root = rows[0]?.n.id
      info.push({ boardId: b.header.id, kids: rows.filter((r) => r.parent === root && r.n.visible !== false && !r.n.locked).map((r) => r.n.id) })
    }
    gesture.current = { k: "marquee", startX: e.clientX, startY: e.clientY, only, base: e.shiftKey ? sel : [], clickId, moved: false, info }
    viewport.current!.setPointerCapture(e.pointerId)
  }

  const stopGesture = () => { gesture.current = null; setPreview(null); setGuides([]); setMarks([]); setMarquee(null); setDraft(null) }
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (editing) return
    const handle = (e.target as HTMLElement).dataset?.handle as Handle | undefined
    if (e.pointerType === "touch") {
      // a finger moves the canvas, two zoom it; a tap selects. What is already selected is dragged as with a mouse, and so are the handles and the drawing tools
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      viewport.current!.setPointerCapture(e.pointerId)
      if (touches.current.size >= 2) {
        const [a, b] = [...touches.current.values()] as [{ x: number; y: number }, { x: number; y: number }]
        stopGesture()
        gesture.current = { k: "pinch", dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, view }
        return
      }
      const hit = hitAt(e.target)
      const direct = !linkMode && (!!handle || tool !== "select" || (!!hit && !hit.title && sel.includes(hit.id) && !doc.boards.some((b) => b.nodes[0]?.id === hit.id)))
      if (!direct) { gesture.current = { k: "pan", startX: e.clientX, startY: e.clientY, view, tap: hit ?? "none", moved: false }; return }
    }
    if (e.button === 1 || space.current) {
      gesture.current = { k: "pan", startX: e.clientX, startY: e.clientY, view }
      viewport.current!.setPointerCapture(e.pointerId)
      return
    }
    if (e.button !== 0) return
    if (linkMode) { const hit = hitAt(e.target); if (hit && !hit.title) select([hit.id], hit.boardId); return }
    if (handle) { startDrag(e, sel, selectedBoardId!, handle, null); return }
    if (tool === "note") {
      const hit = hitAt(e.target)
      // the browser focuses the editor after this event: the note field takes the focus a moment later
      if (hit) { select([hit.id], hit.boardId); setTimeout(() => setNoteFocus((n) => n + 1), 0) }
      setTool("select")
      return
    }
    if (tool !== "select") { if (canEdit || !p.readOnly) startCreate(e); return }
    const hit = hitAt(e.target)
    // Shift adds to the selection; Cmd/Ctrl while dragging only switches snapping off
    const additive = e.shiftKey
    if (!hit) { startMarquee(e, null, null); return }
    const board = boards.find((b) => b.header.id === hit.boardId)
    const rootId = board?.nodes[0]?.id
    // a plain press on a board's empty background that is not selected: a click selects the board, a drag draws a marquee in it
    if (hit.id === rootId && !hit.title && !sel.includes(hit.id) && !additive) { startMarquee(e, hit.boardId, hit.id); return }
    let ids: string[]
    let clickId: string | null = null
    const sameBoard = selectedBoardId === hit.boardId
    if (additive && sameBoard && !hit.title) ids = sel.includes(hit.id) ? sel.filter((x) => x !== hit.id) : [...sel, hit.id]
    else if (sel.includes(hit.id) && sameBoard && sel.length > 1) { ids = sel; clickId = hit.id }
    else ids = [hit.id]
    select(ids, hit.boardId)
    if (additive && sel.includes(hit.id)) return
    startDrag(e, ids, hit.boardId, "move", clickId)
  }

  const applyDrag = (d: DragGesture, e: ReactPointerEvent<HTMLDivElement>) => {
    let dx = e.clientX - d.startX, dy = e.clientY - d.startY
    if (d.kind === "move" && e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0 }
    const r = dragGesture(d.union, d.kind, dx, dy, view, d.frame, d.others, { disabled: e.metaKey || e.ctrlKey || !d.plain, keepRatio: e.shiftKey && d.kind !== "move", fromCenter: e.altKey && d.kind !== "move", min: 1 })
    const next = applyItems(d.base, d.items, d.union, r.box, d.kind !== "move")
    setPreview(next)
    setGuides(r.guides.map((g) => ({ ...g, boardId: d.boardId })))
    setMarks(d.plain ? distanceMarks(r.box, d.others, d.frame).map((m) => ({ ...m, boardId: d.boardId })) : [])
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current
    if (!g) return
    if (touches.current.has(e.pointerId)) touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (g.k === "pinch") {
      const [a, b] = [...touches.current.values()]
      if (!a || !b) return
      const o = viewport.current!.getBoundingClientRect()
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      const z = zoomAt(g.view, clampZoom(g.view.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / g.dist)), { x: g.mid.x - o.left, y: g.mid.y - o.top })
      setView({ ...z, x: z.x + mid.x - g.mid.x, y: z.y + mid.y - g.mid.y })
      return
    }
    if (g.k === "pan") {
      if (g.tap && !g.moved && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 6) return
      g.moved = true
      setView({ ...g.view, x: g.view.x + e.clientX - g.startX, y: g.view.y + e.clientY - g.startY })
      return
    }
    if (g.k === "drag") {
      if (!g.moved && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 3) return
      if (!g.moved) {
        g.moved = true
        if (g.alt) {
          // Alt: the copies stay where the originals are, the copies are dragged
          const dup = duplicateNodes(g.base, g.items.map((it) => it.id), { x: 0, y: 0 })
          const ids = topLevelIds(g.base, g.items.map((it) => it.id))
          g.items = g.items.map((it) => ({ ...it, id: dup.ids[ids.indexOf(it.id)] ?? it.id }))
          g.base = dup.board
          select(g.items.map((it) => it.id), g.boardId)
        }
      }
      applyDrag(g, e)
      return
    }
    if (g.k === "marquee") {
      const dx = e.clientX - g.startX, dy = e.clientY - g.startY
      if (!g.moved && Math.hypot(dx, dy) < 3) return
      g.moved = true
      const o = viewport.current!.getBoundingClientRect()
      const x0 = Math.min(g.startX, e.clientX), y0 = Math.min(g.startY, e.clientY), x1 = Math.max(g.startX, e.clientX), y1 = Math.max(g.startY, e.clientY)
      setMarquee({ x: x0 - o.left, y: y0 - o.top, w: x1 - x0, h: y1 - y0 })
      let best: { boardId: string; ids: string[] } | null = null
      for (const bi of g.info) {
        const wrap = boardEls.current.get(bi.boardId)
        if (!wrap) continue
        const ids = bi.kids.filter((id) => {
          const el = wrap.querySelector(`[data-id="${esc(id)}"]`)
          if (!el) return false
          const r = el.getBoundingClientRect()
          return r.right >= x0 && r.left <= x1 && r.bottom >= y0 && r.top <= y1 && r.width > 0
        })
        if (ids.length && (!best || ids.length > best.ids.length)) best = { boardId: bi.boardId, ids }
      }
      if (best) select([...new Set([...(best.boardId === selectedBoardId ? g.base : []), ...best.ids])], best.boardId)
      else select(g.base)
      return
    }
    if (g.k === "create") {
      const rootEl = boardEls.current.get(g.boardId)?.querySelector("[data-board]")
      if (!rootEl) return
      const o = rootEl.getBoundingClientRect()
      const cur = { x: (e.clientX - o.left) / view.zoom, y: (e.clientY - o.top) / view.zoom }
      if (!g.box && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 4) return
      const box = { x: Math.min(g.start.x, cur.x) - g.origin.x, y: Math.min(g.start.y, cur.y) - g.origin.y, w: Math.abs(cur.x - g.start.x), h: Math.abs(cur.y - g.start.y) }
      g.box = box
      const b = boards.find((x) => x.header.id === g.boardId)!
      setDraft({ x: b.header.x + g.origin.x + box.x, y: b.header.y + g.origin.y + box.y, w: box.w, h: box.h, boardId: g.boardId })
    }
  }

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (viewport.current?.hasPointerCapture(e.pointerId)) viewport.current.releasePointerCapture(e.pointerId)
    const g = gesture.current
    touches.current.delete(e.pointerId)
    if (g?.k === "pinch") {
      // one finger stays down: it goes on moving the canvas from where the two left it
      const rest = [...touches.current.values()][0]
      gesture.current = rest ? { k: "pan", startX: rest.x, startY: rest.y, view } : null
      return
    }
    gesture.current = null
    setGuides([]); setMarks([]); setMarquee(null); setDraft(null)
    if (g?.k === "pan" && g.tap && !g.moved && e.type !== "pointercancel") {
      const hit = g.tap === "none" ? null : g.tap
      if (linkMode) { if (hit && !hit.title) select([hit.id], hit.boardId) }
      else if (hit) select([hit.id], hit.boardId)
      else select([])
    }
    if (g?.k === "drag") {
      if (g.moved && preview) commit(preview)
      else if (g.clickId) select([g.clickId], g.boardId)
    } else if (g?.k === "marquee" && !g.moved) {
      if (g.clickId && g.only) select([g.clickId], g.only)
      else select([])
    } else if (g?.k === "create") {
      const board = boards.find((b) => b.header.id === g.boardId)
      if (board && canEdit) {
        const dflt = g.kind === "TEXT" ? { w: 80, h: 20 } : g.kind === "FRAME" ? { w: 100, h: 100 } : { w: 100, h: 100 }
        const box = g.box && g.box.w >= 4 && g.box.h >= 4 ? g.box : { x: g.start.x - g.origin.x, y: g.start.y - g.origin.y, ...dflt }
        const id = newId(board)
        const node = makeNode(g.kind, box, t(`structure.designCanvasEditor.newName.${g.kind}`), id, g.parent)
        const next = insertNode(board, node)
        if (next !== board) { commit(next); select([id], g.boardId); if (g.kind === "TEXT") setEditing({ id, fresh: true }) }
      }
      setTool("select")
    }
    setPreview(null)
  }

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!canEdit || tool !== "select") return
    // the pointer is captured while pressed, so the event's own target is the viewport: ask the page what is under the pointer
    const hit = hitAt(document.elementFromPoint(e.clientX, e.clientY))
    const r = hit ? byId.get(hit.id) : undefined
    if (r && r.n.type === "TEXT") { select([r.n.id], hit!.boardId); setEditing({ id: r.n.id, fresh: false }) }
  }

  // ---- actions on the selection ----
  const ids = selNodes.map((r) => r.n.id)
  const afterStructure = (next: Board, pick: string[]) => { commit(next); select(pick) }
  const doDelete = () => { if (!canEdit || !activeBoard) return; const next = deleteNodes(activeBoard, ids); if (next !== activeBoard) afterStructure(next, []) }
  const doDuplicate = () => { if (!canEdit || !activeBoard) return; const r = duplicateNodes(activeBoard, ids); if (r.board !== activeBoard) afterStructure(r.board, r.ids) }
  const doCopy = (): boolean => { if (!activeBoard) return false; const c = copyNodes(activeBoard, ids); if (c) canvasClip = c; return !!c }
  const doPaste = () => {
    if (!canEdit || !activeBoard || !canvasClip) return
    const first = primary?.n
    const into = first ? (canHold(first) && !isVirtualId(first.id) && first.p !== undefined ? first.id : first.p ?? activeBoard.nodes[0]!.id) : activeBoard.nodes[0]!.id
    const r = pasteNodes(activeBoard, canvasClip, into)
    if (r.board !== activeBoard) afterStructure(r.board, r.ids)
  }
  const doGroup = () => { if (!canEdit || !activeBoard) return; const r = groupNodes(activeBoard, ids, t("structure.designCanvasEditor.newName.GROUP")); if (r.id) afterStructure(r.board, [r.id]) }
  const doUngroup = () => { if (!canEdit || !activeBoard || ids.length !== 1) return; const r = ungroupNode(activeBoard, ids[0]!); if (r.ids.length) afterStructure(r.board, r.ids) }
  const doAlign = (how: AlignHow) => edit((b) => alignNodes(b, ids, how))
  const doOrder = (dir: 1 | -1) => edit((b) => shiftOrder(b, ids, dir))
  const doSelectAll = () => {
    if (!activeBoard) return
    const parent = primary?.parent ?? activeBoard.nodes[0]!.id
    select(activeBoard.nodes.filter((n) => n.p === parent && n.visible !== false && !n.locked).map((n) => n.id), activeBoard.header.id)
  }
  const onMoveLayers = (moving: string[], parentId: string, index: number | undefined) => {
    if (!activeBoard || !canEdit) return
    edit((b) => moveNodes(b, moving, parentId, index, boxes))
  }

  // ---- keys ----
  const nudge = (dx: number, dy: number) => {
    if (!canEdit || !activeBoard || selNodes.length === 0 || anyVirtual) return
    if (singleRoot) { edit((b) => moveHeader(b, b.header.x + dx, b.header.y + dy)); return }
    edit((b) => {
      let out = b
      selNodes.forEach((r, i) => {
        if (flowSel[i] || r.parent === null) return
        const d = parentSpaceDelta(lins[i]!, dx, dy)
        out = setFields(out, r.n.id, { x: round2((r.n.x ?? 0) + d.x), y: round2((r.n.y ?? 0) + d.y) })
      })
      return out
    })
  }
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const tag = (e.target as HTMLElement).tagName
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || editing) return
    const mod = e.metaKey || e.ctrlKey
    const key = e.key.toLowerCase()
    if (e.key === " ") { space.current = true; e.preventDefault(); return }
    if (mod && key === "z") { e.preventDefault(); if (e.shiftKey) p.onRedo(); else p.onUndo(); return }
    if (mod && key === "y") { e.preventDefault(); p.onRedo(); return }
    if (mod && e.key === "0") { e.preventDefault(); fit(); return }
    if (mod && (e.key === "=" || e.key === "+")) { e.preventDefault(); setView((v) => zoomAt(v, clampZoom(v.zoom * 1.25), { x: size.w / 2, y: size.h / 2 })); return }
    if (mod && e.key === "-") { e.preventDefault(); setView((v) => zoomAt(v, clampZoom(v.zoom / 1.25), { x: size.w / 2, y: size.h / 2 })); return }
    if (mod && key === "a") { e.preventDefault(); doSelectAll(); return }
    if (mod && key === "d") { e.preventDefault(); doDuplicate(); return }
    if (mod && key === "c") { if (doCopy()) e.preventDefault(); return }
    if (mod && key === "x") { if (doCopy()) { e.preventDefault(); doDelete() } return }
    if (mod && key === "v") { if (canvasClip) { e.preventDefault(); doPaste() } return }
    if (mod && key === "g") { e.preventDefault(); if (e.shiftKey) doUngroup(); else doGroup(); return }
    if (mod && e.key === "]") { e.preventDefault(); doOrder(1); return }
    if (mod && e.key === "[") { e.preventDefault(); doOrder(-1); return }
    if (mod && e.shiftKey && key === "h") { e.preventDefault(); patchEach((n) => ({ visible: n.visible === false })); return }
    if (mod && e.shiftKey && key === "l") { e.preventDefault(); patchEach((n) => ({ locked: !n.locked })); return }
    if (e.shiftKey && !mod && e.key === "A") { e.preventDefault(); patchEach((n) => (n.type === "FRAME" || n.type === "COMPONENT" ? { layoutMode: n.layoutMode === "VERTICAL" || n.layoutMode === "HORIZONTAL" ? "NONE" : "VERTICAL" } : {})); return }
    if (e.shiftKey && !mod && e.key === "!") { e.preventDefault(); fit(); return }
    if (e.shiftKey && !mod && e.key === "@") { e.preventDefault(); fitSelection(); return }
    if (e.key === "Escape") { if (tool !== "select") setTool("select"); else select([]); return }
    if (e.key === "Delete" || e.key === "Backspace") { if (selNodes.length) { e.preventDefault(); doDelete() } return }
    if (e.key === "Enter" && selNodes.length === 1 && selNodes[0]!.n.type === "TEXT" && canEdit) { e.preventDefault(); setEditing({ id: selNodes[0]!.n.id, fresh: false }); return }
    if (!mod && !e.altKey && !e.shiftKey && KEY_TOOL[key] && (canEdit || KEY_TOOL[key] === "select")) { setTool(KEY_TOOL[key]!); return }
    const step = e.shiftKey ? 10 : 1
    const dir = e.key === "ArrowLeft" ? [-step, 0] : e.key === "ArrowRight" ? [step, 0] : e.key === "ArrowUp" ? [0, -step] : e.key === "ArrowDown" ? [0, step] : null
    if (dir && selNodes.length) { e.preventDefault(); nudge(dir[0]!, dir[1]!) }
  }
  const onKeyUp = (e: ReactKeyboardEvent<HTMLDivElement>) => { if (e.key === " ") space.current = false }

  // ---- overlay ----
  const activeHeader = activeBoard ? live(activeBoard).header : null
  const toScreen = (b: Box): Box => {
    const o = worldToScreen(view, { x: (activeHeader?.x ?? 0) + b.x, y: (activeHeader?.y ?? 0) + b.y })
    return { x: o.x, y: o.y, w: b.w * view.zoom, h: b.h * view.zoom }
  }
  const selBoxes = sel.map((id) => boxes.get(id)).filter((b): b is Box => !!b)
  const unionBox = selBoxes.length ? unionOf(selBoxes) : null
  const sb = unionBox ? toScreen(unionBox) : null
  const flowChild = !!primary && flowSel[0] === true
  const handleStyle = (h: Handle): CSSProperties => {
    const pt = handlePoints({ x: 0, y: 0, w: sb?.w ?? 0, h: sb?.h ?? 0 })[h]
    return { left: pt.x - 4, top: pt.y - 4 }
  }
  // handles that would cover what they belong to are left out: corners need room both ways, a side needs room along it
  const showHandle = (h: Handle): boolean => {
    if (!sb) return false
    if (h.length === 2) return sb.w >= MIN_SIDE && sb.h >= MIN_SIDE
    return h === "n" || h === "s" ? sb.w >= 3 * MIN_SIDE : sb.h >= 3 * MIN_SIDE
  }
  const showChip = !!sb && Math.min(sb.w, sb.h) >= 24
  const percent = Math.round(view.zoom * 100)
  const multi = selNodes.length > 1
  const sizeText = unionBox ? `${Math.round(!multi && (transformed || !primary) ? primary?.n.w ?? 0 : unionBox.w)} × ${Math.round(!multi && (transformed || !primary) ? primary?.n.h ?? 0 : unionBox.h)}` : ""
  const virtual = anyVirtual
  const notes = [p.readOnly ? t("structure.designCanvas.panel.readOnly") : null, activeBoard && p.v1.has(activeBoard.header.id) ? t("structure.designCanvas.v1Board") : null, virtual ? t("structure.designCanvas.panel.instance") : flowChild ? t("structure.designCanvas.panel.flow") : null].filter((x): x is string => !!x)
  const clean = p.dirty.size === 0
  const status = activeBoard?.header.status

  // numbers of the inspector: one node shows its own; several show the box they span and move or scale together
  const applySpan = (to: Box) => {
    if (!unionBox || !activeBoard) return
    const m = itemsFor(selNodes.map((r) => r.n.id), activeBoard, boxes)
    const items = m.items.filter((it) => !isVirtualId(it.id))
    if (!items.length) return
    const resize = Math.abs(to.w - unionBox.w) > 0.001 || Math.abs(to.h - unionBox.h) > 0.001
    edit((b) => applyItems(b, items, unionOf(items.map((it) => it.startBox)), to, resize))
  }
  const single = selNodes.length === 1 ? primary : undefined
  const geom = !primary ? null : multi ? {
    x: unionBox ? round2(unionBox.x) : undefined, y: unionBox ? round2(unionBox.y) : undefined, w: unionBox ? round2(unionBox.w) : undefined, h: unionBox ? round2(unionBox.h) : undefined,
    xyDisabled: virtual || flowSel.some(Boolean) || selNodes.some((r) => r.parent === null), whDisabled: virtual || transformed || flowSel.some(Boolean) || selNodes.some((r) => r.parent === null),
    setX: (v: number) => unionBox && applySpan({ ...unionBox, x: v }), setY: (v: number) => unionBox && applySpan({ ...unionBox, y: v }),
    setW: (v: number) => unionBox && applySpan({ ...unionBox, w: Math.max(1, v) }), setH: (v: number) => unionBox && applySpan({ ...unionBox, h: Math.max(1, v) }),
  } : {
    x: singleRoot ? activeHeader?.x : flowChild || virtual ? boxes.get(primary.n.id)?.x : primary.n.x,
    y: singleRoot ? activeHeader?.y : flowChild || virtual ? boxes.get(primary.n.id)?.y : primary.n.y,
    w: transformed ? primary.n.w : boxes.get(primary.n.id)?.w ?? primary.n.w,
    h: transformed ? primary.n.h : boxes.get(primary.n.id)?.h ?? primary.n.h,
    xyDisabled: flowChild || virtual, whDisabled: virtual,
    setX: (v: number) => edit((b) => (singleRoot ? moveHeader(b, v, b.header.y) : setFields(b, primary.n.id, { x: v }))),
    setY: (v: number) => edit((b) => (singleRoot ? moveHeader(b, b.header.x, v) : setFields(b, primary.n.id, { y: v }))),
    setW: (v: number) => edit((b) => setFields(b, primary.n.id, { w: v, layoutSizingHorizontal: "FIXED" })),
    setH: (v: number) => edit((b) => setFields(b, primary.n.id, { h: v, layoutSizingVertical: "FIXED", ...(primary.n.type === "TEXT" && primary.n.style ? { style: { ...primary.n.style, textAutoResize: "NONE" as const } } : {}) })),
  }

  // ---- text on the canvas ----
  const editNode = editing ? byId.get(editing.id)?.n : undefined
  const editBox = editing ? boxes.get(editing.id) : undefined
  const editRef = useRef<HTMLTextAreaElement | null>(null)
  const cancelled = useRef(false)
  useEffect(() => { if (editing && editBox) { editRef.current?.focus(); editRef.current?.select() } }, [editing?.id, !!editBox]) // eslint-disable-line react-hooks/exhaustive-deps
  const finishEdit = (value: string | null) => {
    const cur = editing
    setEditing(null)
    if (!cur || value === null || !activeBoard) return
    if (cur.fresh && value.trim() === "") { const next = deleteNodes(activeBoard, [cur.id]); if (next !== activeBoard) { commit(next); select([]) } return }
    edit((b) => setText(b, cur.id, value))
  }

  // ---- the board list ----
  const addBoard = (kind: DeviceKind) => {
    setAddOpen(false)
    if (!p.onAddBoard || !page) return
    const spec = DEVICE_SIZES[kind]
    const id = newId({ header: { id: "", name: "", page: "", x: 0, y: 0 }, nodes: doc.boards.flatMap((b) => b.nodes) } as Board)
    const right = Math.max(0, ...pageBoards.map((b) => b.header.x + (b.nodes[0]?.w ?? 0)))
    const top = pageBoards.length ? Math.min(...pageBoards.map((b) => b.header.y)) : 0
    const root = { id, type: "FRAME", name: t("structure.designCanvasEditor.newName.board", { n: pageBoards.length + 1 }), x: 0, y: 0, w: spec.w, h: spec.h, fills: [{ type: "SOLID", color: "$bg" }], clipsContent: true } as unknown as CanvasNode
    const board: Board = { header: { id, name: root.name, page: page.id, x: right + (pageBoards.length ? 120 : 0), y: top, dev: spec.dev, status: "draft" }, nodes: [root] }
    p.onAddBoard(board)
    select([id], id)
    setDevice("all")
    setTimeout(() => setView((v) => v), 0)
  }

  const askChip = selNodes.length === 0 ? null : multi ? ke("many", { count: selNodes.length }) : primary!.n.name
  const sendAsk = async (text: string): Promise<boolean> => {
    if (!p.onAsk || !activeBoard) return false
    const message = buildAskMessage(text, { boardId: activeBoard.header.id, boardName: activeBoard.header.name, device: activeBoard.header.dev, nodes: selNodes.map((r) => ({ id: r.n.id, name: r.n.name, type: r.n.type })) }, { screen: ke("askScreen"), selected: ke("askSelected"), none: ke("askNone"), more: ke("askMore") })
    return p.onAsk(message)
  }
  const suggestions = selNodes.length ? [ke("suggest.bigger"), ke("suggest.align"), ke("suggest.color")] : [ke("suggest.screen"), ke("suggest.tablet")]
  const previewHint = tool !== "select" ? ke(`hint.${tool}`) : null

  const qaLines = activeBoard && !p.v1.has(activeBoard.header.id) ? boardQaLines(live(activeBoard)) : undefined
  // the screen's own panel: whole when nothing is picked, its head and checks over the sections when the screen itself is
  const boardPanel = (brief: boolean) => (activeBoard ? (
          <BoardPanel
            name={activeBoard.header.name}
            w={activeBoard.nodes[0]?.w ?? 0}
            h={activeBoard.nodes[0]?.h ?? 0}
            device={activeBoard.header.dev ? `${ke(`device.${kindOf(activeBoard.header.dev)}`)} ${DEVICE_SIZES[kindOf(activeBoard.header.dev)].w}` : undefined}
            status={activeBoard.header.status}
            dirty={p.dirty.has(activeBoard.header.id)}
            canEdit={canEdit}
            brief={brief}
            qa={qaLines}
            onOpenChecks={() => setInspTab("checks")}
            onRename={(v) => edit((b) => ({ ...b, header: { ...b.header, name: v }, nodes: b.nodes.map((n, i) => (i === 0 ? { ...n, name: v } : n)) }))}
            onSize={(w, h) => edit((b) => (b.nodes[0] ? setFields(b, b.nodes[0].id, { w, h, layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED" }) : b))}
          />
  ) : null)

  const zoomBy = (f: number) => setView((v) => zoomAt(v, clampZoom(v.zoom * f), { x: size.w / 2, y: size.h / 2 }))
  // how far the page is: approved screens of all (only where approving is possible)
  const approvedCount = p.onApprove && boards.length > 1 ? boards.filter((b) => b.header.status === "approved").length : null
  const qaOpen = qaLines ? qaLines.filter((l) => l.state === "bad" || l.state === "warn" || l.state === "stale").length : 0
  const askChecks = p.onAsk && activeBoard && !p.readOnly ? () => void sendAsk(ke("qa.askPrompt")) : undefined
  // a bar that floats over the canvas: 36 px high, radius 12, padding 4, so its 28 px controls of radius 8 are concentric with it.
  // The height is a minimum: the phone shell grows every control to its 44 px target, and the bar grows around them (52 px).
  const pill = "flex min-h-9 items-center gap-0.5 rounded-lg bg-background p-1 shadow-md ring-1 ring-border"
  // 28 px wide; written so, because the phone shell leaves a `w-7` button small and these have to grow with the text buttons beside them
  const iconBtn = "w-[1.75rem]"
  const sectionRow = "flex h-8 flex-shrink-0 items-center gap-1 pl-3 pr-1.5"
  const sectionWord = "min-w-0 flex-1 truncate text-[0.6875rem] font-medium text-muted-foreground"
  const showChecks = inspTab === "checks" && !!qaLines && !linkMode
  const inspTabBtn = (on: boolean) => cn("flex h-7 flex-shrink-0 items-center gap-1.5 rounded-md px-2 text-caption", on ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground")

  return (
    <div ref={rootEl} className="relative flex h-full min-h-0 min-w-0 outline-none" data-testid={p.testId ?? "canvas-editor"} data-canvas-root data-compact={compact ? "1" : undefined} onKeyDown={onKeyDown} onKeyUp={onKeyUp} tabIndex={0}>
      <style>{p.fontCss}</style>
      {compact && leftOpen ? <button type="button" className="absolute inset-0 z-[35] cursor-default bg-black/30" onClick={() => setSheet(null)} aria-label={ke("closePanel")} data-testid="canvas-scrim" /> : null}

      {/* the left panel: the pages, then the screens of the page as a tree whose rows unfold into their layers */}
      {leftOpen ? (
      <aside className={cn("flex min-w-0 flex-shrink-0 flex-col", compact ? "absolute inset-y-0 left-0 z-40 w-[min(280px,86%)] bg-background shadow-xl ring-1 ring-border" : "w-[240px] border-r border-border")} data-testid="canvas-layers">
        <div className="flex h-10 flex-shrink-0 items-center gap-1 pl-3 pr-1.5">
          <p className="min-w-0 flex-1 truncate text-caption font-medium text-foreground">{t("structure.designCanvas.boards")}<span className="ml-1.5 font-normal tabular-nums text-muted-foreground" data-testid="canvas-board-count">{boards.length}</span></p>
          <button type="button" className={cn(headerBtn, "w-7")} onClick={() => togglePanel("left")} title={ke("hidePanel")} aria-label={ke("hidePanel")} data-testid="canvas-hide-left">{compact ? <X {...headerIcon} /> : <PanelLeft {...headerIcon} />}</button>
        </div>
        <div className="flex max-h-[38%] flex-shrink-0 flex-col border-t border-border pb-1" data-testid="canvas-pages-box">
          <div className={sectionRow}><h3 className={sectionWord}>{ke("pages")}</h3></div>
          <div className="min-h-0 overflow-y-auto" role="listbox" aria-label={ke("pages")} data-testid="canvas-pages">
            {pages.map((pg) => {
              const on = pg.id === page?.id
              return (
                <button key={pg.id} type="button" role="option" aria-selected={on} onClick={() => { setPageId(pg.id); select([]) }} className={cn("flex h-8 w-full items-center gap-2 pl-3 pr-2.5 text-left text-meta", on ? "bg-foreground/[0.08] font-medium text-foreground" : "text-foreground/80 hover:bg-foreground/[0.05]")} data-testid="canvas-page" data-page={pg.id}>
                  <span className="min-w-0 flex-1 truncate">{pg.name}</span>
                  <span className="flex-shrink-0 font-normal tabular-nums text-muted-foreground">{doc.boards.filter((b) => b.header.page === pg.id).length}</span>
                </button>
              )
            })}
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col border-t border-border" data-testid="canvas-boards">
          <div className={sectionRow}>
            <h3 className={sectionWord}>{t("structure.designCanvas.layers")}</h3>
            {kinds.length > 1 ? (
              <div className="flex flex-shrink-0 items-center gap-0.5" role="group" aria-label={ke("device.label")} data-testid="canvas-devices">
                {(["phone", "tablet", "web"] as const).filter((k) => kinds.includes(k)).map((k) => { const I = DEVICE_ICON[k]; return (
                  <button key={k} type="button" aria-pressed={deviceNow === k} onClick={() => setDevice(deviceNow === k ? "all" : k)} title={`${ke(`device.${k}`)} ${DEVICE_SIZES[k].w}`} aria-label={ke(`device.${k}`)} className={cn("flex h-6 w-6 items-center justify-center rounded", deviceNow === k ? "bg-foreground/[0.1] text-foreground" : "text-muted-foreground hover:bg-foreground/[0.06]")} data-testid={`canvas-device-${k}`}><I className="h-3.5 w-3.5" /></button>
                ) })}
              </div>
            ) : null}
            {p.onAddBoard && !p.readOnly ? (
              <span className="relative flex-shrink-0">
                <button type="button" className={cn(headerBtn, "h-6 w-6", addOpen && "bg-foreground/[0.1] text-foreground")} onClick={() => setAddOpen(!addOpen)} title={ke("addBoard")} aria-label={ke("addBoard")} aria-expanded={addOpen} data-testid="canvas-board-add"><Plus className="h-4 w-4" strokeWidth={2} /></button>
                {addOpen ? (
                  <span className="absolute right-0 top-full z-30 mt-1 flex w-44 flex-col rounded-lg bg-popover p-1 shadow-lg ring-1 ring-border" data-testid="canvas-board-add-menu">
                    {(["phone", "web", "tablet"] as const).map((k) => { const I = DEVICE_ICON[k]; return <button key={k} type="button" className="flex h-8 items-center gap-2 rounded-md px-2 text-caption text-foreground hover:bg-foreground/[0.08]" onClick={() => addBoard(k)} data-testid={`canvas-board-add-${k}`}><I className="h-4 w-4 flex-shrink-0 text-foreground/70" />{ke(`device.${k}`)}<span className="ml-auto text-meta tabular-nums text-muted-foreground">{DEVICE_SIZES[k].w}</span></button> })}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto pb-1" data-testid="canvas-board-list">
            {listBoards.map((b) => {
              const Dev = DEVICE_ICON[kindOf(b.header.dev)]
              const active = b.header.id === selectedBoardId
              const open = active && !folded
              const st = b.header.status
              const picked = active && sel.length <= 1 && (sel.length === 0 || sel[0] === b.header.id || sel[0] === b.nodes[0]?.id)
              return (
                <div key={b.header.id} data-testid="canvas-board-row" data-active={active ? "1" : undefined}>
                  <div className={cn("group flex h-8 items-center gap-1 pl-1.5 pr-2.5 text-meta", picked ? "bg-foreground/[0.1] text-foreground" : active ? "text-foreground" : "text-foreground/80 hover:bg-foreground/[0.05]")} data-status={st} data-layer-id={open ? b.nodes[0]?.id : undefined} onClick={(e) => { if (e.target === e.currentTarget && b.nodes[0]) select([b.nodes[0].id], b.header.id) }}>
                    <button type="button" className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground" onClick={() => { if (active) setFolded(!folded); else { setFolded(false); focusBoard(b) } }} aria-expanded={open} aria-label={ke(open ? "fold" : "unfold")} data-testid="canvas-board-fold">
                      {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    </button>
                    <Dev className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" aria-hidden />
                    <button type="button" className={cn("h-full min-w-0 flex-1 truncate text-left", active && "font-medium")} onClick={() => { focusBoard(b); if (compact) setSheet(null) }} onDoubleClick={() => setFolded(false)} title={`${b.header.name} · ${Math.round(b.nodes[0]?.w ?? 0)} × ${Math.round(b.nodes[0]?.h ?? 0)}`} data-testid="canvas-board-chip">{b.header.name}</button>
                    {open && resolved.length > 2 ? <button type="button" className="hidden h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground group-hover:flex" onClick={() => setFoldAllKey((n) => n + 1)} title={ke("unfoldAll")} aria-label={ke("unfoldAll")} data-testid="canvas-layers-unfold"><ChevronsUpDown className="h-3.5 w-3.5" /></button> : null}
                    {p.dirty.has(b.header.id) ? <span className="flex-shrink-0 text-muted-foreground" title={ke("boardDirty")}>•</span> : null}
                    {st === "approved" ? <Check className="h-3.5 w-3.5 flex-shrink-0 text-emerald-600 dark:text-emerald-500" aria-label={t("structure.designCanvas.status.approved")} /> : st === "review" ? <span className="mx-1 h-1.5 w-1.5 flex-shrink-0 rounded-full bg-amber-500" title={t("structure.designCanvas.status.review")} aria-label={t("structure.designCanvas.status.review")} role="img" /> : null}
                  </div>
                  {open ? (
                    <LayersPanel
                      embedded
                      foldAllKey={foldAllKey}
                      rows={resolved}
                      selected={sel}
                      canEdit={canEdit}
                      onSelect={(id, additive) => { if (additive && sel.length && selectedBoardId) select(sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]); else select([id], selectedBoardId) }}
                      onToggleVisible={(id, visible) => edit((x) => setFields(x, id, { visible }))}
                      onToggleLock={(id, locked) => edit((x) => setFields(x, id, { locked }))}
                      onRename={(id, name) => edit((x) => renameNode(x, id, name))}
                      onMove={onMoveLayers}
                    />
                  ) : null}
                </div>
              )
            })}
          </div>
        </div>
        <div className="flex h-8 flex-shrink-0 items-center gap-2 overflow-hidden whitespace-nowrap border-t border-border px-3 text-[0.6875rem] text-muted-foreground" data-testid="canvas-status">
          <span className="flex-shrink-0 tabular-nums" data-testid={p.dirty.size ? "canvas-unsaved" : "canvas-saved"}>{p.dirty.size ? ke("unsaved", { count: p.dirty.size }) : t("structure.designCanvas.saved")}</span>
          {approvedCount !== null ? <span className="ml-auto min-w-0 truncate tabular-nums" title={ke("approvedOf", { done: approvedCount, total: boards.length })} data-testid="canvas-progress">{ke("approvedOf", { done: approvedCount, total: boards.length })}</span> : null}
        </div>
      </aside>
      ) : null}

      <div className={cn("flex min-h-0 min-w-0 flex-1", compact ? "flex-col" : "flex-row")}>
      {/* the canvas: nothing but the drawing, with the floating strips over its corners and the tool pill over its bottom */}
      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden" data-testid="canvas-surface">
          <div
            ref={viewport}
            className="absolute inset-0 touch-none select-none overflow-hidden bg-muted/60 outline-none"
            style={{ cursor: space.current ? "grab" : tool !== "select" ? "crosshair" : undefined, backgroundImage: "radial-gradient(circle, rgba(120,124,132,.38) 1px, transparent 1.4px)", backgroundSize: `${view.zoom * 24 < 10 ? view.zoom * 96 : view.zoom * 24}px ${view.zoom * 24 < 10 ? view.zoom * 96 : view.zoom * 24}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onDoubleClick={onDoubleClick}
            data-testid="canvas-viewport"
            data-tool={tool}
          >
            <div className="absolute left-0 top-0" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`, transformOrigin: "0 0" }} data-testid="canvas-world" data-zoom={view.zoom}>
              {boards.map((board) => {
                const lb = live(board)
                const w = lb.nodes[0]?.w ?? 0
                const st = lb.header.status
                const active = board.header.id === selectedBoardId
                const caption = `${lb.header.name} ${Math.round(w)}${st ? ` · ${t(`structure.designCanvas.status.${st}`)}` : ""}${p.dirty.has(board.header.id) ? " •" : ""}`
                // the name has the board's width and the gap to the next one; when that is too little to read, only the picked board is named
                const room = (w + 56) * view.zoom
                return (
                  <div key={board.header.id} data-board-wrap={board.header.id} ref={(el) => { if (el) boardEls.current.set(board.header.id, el); else boardEls.current.delete(board.header.id) }} className={cn("absolute shadow-sm", active && "z-[1]")} style={{ left: lb.header.x, top: lb.header.y, width: w, height: lb.nodes[0]?.h ?? 0 }}>
                    {active || room >= 72 ? (
                      <div className={cn("absolute bottom-full left-0 mb-1.5 flex cursor-default items-center gap-1 whitespace-nowrap text-meta", active ? "font-medium text-foreground" : "text-muted-foreground")} style={{ transform: `scale(${1 / view.zoom})`, transformOrigin: "left bottom", maxWidth: active ? undefined : room }} title={caption} data-board-title data-status={st}>
                        {st === "approved" ? <Check className="h-3 w-3 flex-shrink-0 text-emerald-600" aria-hidden /> : st === "review" ? <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-amber-500" aria-hidden /> : null}
                        <span className="block min-w-0 truncate">{lb.header.name}</span>
                        {p.dirty.has(board.header.id) ? <span className="flex-shrink-0 text-muted-foreground" aria-hidden>•</span> : null}
                      </div>
                    ) : null}
                    {isVisible(board) ? <RNodeView node={treeFor(board)} /> : null}
                  </div>
                )
              })}
            {linkMode ? (
              <LinksOverlay
                arrows={arrows}
                dangling={danglingMarks}
                zoom={view.zoom}
                selected={selectedLink}
                onSelect={selectLink}
                labelOf={(l) => labelOfNode(liveBoards.find((b) => b.header.id === l.board)!, l.node) || l.nodeName}
                targetOf={(l) => liveBoards.find((b) => b.header.id === l.toBoard)?.header.name ?? ""}
                pick={pickThen ? { boards: boards.flatMap((b) => { const box = boardBoxOf(b.header.id); return box ? [{ id: b.header.id, name: b.header.name, box }] : [] }), onPick: (id) => { const f = pickThen.run; setPickThen(null); f(id) }, onCancel: () => setPickThen(null) } : null}
              />
            ) : null}
            </div>
            {selBoxes.length > 1 ? selBoxes.map((b, i) => { const s = toScreen(b); return <span key={i} className="pointer-events-none absolute border border-[#0a4dff]/60 dark:border-[#7b95ff]/60" style={{ left: s.x, top: s.y, width: s.w, height: s.h }} /> }) : null}
            {sb && sel.length ? (
              <div className="pointer-events-none absolute border border-[#0a4dff] shadow-[0_0_0_1px_rgba(255,255,255,0.92)] dark:border-[#7b95ff]" style={{ left: sb.x, top: sb.y, width: sb.w, height: sb.h }} data-testid="canvas-selection" data-count={sel.length}>
                {canEdit && !transformed && !virtual && !(tool !== "select")
                  ? HANDLES.filter(showHandle).map((h) => <span key={h} data-handle={h} className={HANDLE_CLASS} style={{ ...handleStyle(h), cursor: `${h}-resize` }} />)
                  : null}
                {showChip ? <span className="absolute left-1/2 top-full mt-1 -translate-x-1/2 whitespace-nowrap rounded bg-[#0a4dff] px-1 text-meta text-white" data-testid="canvas-size-label">{sizeText}</span> : null}
              </div>
            ) : null}
            {guides.map((g, i) => {
              const b = boards.find((x) => x.header.id === g.boardId)
              const o = { x: b?.header.x ?? 0, y: b?.header.y ?? 0 }
              const a = worldToScreen(view, g.axis === "x" ? { x: o.x + g.at, y: o.y + g.from } : { x: o.x + g.from, y: o.y + g.at })
              const len = (g.to - g.from) * view.zoom
              return <span key={i} className="pointer-events-none absolute bg-[#ff3b81]" style={g.axis === "x" ? { left: a.x, top: a.y, width: 1, height: len } : { left: a.x, top: a.y, width: len, height: 1 }} data-testid="canvas-guide" />
            })}
            {marks.map((m, i) => {
              const b = boards.find((x) => x.header.id === m.boardId)
              const o = { x: b?.header.x ?? 0, y: b?.header.y ?? 0 }
              const a = worldToScreen(view, { x: o.x + m.x1, y: o.y + m.y1 }), z = worldToScreen(view, { x: o.x + m.x2, y: o.y + m.y2 })
              const horizontal = Math.abs(m.y1 - m.y2) < 0.001
              return (
                <span key={i} className="pointer-events-none absolute" style={{ left: Math.min(a.x, z.x), top: Math.min(a.y, z.y), width: horizontal ? Math.abs(z.x - a.x) : 1, height: horizontal ? 1 : Math.abs(z.y - a.y) }} data-testid="canvas-distance">
                  <span className="absolute inset-0 bg-[#ff3b81]" />
                  <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-sm bg-[#ff3b81] px-1 text-[10px] leading-4 tabular-nums text-white" data-testid="canvas-distance-label">{m.label}</span>
                </span>
              )
            })}
            {marquee ? <span className="pointer-events-none absolute border border-[#0a4dff] bg-[#0a4dff]/10 dark:border-[#7b95ff]" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} data-testid="canvas-marquee" /> : null}
            {draft ? (() => { const s = worldToScreen(view, { x: draft.x, y: draft.y }); return <span className="pointer-events-none absolute border border-dashed border-[#0a4dff] bg-[#0a4dff]/10" style={{ left: s.x, top: s.y, width: draft.w * view.zoom, height: draft.h * view.zoom }} data-testid="canvas-draft" /> })() : null}
            {markers.map((m, i) => (
              <button key={m.id} type="button" className="absolute z-[5] flex h-4 min-w-4 -translate-y-1/2 translate-x-[-2px] items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-medium leading-none text-white shadow ring-1 ring-white" style={{ left: m.x, top: m.y }} title={m.note} aria-label={`${ke("note")}: ${m.note}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => { select([m.id], m.boardId); setNoteFocus((n) => n + 1) }} data-testid="canvas-note-marker">{i + 1}</button>
            ))}
            {editing && editNode && editBox ? (() => {
              const s = toScreen(editBox)
              const st = editNode.style ?? {}
              const fs = (st.fontSize ?? 14) * view.zoom
              const lh = st.lineHeightPx ? st.lineHeightPx * view.zoom : undefined
              const color = resolver.hex((editNode.fills ?? []).find((f) => f.type === "SOLID")?.color) ?? "#16181d"
              return (
                <textarea
                  ref={editRef}
                  defaultValue={editNode.characters ?? ""}
                  className="absolute z-[6] resize-none overflow-hidden border border-[#0a4dff] bg-background/90 p-0 outline-none"
                  style={{ left: s.x, top: s.y, width: Math.max(s.w, 48), height: Math.max(s.h, fs * 1.3), fontFamily: "'PT Sans'", fontSize: fs, fontWeight: st.fontWeight ?? 400, lineHeight: lh ? `${lh}px` : "normal", textAlign: (st.textAlignHorizontal ?? "LEFT").toLowerCase() as CSSProperties["textAlign"], color, whiteSpace: st.textAutoResize === "WIDTH_AND_HEIGHT" ? "pre" : "pre-wrap" }}
                  onPointerDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    e.stopPropagation()
                    if (e.key === "Escape") { cancelled.current = true; e.currentTarget.blur() }
                    else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.blur()
                  }}
                  onBlur={(e) => { const v = e.currentTarget.value; if (cancelled.current) { cancelled.current = false; finishEdit(editing.fresh ? "" : null); return } finishEdit(v) }}
                  data-testid="canvas-text-editor"
                />
              )
            })() : null}
          </div>

          {/* top left: the folded layers panel comes back from here */}
          {!leftOpen ? (
            <div className={cn(pill, "absolute left-3 top-3 z-30")}>
              <button type="button" className={cn(headerBtn, "gap-1.5 pl-1.5 pr-2 text-caption")} onClick={() => togglePanel("left")} title={ke("panelLeft")} aria-label={ke("panelLeft")} data-testid="canvas-open-left"><PanelLeft {...headerIcon} />{t("structure.designCanvas.layers")}</button>
            </div>
          ) : null}
          {/* top right: the zoom, the screen's own action and a menu of everything rare, each by its name */}
          <div ref={toolbarEl} className={cn(pill, "absolute right-3 top-3 z-30 max-w-[calc(100%-24px)]")} data-testid="canvas-toolbar">
            {compact ? null : (
              <>
                <button type="button" className={cn(headerBtn, iconBtn)} onClick={p.onUndo} disabled={!p.canUndo} title={t("structure.designCanvas.undo")} aria-label={t("structure.designCanvas.undo")} data-testid="canvas-undo"><Undo2 {...headerIcon} /></button>
                <button type="button" className={cn(headerBtn, iconBtn)} onClick={p.onRedo} disabled={!p.canRedo} title={t("structure.designCanvas.redo")} aria-label={t("structure.designCanvas.redo")} data-testid="canvas-redo"><Redo2 {...headerIcon} /></button>
                <span className="mx-1 h-4 w-px flex-shrink-0 bg-border" aria-hidden />
              </>
            )}
            {compact && !clean ? null : (
              <TextMenu label={<span className="tabular-nums" data-testid="canvas-zoom">{percent}%</span>} title={ke("zoom")} testId="canvas-zoom-menu" align="end" width={184} className="text-caption">
                {(close) => (
                  <>
                    <MenuRow label={t("structure.designCanvas.fit")} onSelect={() => { close(); fit() }} testId="canvas-fit" />
                    <MenuRow label={ke("zoomScreen")} disabled={!activeBoard} onSelect={() => { close(); if (activeBoard) focusBoard(activeBoard) }} testId="canvas-zoom-screen" />
                    <MenuRow label="100%" onSelect={() => { close(); setView((v) => zoomAt(v, 1, { x: size.w / 2, y: size.h / 2 })) }} testId="canvas-zoom-100" />
                    <MenuLine />
                    <MenuRow label={t("structure.designCanvas.zoomIn")} onSelect={() => zoomBy(1.25)} testId="canvas-zoom-in" />
                    <MenuRow label={t("structure.designCanvas.zoomOut")} onSelect={() => zoomBy(1 / 1.25)} testId="canvas-zoom-out" />
                  </>
                )}
              </TextMenu>
            )}
            {p.onSave && (!clean || p.saving) && !p.readOnly ? (
              <button type="button" className={cn(headerBtn, "px-2.5 text-caption text-foreground")} onClick={p.onSave} disabled={clean || p.saving} title={ke("unsaved", { count: p.dirty.size })} data-testid="canvas-save">
                {p.saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}{t("structure.designCanvas.save")}
              </button>
            ) : null}
            {p.onApprove && activeBoard && !p.v1.has(activeBoard.header.id) ? (
              <button type="button" disabled={p.readOnly || p.saving} onClick={() => p.onApprove!(activeBoard.header.id, status !== "approved")} title={p.readOnly ? t("structure.designCanvas.ownerOnly") : `${status === "approved" ? ke("unapproveTitle") : ke("approveTitle")}: ${activeBoard.header.name}`} className={cn("flex h-7 flex-shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 text-caption font-medium disabled:opacity-50", status === "approved" ? "bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.12]" : "bg-primary text-primary-foreground hover:bg-primary/90")} data-testid="canvas-approve" data-approved={status === "approved"}>
                {status === "approved" ? <><Check className="h-3.5 w-3.5 flex-shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={2.25} />{ke("approved")}</> : ke("approve")}
              </button>
            ) : null}
            {!rightOpen ? <button type="button" className={cn(headerBtn, iconBtn)} onClick={() => togglePanel("right")} title={ke("panelRight")} aria-label={ke("panelRight")} data-testid="canvas-open-right"><PanelRight {...headerIcon} /></button> : null}
            <span className="relative flex flex-shrink-0">
              <TextMenu label={<MoreHorizontal {...headerIcon} strokeWidth={2.5} />} title={ke("more")} testId="canvas-more" align="end" chevron={false} width={236} className={cn(iconBtn, "text-foreground")}>
                {(close) => (
                  <>
                    <MenuRow label={ke("panelLeft")} checked={leftOpen} onSelect={() => { close(); togglePanel("left") }} testId="canvas-toggle-left" />
                    <MenuRow label={ke("panelRight")} checked={rightOpen} onSelect={() => { close(); togglePanel("right") }} testId="canvas-toggle-right" />
                    <MenuLine />
                    {compact ? (
                      <>
                        <MenuRow label={t("structure.designCanvas.undo")} disabled={!p.canUndo} onSelect={p.onUndo} />
                        <MenuRow label={t("structure.designCanvas.redo")} disabled={!p.canRedo} onSelect={p.onRedo} />
                        <MenuLine />
                      </>
                    ) : null}
                    {p.onBack ? <MenuRow label={t("structure.designCanvas.back")} onSelect={() => { close(); p.onBack!() }} testId="canvas-back" /> : null}
                    <MenuRow label={t("structure.designCanvasLinks.mode")} checked={linkMode} onSelect={() => { close(); setLinkMode((x) => !x); setPickThen(null) }} testId="canvas-links-toggle" />
                    <MenuRow label={t("structure.designCanvas.themeDark")} checked={theme === "dark"} onSelect={() => { close(); p.onTheme(theme === "dark" ? "light" : "dark") }} testId="canvas-theme" />
                    {p.menuActions?.length ? <MenuLine /> : null}
                    {p.menuActions?.map((a) => <MenuRow key={a.id} label={a.label} onSelect={() => { close(); a.onSelect() }} testId={`canvas-more-${a.id}`} />)}
                  </>
                )}
              </TextMenu>
              {p.menuPopovers}
            </span>
          </div>

          <BottomBar
            compact={compact}
            tool={tool}
            onTool={setTool}
            canEdit={canEdit}
            chip={askChip}
            onClearChip={() => select([])}
            onSend={sendAsk}
            canAsk={!!p.onAsk && !!activeBoard}
            suggestions={suggestions}
            above={previewHint ? (
              <p className="pointer-events-none whitespace-nowrap rounded-sm bg-foreground px-2 py-0.5 text-meta text-background" data-testid="canvas-hint">{previewHint}</p>
            ) : p.agent ? (
              <span className="pointer-events-auto flex h-7 max-w-full items-center gap-2 rounded-md bg-background px-2.5 text-meta text-foreground shadow-md ring-1 ring-border" data-testid="canvas-agent">
                <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-foreground/60" aria-hidden />
                <span className="min-w-0 truncate">{p.agent.text}</span>
                <button type="button" className="flex-shrink-0 font-medium underline underline-offset-2" onClick={p.agent.onUndo} data-testid="canvas-agent-undo">{t("structure.designCanvas.undo")}</button>
              </span>
            ) : null}
          />
      </div>

      {/* the inspector: the properties of what is picked, and the checks of its screen */}
      {rightOpen ? (
      <aside className={cn("flex min-w-0 flex-shrink-0 flex-col", compact ? "h-[46%] max-h-[440px] min-h-[200px] w-full border-t border-border" : "w-[260px] border-l border-border")} data-testid="canvas-panel">
        <div className="flex h-10 flex-shrink-0 items-center gap-0.5 pl-1 pr-1.5" role="tablist" aria-label={ke("panelRight")}>
          <button type="button" role="tab" aria-selected={!showChecks} className={inspTabBtn(!showChecks)} onClick={() => setInspTab("props")} data-testid="canvas-tab-props">{ke(linkMode ? "panelLinks" : "panelRight")}</button>
          {qaLines && !linkMode ? (
            <button type="button" role="tab" aria-selected={showChecks} className={inspTabBtn(showChecks)} onClick={() => setInspTab("checks")} data-testid="canvas-tab-checks">
              {ke("qa.title")}
              {qaOpen ? <span className="rounded-full bg-amber-500/15 px-1.5 text-[0.6875rem] font-medium leading-4 tabular-nums text-amber-700 dark:text-amber-400" data-testid="canvas-tab-checks-count">{qaOpen}</span> : null}
            </button>
          ) : null}
          <span className="min-w-0 flex-1" />
          <button type="button" className={cn(headerBtn, "w-7")} onClick={() => togglePanel("right")} title={ke("hidePanel")} aria-label={ke("hidePanel")} data-testid="canvas-hide-right">{compact ? <X {...headerIcon} /> : <PanelRight {...headerIcon} />}</button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto border-t border-border p-3" data-testid="canvas-panel-body">
        {showChecks && qaLines && activeBoard ? (
          <BoardChecks name={activeBoard.header.name} status={activeBoard.header.status} lines={qaLines} onAsk={askChecks} />
        ) : linkMode ? (
          <>
            {primary && !virtual ? <div className="flex min-w-0 items-baseline gap-1.5"><p className="min-w-0 truncate text-caption font-medium text-foreground" title={primary.n.name}>{primary.n.name}</p><p className="flex-shrink-0 text-meta text-muted-foreground">{t(`structure.designCanvas.type.${primary.n.type}`)}</p></div> : null}
            <LinksPanel
              node={primary && !virtual ? primary.n : null}
              boards={boards}
              links={allLinks.filter((l) => l.node === primary?.n.id)}
              findings={(p.links?.findings ?? []).filter((f) => f.node === primary?.n.id && f.id.startsWith("links."))}
              selectedLink={selectedLink}
              onSelectLink={setSelectedLink}
              canEdit={canEdit && !virtual}
              onOp={onLinkOp}
              onPick={(run) => setPickThen({ run })}
              picking={!!pickThen}
              onCancelPick={() => setPickThen(null)}
            />
            {primary && !virtual ? (
              <DataPanel
                node={primary.n}
                boards={boards}
                boardId={selectedBoardId}
                bind={bindOf(primary.n)}
                endpoints={p.links?.endpoints ?? []}
                suggestions={p.links?.suggestions ?? []}
                findings={(p.links?.findings ?? []).filter((f) => f.node === primary.n.id && f.id.startsWith("bind."))}
                canEdit={canEdit && !virtual}
                onOp={onBindOp}
              />
            ) : null}
          </>
        ) : !primary || !geom ? (activeBoard ? boardPanel(false) : <p className="text-meta text-muted-foreground">{t("structure.designCanvas.panel.none")}</p>) : (
          <Inspector
            head={singleRoot ? boardPanel(true) : undefined}
            nodes={selNodes.map((r) => r.n)}
            canEdit={canEdit}
            notes={notes}
            geom={geom}
            flowChild={flowChild}
            resolver={resolver}
            variables={doc.variables}
            patchEach={patchEach}
            onText={(v) => single && edit((b) => setText(b, single.n.id, v), `text:${single.n.id}`)}
            onAlign={doAlign}
            noteFocus={noteFocus}
          />
        )}
        </div>
      </aside>
      ) : null}
      </div>
    </div>
  )
}
