"use client"

import { arrangeKit, isUiKitBoard, UI_KIT_PAGE } from "../../../../../shared/design-canvas/uikit"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { FarBoard, onIdle, pictureOf, type FarPicture } from "./far-board"
import { ancestorLin, boundsOf, clampZoom, dragGesture, fitView, HANDLES, handlePoints, measureBoxes, parentSpaceDelta, worldToScreen, zoomAt, type Box, type Guide, type Handle, type View } from "../../../../../shared/design-canvas/geometry"
import { setFields, setText } from "../../../../../shared/design-canvas/edit"
import type { Board, CanvasDocument, CanvasNode } from "../../../../../shared/design-canvas/model"
import { flattenResolved, resolveBoard, type RenderOptions, type RNode } from "../../../../../shared/design-canvas/render"
import { arrangeSections, placeInSection, SECTION_TOP, sectionAt, sectionFrames, sectionNameOf, tidySection, type Placement, type SectionBoard } from "../../../../../shared/design-canvas/sections"
import type { CanvasTheme } from "../../../../../shared/design-canvas/tokens"
import { isIdentity, linOf, type Lin } from "../../../../../shared/design-canvas/transform"
import { colorResolver } from "../../../../../shared/design-canvas/variables"
import { Check, ChevronDown, ChevronRight, ChevronsUpDown, Laptop, Loader2, Monitor, MoreHorizontal, PanelLeft, PanelRight, Plus, Redo2, Smartphone, Undo2, X } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { cn } from "../../../../lib/utils"
import { headerBtn, headerIcon, MenuLine, MenuRow, TextMenu } from "../../text-menu"
import { buildAskMessage } from "./ask-message"
import { boardQaLines } from "./board-qa"
import { useBoardSizes } from "./board-sizes"
import { BottomBar, type Tool } from "./bottom-bar"
import { BoardChecks, BoardPanel, Inspector } from "./inspector"
import { LayersPanel } from "./layers-panel"
import { distanceMarks, type Mark } from "./measure"
import { boardOps, NativeBoards, type NativeDrag } from "./native-boards"
import { firstDifference, reportShadow, timed } from "../../../../lib/native-core/report"
import { RNodeView } from "./rnode-react"
import { SectionFrames, SectionPanel, SectionsGlyph } from "./sections-ui"
import { TreeCache, type DrawInputs } from "./tree-cache"
import { applyBindOp, applyLinkOp, bindOf, labelOfNode, overviewArrows, readLinks, type BindOp, type BindSuggestion, type LinkBox, type LinkFinding, type LinkOp, type OpResult } from "../../../../../shared/design-canvas/links"
import { DataPanel, type EndpointOption } from "./data-panel"
import { LinksOverlay } from "./links-overlay"
import { LinksPanel } from "./links-panel"
import { canHold, copyNodes, isFlowNode, isVirtualId, newId, pasteNodes, revokeApproval, topLevelIds, unionOf, type AlignHow, type Clip, type ShapeKind } from "./tree-ops"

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
  /** Boards get another place or section; kept at once (it changes no drawing). Without it the sections are only shown. */
  onPlace?: (moves: Placement[]) => void
  /** Under what the measured sizes of the boards are remembered (the project). */
  sizesKey?: string
  /** The host's own tools: a floating column under the toolbar at the right. */
  tools?: ReactNode
  /** The host shows a panel of its own at the right (the brand): the inspector stays folded meanwhile; asking for it calls `onTakeRight`. */
  rightTaken?: boolean
  onTakeRight?: () => void
  /** Where to stand now: a board or a page asked for by another section; `onFocused` takes it off. */
  focus?: { board?: string; page?: string } | null
  onFocused?: () => void
  /** The rail of sections of the host: it floats over the canvas under «Слои» and takes `railRoom` px of its left edge from a fit. */
  rail?: ((place: string) => ReactNode) | null
  railRoom?: number
  /** What an agent just drew, with the way to take it back. */
  agent?: { text: string; onUndo: () => void } | null
}

const isFlowParent = (p: CanvasNode | undefined): boolean => isFlowNode(p)
const DEVICE_SIZES = { phone: { dev: "m390", w: 390, h: 844 }, web: { dev: "web1200", w: 1200, h: 800 }, tablet: { dev: "t768", w: 768, h: 1024 } } as const
type DeviceKind = keyof typeof DEVICE_SIZES
const kindOf = (dev: string | undefined): DeviceKind => (dev?.startsWith("web") ? "web" : dev?.startsWith("t") ? "tablet" : "phone")
/** The device of a board: what its header says, else its width (a screen drawn at 1440 carries no key). */
const kindOfBoard = (b: Board): DeviceKind => { const w = b.nodes[0]?.w ?? 0; return b.header.dev ? kindOf(b.header.dev) : w >= 1000 ? "web" : w >= 600 ? "tablet" : "phone" }
/** What a screen whose height nobody knows yet is taken for: tall, so it is drawn rather than missed. */
const GUESSED_HEIGHT = 3600
/** At most about this many elements are put into the page in one go while boards come into sight. */
const NODES_AT_ONCE = 700
/** Screens drawn anew in one go after an element they share changed. */
const REDRAWN_AT_ONCE = 2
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
/** Below this scale no text of a board can be read: it is drawn as a few flat boxes. By the scale, so the sizes of one screen look alike. */
const FAR_ZOOM = 0.16
/** Screens out of sight that stay drawn. */
const KEPT_BOARDS = 4
/** The step of the dots behind the boards, in canvas pixels; far out only every fourth dot is left. */
const gridStep = (zoom: number): number => { let s = zoom * 24; while (s < 10) s *= 4; return s }
const gridTransform = (v: View): string => { const s = gridStep(v.zoom); return `translate(${((v.x % s) + s) % s}px, ${((v.y % s) + s) % s}px)` }
const placeGrid = (el: HTMLElement, v: View): void => { const s = gridStep(v.zoom); el.style.transform = gridTransform(v); el.style.left = el.style.top = `${-s}px`; el.style.backgroundSize = `${s}px ${s}px` }
const worldTransform = (v: View): string => `translate(${v.x}px, ${v.y}px) scale(${v.zoom})`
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
  /** The Rust module's side of the gesture, when the switch is not «off». */
  native?: NativeDrag | null
}
/** A pan; a finger that only tapped (`tap` set, never moved) selects what it touched instead. */
interface PanGesture { k: "pan"; startX: number; startY: number; view: View; tap?: { id: string; boardId: string; title: boolean } | "none"; moved?: boolean }
/** Two fingers: the canvas follows their middle and zooms by their distance. */
interface PinchGesture { k: "pinch"; dist: number; mid: { x: number; y: number }; view: View }
interface MarqueeGesture { k: "marquee"; startX: number; startY: number; only: string | null; base: string[]; clickId: string | null; moved: boolean; info: Array<{ boardId: string; kids: string[] }> }
interface CreateGesture { k: "create"; kind: ShapeKind; boardId: string; parent: string; origin: { x: number; y: number }; start: { x: number; y: number }; box: Box | null; startX: number; startY: number }
/** A section carried by its name: its boards and its frame are shifted on screen, and placed when it is let go. */
interface SectionGesture { k: "section"; name: string; startX: number; startY: number; moved: boolean }
type Gesture = SectionGesture | DragGesture | PanGesture | PinchGesture | MarqueeGesture | CreateGesture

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

const componentBoards = new WeakMap<Board, boolean>()
/** Whether other boards may draw from this one (it holds a component); asked once per board object. */
const holdsComponents = (b: Board): boolean => {
  let v = componentBoards.get(b)
  if (v === undefined) { v = b.nodes.some((n) => n.type === "COMPONENT" || n.type === "COMPONENT_SET"); componentBoards.set(b, v) }
  return v
}

/** The page a board is shown on: a board of components belongs to the UI kit wherever its file lies. */
const pageOf = (b: Board): string => (isUiKitBoard(b) ? UI_KIT_PAGE : b.header.page)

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
  const { theme } = p
  /** How large a board comes out whose size its content decides (the elements of the kit, most screens an agent drew): only the drawing knows. */
  const [sizes, noteSizes] = useBoardSizes(p.sizesKey)
  /** A board of the kit at its place, the same object while neither changes: a new one would count as a change of every screen that uses it. */
  const arranged = useRef(new Map<string, { from: Board; x: number; y: number; board: Board }>())
  // the UI kit is laid out here, not by the coordinates in its files: those come from several pages
  const doc = useMemo(() => {
    const kit = p.doc.boards.filter(isUiKitBoard)
    if (kit.length === 0) return p.doc
    const at = arrangeKit(kit.map((b) => {
      const r = b.nodes[0], drawn = sizes.get(b.header.id)
      return { id: b.header.id, name: b.header.name, w: r?.w ?? drawn?.w ?? 0, h: r?.h ?? drawn?.h ?? 200, sheet: r?.type !== "COMPONENT" && r?.type !== "COMPONENT_SET" }
    }))
    return { ...p.doc, boards: p.doc.boards.map((b) => {
      const xy = at.get(b.header.id)
      if (!xy) return b
      const old = arranged.current.get(b.header.id)
      if (old && old.from === b && old.x === xy.x && old.y === xy.y) return old.board
      const board = { ...b, header: { ...b.header, ...xy } }
      arranged.current.set(b.header.id, { from: b, ...xy, board })
      return board
    }) }
  }, [p.doc, sizes])
  /** An edited element of the kit keeps in its file the place it had there. */
  const unplaced = (id: string, next: Board): Board => {
    const own = p.doc.boards.find((b) => b.header.id === id)
    return own && isUiKitBoard(own) ? { ...next, header: { ...next.header, x: own.header.x, y: own.header.y } } : next
  }
  // the UI kit has a page of its own, also when its components were drawn among the screens; it stands there empty until the first one
  const pages = useMemo(() => [
    ...doc.index.pages.filter((pg) => pg.id !== UI_KIT_PAGE && doc.boards.some((b) => pageOf(b) === pg.id)),
    // a project drawn with Gora's own components has their page already: an empty second one would only confuse
    ...(doc.boards.some((b) => b.header.page === "kit") && !doc.boards.some(isUiKitBoard) ? [] : [{ id: UI_KIT_PAGE, name: t("structure.designCanvasEditor.uiKit"), dir: UI_KIT_PAGE }]),
  ], [doc.index.pages, doc.boards, t])
  const [pageId, setPageId] = useState<string>(() => pages[0]?.id ?? "")
  const page = pages.find((pg) => pg.id === pageId) ?? pages[0]
  const pageBoards = useMemo(() => doc.boards.filter((b) => pageOf(b) === page?.id), [doc.boards, page?.id])
  const kinds = useMemo(() => [...new Set(pageBoards.map(kindOfBoard))], [pageBoards])
  const [device, setDevice] = useState<DeviceKind | "all">("all")
  const deviceNow = device !== "all" && kinds.includes(device) ? device : "all"
  const boards = useMemo(() => (deviceNow === "all" ? pageBoards : pageBoards.filter((b) => kindOfBoard(b) === deviceNow)), [pageBoards, deviceNow])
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
  const world = useRef<HTMLDivElement | null>(null)
  const grid = useRef<HTMLDivElement | null>(null)
  const cover = useRef<HTMLDivElement | null>(null)
  /** Everything over the boards that is placed in the canvas' own pixels: the selection, the guides, the notes. */
  const overlay = useRef<HTMLDivElement | null>(null)
  const boardEls = useRef(new Map<string, HTMLElement>())
  const probeEl = useRef<HTMLDivElement | null>(null)
  const gesture = useRef<Gesture | null>(null)
  const space = useRef(false)
  const fitKey = useRef("")
  const [pickedSection, setPickedSection] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  /** Sections folded or unfolded in the list by hand. */
  const [sectionFolds, setSectionFolds] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [linkMode, setLinkMode] = useState(!!p.initialLinks)
  const [selectedLink, setSelectedLink] = useState<string | null>(p.initialLinkSelection ?? null)
  const [pickThen, setPickThen] = useState<{ run: (boardId: string) => void } | null>(null)
  const [linkBoxes, setLinkBoxes] = useState<Map<string, LinkBox>>(new Map())

  const live = useCallback((b: Board): Board => (preview && preview.header.id === b.header.id ? preview : b), [preview])
  const liveBoards = useMemo(() => doc.boards.map((b) => live(b)), [doc.boards, live])
  const resolver = useMemo(() => colorResolver(doc.variables, theme), [doc.variables, theme])

  // a board's drawing is built once per change it can show and only when the board is near the viewport (see TreeCache)
  const drawings = useRef<TreeCache | null>(null)
  const native = useRef<NativeBoards | null>(null)
  native.current ??= new NativeBoards()
  drawings.current ??= new TreeCache(native.current)
  useEffect(() => () => native.current?.free(), [])
  const inputs: DrawInputs = { boards: liveBoards, variables: doc.variables, theme, media: p.media, fonts: p.fonts }
  const ops = boardOps(native.current, () => inputs)
  /** Work left for the next idle moment: boards to put into the page, drawings to bring up to date. */
  let waiting = 0
  let drawNow = REDRAWN_AT_ONCE
  // one element of the kit stands on many screens: when it changes they follow a few at a time, and show what they showed until then
  const treeFor = (b: Board): RNode => {
    const lb = live(b)
    const before = size.w > 0 && b.header.id !== selectedBoardId ? drawings.current!.outdated(lb, inputs) : null
    if (before && drawNow <= 0) { waiting++; return before }
    if (before) drawNow--
    return drawings.current!.tree(lb, inputs)
  }
  const optionsFor = (b: Board): RenderOptions => drawings.current!.options(live(b), inputs)
  const drawnSize = (b: Board): { w: number; h: number } => {
    const root = b.nodes[0], known = sizes.get(b.header.id)
    return { w: root?.w ?? known?.w ?? 0, h: root?.h ?? (known?.h || (pageOf(b) === UI_KIT_PAGE ? 0 : GUESSED_HEIGHT)) }
  }
  /** Its size comes from its content and it was not drawn yet: it is drawn wherever it stands, to learn it. */
  const unmeasured = (b: Board): boolean => pageOf(b) === UI_KIT_PAGE && !sizes.has(b.header.id)
  const isVisible = (b: Board): boolean => {
    if (size.w <= 0 || size.h <= 0 || unmeasured(b)) return true
    const lb = live(b)
    const x0 = view.x + lb.header.x * view.zoom, y0 = view.y + lb.header.y * view.zoom
    const x1 = x0 + drawnSize(lb).w * view.zoom, y1 = y0 + drawnSize(lb).h * view.zoom
    return x1 > -DRAW_MARGIN && x0 < size.w + DRAW_MARGIN && y1 > -DRAW_MARGIN && y0 < size.h + DRAW_MARGIN
  }

  // the boards on screen, plus the few last seen: drawing a big screen anew each time it comes back into sight stopped a pan for a moment
  const recent = useRef<string[]>([])
  const seen = boards.filter(isVisible).map((b) => b.header.id)
  const drawn = new Set([...seen, ...recent.current.filter((id) => !seen.includes(id)).slice(0, KEPT_BOARDS)])
  useEffect(() => { recent.current = [...drawn] })
  const isDrawn = (b: Board): boolean => drawn.has(b.header.id)

  // zoomed far out, a board nobody works on is a flat picture taken from its own drawing: the cost of a step no longer grows with
  // its elements. The picture belongs to one tree object, so any change of the board draws it whole again.
  const farPictures = useRef(new WeakMap<RNode, FarPicture>())
  /** Boards shown as pictures now: after zooming in they turn back into trees one per idle moment. */
  const stood = useRef(new Set<string>())
  /** Boards a pointer is working on: whole until it is let go. */
  const opened = useRef(new Set<string>())
  const [, setFarTick] = useState(0)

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
  const activeLive = activeBoard ? live(activeBoard) : null
  const activeOptions = activeBoard ? optionsFor(activeBoard) : null
  // by what it is made of, not by the board object: a board that only moved has the same layers
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const resolved = useMemo(() => (activeLive && activeOptions ? flattenResolved(resolveBoard(activeLive, activeOptions)) : []), [activeLive?.nodes, activeOptions])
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

  const select = useCallback((ids: string[], boardId?: string | null) => { setSel(ids); setPickedSection(null); if (boardId) setActiveId(boardId) }, [])

  // ---- sections: the boards that belong together stand in one named frame (shared/design-canvas/sections) ----
  const spotOf = (b: Board): SectionBoard => ({ id: b.header.id, name: b.header.name, x: b.header.x, y: b.header.y, w: drawnSize(b).w, h: b.nodes[0]?.h ?? sizes.get(b.header.id)?.h ?? 0, section: b.header.section, screen: b.header.screen })
  const onKit = page?.id === UI_KIT_PAGE || page?.id === "kit"
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const spots = useMemo(() => (onKit ? [] : pageBoards.map(spotOf)), [onKit, pageBoards, sizes])
  const shownSpots = useMemo(() => (deviceNow === "all" ? spots : spots.filter((x) => boards.some((b) => b.header.id === x.id))), [spots, boards, deviceNow])
  const frames = useMemo(() => sectionFrames(shownSpots), [shownSpots])
  const sectionCounts = useMemo(() => { const m = new Map<string, number>(); for (const x of shownSpots) if (x.section) m.set(x.section, (m.get(x.section) ?? 0) + 1); return m }, [shownSpots])
  const canPlace = !p.readOnly && !!p.onPlace && !onKit
  const pickSection = (name: string | null) => { setSel([]); setPickedSection(name) }
  /** A name no other section of the page has. */
  const freeSection = (name: string): string => { let out = name.slice(0, 116); for (let i = 2; frames.has(out); i++) out = `${name.slice(0, 116)} ${i}`; return out }
  const renameSection = (from: string, to: string) => {
    if (!canPlace || to === from) return
    const name = freeSection(to)
    p.onPlace!(spots.filter((x) => x.section === from).map((x) => ({ id: x.id, x: x.x, y: x.y, section: name })))
    setPickedSection((cur) => (cur === from ? name : cur))
  }
  const dissolveSection = (name: string) => { if (canPlace) p.onPlace!(spots.filter((x) => x.section === name).map((x) => ({ id: x.id, x: x.x, y: x.y, section: null }))); setPickedSection(null) }
  /** A board into a section by its name, out of all of them, or into a new one of its own. */
  const putInSection = (id: string, name: string | null) => {
    const spot = spots.find((x) => x.id === id)
    if (!canPlace || !spot || (spot.section ?? null) === name) return
    p.onPlace!(name === null ? [{ id, x: spot.x, y: spot.y, section: null }] : placeInSection(spots, id, name))
  }
  // «Разложить по секциям» needs to know how far every screen reaches: those nobody drew yet are drawn out of sight, one per idle moment.
  // A page that has sections learns it the same way, unhurriedly: its frames must reach around their boards
  const [arranging, setArranging] = useState(false)
  const [probe, setProbe] = useState<string | null>(null)
  const unknown = onKit || !(arranging || frames.size) ? [] : pageBoards.filter((b) => b.nodes[0]?.h === undefined && !sizes.has(b.header.id))
  useEffect(() => {
    if (unknown.length === 0) {
      if (probe) setProbe(null)
      if (!arranging) return
      setArranging(false)
      const moves = arrangeSections(spots)
      if (moves.length) p.onPlace?.(moves)
      fitKey.current = "arranged"
      return
    }
    if (probe && unknown.some((b) => b.header.id === probe)) return
    const next = unknown[0]!.header.id
    if (arranging) return onIdle(() => setProbe(next))
    let idle: (() => void) | undefined
    const timer = window.setTimeout(() => { idle = onIdle(() => setProbe(next)) }, 500)
    return () => { window.clearTimeout(timer); idle?.() }
  })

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
  const rightWanted = compact ? low : panels.right ?? (rootW === 0 || rootW >= INSPECTOR_FROM)
  const rightOpen = rightWanted && !p.rightTaken
  const togglePanel = (side: "left" | "right") => {
    if (side === "right" && p.rightTaken) { p.onTakeRight?.(); if (rightWanted) return }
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
  const allLinks = useMemo(() => (linkMode ? readLinks({ boards: liveBoards.filter((b) => pageOf(b) === page?.id) }) : []), [linkMode, liveBoards, page?.id])
  const drawnKey = boards.filter(isDrawn).map((b) => b.header.id).join(",")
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
  const arrows = useMemo(() => overviewArrows(allLinks, { board: boardBoxOf, node: (b, n) => linkBoxes.get(`${b}|${n}`) ?? null, all: () => liveBoards.filter((b) => pageOf(b) === page?.id).flatMap((b) => { const box = boardBoxOf(b.header.id); return box ? [box] : [] }), unit: 1 / view.zoom }), [allLinks, boardBoxOf, linkBoxes, liveBoards, page?.id, view.zoom])
  const danglingMarks = useMemo(() => allLinks.flatMap((l) => { const box = l.dangling ? linkBoxes.get(`${l.board}|${l.node}`) : undefined; return box ? [{ id: l.id, label: l.nodeName, box }] : [] }), [allLinks, linkBoxes])
  const commitOp = (r: OpResult): string | null => {
    if (!r.ok) return r.error
    for (const id of r.changed) { const nb = r.doc.boards.find((b) => b.header.id === id); if (nb) { const prev = doc.boards.find((b) => b.header.id === id); p.onEdit(id, unplaced(id, prev ? revokeApproval(prev, nb) : nb)) } }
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
  const boxOfBoard = (x: Board): Box => ({ x: x.header.x, y: x.header.y, ...drawnSize(x) })
  const leftInset = p.railRoom ?? 0
  /** A fit beside the rail that floats over the left edge. */
  const fitBeside = useCallback((b: Box, pad: number): View => {
    const v = fitView(b, { w: Math.max(1, size.w - leftInset), h: Math.max(1, size.h - BOTTOM_INSET) }, pad, topInset)
    return { ...v, x: v.x + leftInset }
  }, [size, leftInset, topInset])
  const fit = useCallback(() => {
    const b = boundsOf([...frames.values(), ...boards.map(boxOfBoard)])
    if (!b || size.w <= 0) return
    const pad = compact ? 16 : 40
    const v = fitBeside(b, pad)
    // more screens than the smallest zoom can show at once: the row starts at the left edge instead of being cut on both sides
    setView(b.w * v.zoom > size.w - leftInset - pad ? { ...v, x: leftInset + pad - b.x * v.zoom } : v)
  }, [boards, frames, size, leftInset, compact, fitBeside])
  /** One screen at a size it can be read at: as tall as the canvas allows (never above 100%), clear of the bar at the bottom. */
  const boardView = useCallback((b: Box, align: "center" | "start"): View => {
    const pad = compact ? 12 : 28
    const availH = Math.max(1, size.h - topInset - BOTTOM_INSET - pad)
    const availW = Math.max(1, size.w - leftInset)
    const zoom = clampZoom(Math.min(availH / Math.max(1, b.h), (availW - pad * 2) / Math.max(1, b.w), 1))
    const x = align === "start" && b.w * zoom < availW - pad * 2 ? pad : (availW - b.w * zoom) / 2
    return { zoom, x: leftInset + x - b.x * zoom, y: topInset + Math.max(0, (availH - b.h * zoom) / 2) - b.y * zoom }
  }, [size, leftInset, topInset, compact])
  /**
   * How the page opens: everything at once when that still reads (the screens no smaller than about a third); a long row of screens
   * opens on its first one at a readable size, the next ones in sight, instead of a strip of thumbnails nobody can read.
   */
  const home = useCallback(() => {
    // a page in sections opens on its first section
    const first = [...frames.values()][0] ?? (listBoards[0] ? boxOfBoard(listBoards[0]) : undefined)
    const all = boundsOf([...frames.values(), ...boards.map(boxOfBoard)])
    if (!first || !all || size.w <= 0) return
    const whole = fitBeside(all, compact ? 16 : 40)
    const one = boardView(first, "start")
    setView(whole.zoom >= Math.min(0.34, one.zoom) ? whole : one)
  }, [boards, listBoards, frames, size, compact, boardView, fitBeside])
  useLayoutEffect(() => {
    let next: Map<string, { w: number; h: number }> | null = null
    for (const b of boards) {
      const id = b.header.id, root = b.nodes[0]
      if (root?.w !== undefined && root.h !== undefined) continue
      const el = (id === probe ? probeEl.current : boardEls.current.get(id))?.querySelector<HTMLElement>("[data-board]")
      if (!el) continue
      const was = (next ?? sizes).get(id)
      // (a board drawn out of sight that has no height is not asked again)
      if (el.offsetHeight === 0 && (id !== probe || was)) continue
      if (was && Math.abs(was.w - el.offsetWidth) < 2 && Math.abs(was.h - el.offsetHeight) < 2) continue
      next ??= new Map(sizes)
      next.set(id, { w: el.offsetWidth, h: el.offsetHeight })
    }
    if (next) noteSizes(next)
  })
  useEffect(() => {
    const key = `${page?.id}|${deviceNow}`
    // the kit is shown as a whole once every element of it knows its size
    if (page?.id === UI_KIT_PAGE && boards.some(unmeasured) && typeof ResizeObserver !== "undefined") return
    if (fitKey.current === key || size.w <= 0 || boards.length === 0) return
    const first = fitKey.current === ""
    fitKey.current = key
    if (!(first && p.initialView)) home()
  }, [home, size.w, boards.length, page?.id, deviceNow, p.initialView, sizes])
  const focusSection = (name: string) => { const f = frames.get(name); pickSection(name); if (f && size.w > 0) setView(boardView(f, "center")) }
  const focusBoard = (b: Board) => {
    select([b.header.id], b.header.id)
    if (size.w > 0) setView(boardView(boxOfBoard(b), "center"))
  }
  // asked for from another section: turn to the page first, then to the board on it
  const { focus: wanted, onFocused } = p
  useEffect(() => {
    if (!wanted) return
    const target = wanted.board ? doc.boards.find((b) => b.header.id === wanted.board) : undefined
    const asked = target ? pageOf(target) : wanted.page
    const pg = asked === UI_KIT_PAGE && !pages.some((x) => x.id === asked) ? "kit" : asked
    if (!pg || (wanted.board && !target)) { onFocused?.(); return }
    if (page?.id !== pg) { setDevice("all"); setPageId(pg); return }
    if (target && size.w <= 0) return
    if (target) { fitKey.current = `${pg}|${deviceNow}`; focusBoard(target) }
    onFocused?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, page?.id, size.w, doc.boards])
  const fitSelection = () => {
    const bs = sel.map((id) => boxes.get(id)).filter((b): b is Box => !!b)
    if (!bs.length || !activeBoard || size.w <= 0) return
    const u = unionOf(bs)
    setView(fitBeside({ x: u.x + activeBoard.header.x, y: u.y + activeBoard.header.y, w: u.w, h: u.h }, compact ? 24 : 96))
  }

  const isFar = (b: Board): boolean => view.zoom < FAR_ZOOM && drawnSize(b).w > 0
  const needsTree = (id: string): boolean => linkMode || opened.current.has(id) || (id === selectedBoardId && (sel.length > 0 || !!editing))
  const pictures = new Map<string, FarPicture>()
  for (const b of boards) {
    const id = b.header.id
    if (!isDrawn(b) || needsTree(id) || !(isFar(b) || stood.current.has(id))) continue
    const picture = farPictures.current.get(treeFor(b))
    if (picture) pictures.set(id, picture)
  }
  // a screen is a thousand elements or more: the ones that come into sight are put into the page a few at a time, when the browser has a
  // moment, and stand as empty sheets until then; a move of the canvas never waits for them
  const inPage = useRef(new Set<string>())
  const whole = new Set<string>()
  let room = size.w <= 0 || linkMode ? Infinity : NODES_AT_ONCE
  for (const b of [...boards.filter((x) => isDrawn(x) && isVisible(x)), ...boards.filter((x) => isDrawn(x) && !isVisible(x))]) {
    const id = b.header.id
    if (pictures.has(id)) continue
    if (inPage.current.has(id) || needsTree(id)) { whole.add(id); continue }
    // from far it is a picture; until that is made it stands as a sheet (or whole, when it was whole a moment ago)
    if (isFar(b) && size.w > 0) continue
    if (room <= 0) { waiting++; continue }
    room -= b.nodes.length
    whole.add(id)
  }
  useEffect(() => {
    inPage.current = whole
    if (waiting > 0) return onIdle(() => setFarTick((n) => n + 1))
  })
  const picturesKey = `${[...pictures.keys()].join(",")}|${[...whole].join(",")}`
  useLayoutEffect(() => { stood.current = new Set(pictures.keys()) })
  // a few boards per idle moment: the pictures of the boards that are far now, or a whole tree back once its board is near
  const farHost = useRef<HTMLDivElement | null>(null)
  const redone = useRef(new WeakMap<RNode, number>())
  useEffect(() => {
    const picture = (b: Board): boolean => {
      const tree = treeFor(b)
      const made = farHost.current ? pictureOf(tree, farHost.current, new Set(live(b).nodes.filter((n) => n.gora?.note).map((n) => n.id))) : null
      if (made) farPictures.current.set(tree, made)
      return !!made
    }
    const near = boards.find((b) => pictures.has(b.header.id) && !isFar(b) && isVisible(b))
    if (near) return onIdle(() => { stood.current.delete(near.header.id); setFarTick((n) => n + 1) })
    const missing = boards.filter((b) => isDrawn(b) && !pictures.has(b.header.id) && !needsTree(b.header.id) && isFar(b) && isVisible(b))
    if (missing.length) return onIdle(() => {
      const until = performance.now() + 24
      let made = 0
      for (const b of missing) { if (picture(b)) made++; if (performance.now() > until) break }
      if (made) setFarTick((n) => n + 1)
    })
    // an image of a board was still loading when its picture was taken: it is taken again
    const partial = boards.filter((b) => { const x = pictures.get(b.header.id); return x && !x.complete && (redone.current.get(treeFor(b)) ?? 0) < 8 }).slice(0, 3)
    if (!partial.length) return
    const timer = window.setTimeout(() => {
      for (const b of partial) { const tree = treeFor(b); redone.current.set(tree, (redone.current.get(tree) ?? 0) + 1); picture(b) }
      setFarTick((n) => n + 1)
    }, 300)
    return () => window.clearTimeout(timer)
  })
  /** Draws these boards whole at once, for a pointer that needs their elements; true when one of them was a picture. */
  const openBoards = (ids: readonly string[]): boolean => {
    const shut = ids.filter((id) => stood.current.has(id) || !inPage.current.has(id))
    for (const id of ids) opened.current.add(id)
    if (shut.length === 0) return false
    flushSync(() => setFarTick((n) => n + 1))
    return true
  }
  /** What is under the pointer: not the cover of a pan just ended, and not the picture of a far board. */
  const targetAt = (e: { target: EventTarget; clientX: number; clientY: number }): Element => {
    const target = e.target as Element
    const id = (target.closest("[data-board-wrap]") as HTMLElement | null)?.dataset.boardWrap
    const redrawn = id ? openBoards([id]) : false
    if (!redrawn && target !== cover.current) return target
    const under = document.elementFromPoint?.(e.clientX, e.clientY) ?? target
    const beneath = (under.closest("[data-board-wrap]") as HTMLElement | null)?.dataset.boardWrap
    return beneath && openBoards([beneath]) ? document.elementFromPoint?.(e.clientX, e.clientY) ?? under : under
  }

  // the real boxes of the active board, measured after every draw (only this one, and only while it is on screen)
  const activeTree = activeBoard && whole.has(activeBoard.header.id) ? treeFor(activeBoard) : null
  useLayoutEffect(() => {
    const el = selectedBoardId ? boardEls.current.get(selectedBoardId) : null
    const root = activeTree ? el?.querySelector("[data-board]") : null
    setBoxes(root ? measureBoxes(root, view.zoom) : new Map())
  }, [activeTree, selectedBoardId, view.zoom, size.w, pictures.has(selectedBoardId ?? "")])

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
  }, [liveBoards, view, size, boards, theme, picturesKey])

  // wheel: pan, ctrl/pinch: zoom at the pointer. A move of the view shifts and scales the drawn layers directly, and the editor is told once
  // it shows what is not drawn yet or has stopped: drawing the whole editor for every step of the wheel made it stutter.
  const viewNow = useRef(view)
  const pending = useRef<{ view: View | null; timer: number }>({ view: null, timer: 0 })
  /** While the canvas is being moved the boards are one ready picture that is only shifted and scaled, not painted again. */
  const lifted = useRef(0)
  const lift = useCallback((on: boolean) => {
    window.clearTimeout(lifted.current)
    for (const el of [world.current, grid.current, overlay.current]) if (el) el.style.willChange = on ? "transform" : ""
    if (on) lifted.current = window.setTimeout(() => lift(false), 700)
  }, [])
  const placeLayers = useCallback(() => {
    const v = viewNow.current, at = pending.current.view ?? v
    if (world.current) world.current.style.transform = worldTransform(at)
    if (grid.current) placeGrid(grid.current, at)
    // the selection, the guides and the notes are drawn for the view the editor knows: they go along
    const k = at.zoom / v.zoom, x = at.x - v.x * k, y = at.y - v.y * k
    if (overlay.current) overlay.current.style.transform = x || y || k !== 1 ? `translate(${x}px, ${y}px)${k !== 1 ? ` scale(${k})` : ""}` : ""
  }, [])
  /** Tells the editor where the canvas has come to. */
  const endMove = useCallback(() => {
    const at = pending.current.view
    window.clearTimeout(pending.current.timer)
    pending.current = { view: null, timer: 0 }
    if (cover.current) cover.current.hidden = true
    if (!at) return
    // after a zoom the picture is painted anew at its scale: a scaled one is not sharp
    if (at.zoom !== viewNow.current.zoom) lift(false)
    viewNow.current = at
    setView(at)
  }, [lift])
  /** Shows the canvas at `at` without drawing the editor. */
  const showView = useCallback((at: View) => {
    const v = viewNow.current, el = viewport.current
    pending.current.view = at
    lift(true)
    placeLayers()
    if (cover.current) cover.current.hidden = false
    window.clearTimeout(pending.current.timer)
    // the window onto the canvas, in the pixels of the view that is drawn: past the drawn margin there is nothing yet
    const k = at.zoom / v.zoom, m = DRAW_MARGIN * 0.6
    const x = v.x - at.x / k, y = v.y - at.y / k
    if (k > 2 || x < -m || y < -m || x + (el?.clientWidth ?? 0) / k > (el?.clientWidth ?? 0) + m || y + (el?.clientHeight ?? 0) / k > (el?.clientHeight ?? 0) + m) endMove()
    else pending.current.timer = window.setTimeout(endMove, k === 1 ? 250 : 130)
  }, [lift, placeLayers, endMove])
  useLayoutEffect(() => {
    viewNow.current = view
    // the view was set by something else meanwhile (a button, a fit): that is where the canvas stands
    window.clearTimeout(pending.current.timer)
    pending.current = { view: null, timer: 0 }
    placeLayers()
  }, [view, placeLayers])
  useEffect(() => () => { window.clearTimeout(pending.current.timer); window.clearTimeout(lifted.current) }, [])
  useEffect(() => {
    const el = viewport.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const at = pending.current.view ?? viewNow.current
      if (e.ctrlKey || e.metaKey) {
        const rect = el.getBoundingClientRect()
        showView(zoomAt(at, at.zoom * Math.exp(-e.deltaY * 0.01), { x: e.clientX - rect.left, y: e.clientY - rect.top }))
      } else showView({ ...at, x: at.x - e.deltaX, y: at.y - e.deltaY })
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [showView])

  const commit = useCallback((board: Board, group?: string) => {
    const prev = doc.boards.find((b) => b.header.id === board.header.id)
    p.onEdit(board.header.id, unplaced(board.header.id, prev ? revokeApproval(prev, board) : board), group)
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
    const map = new Map(flattenResolved(resolveBoard(live(board), optionsFor(board))).map((r) => [r.n.id, r]))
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

  const startCreate = (e: ReactPointerEvent<HTMLDivElement>, target: Element) => {
    const wrap = target.closest("[data-board-wrap]") as HTMLElement | null
    const boardId = wrap?.dataset.boardWrap
    const board = boards.find((b) => b.header.id === boardId)
    const rootEl = boardId ? boardEls.current.get(boardId)?.querySelector("[data-board]") : null
    if (!board || !rootEl || p.v1.has(board.header.id) || p.readOnly) return
    const o = rootEl.getBoundingClientRect()
    // the container: the deepest frame or group under the pointer that is drawn as it is stored; else the board
    const map = new Map(flattenResolved(resolveBoard(live(board), optionsFor(board))).map((r) => [r.n.id, r]))
    let parent = board.nodes[0]!.id
    let el: Element | null = target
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
      const rows = flattenResolved(resolveBoard(live(b), optionsFor(b)))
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
        gesture.current = { k: "pinch", dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, view: viewNow.current }
        return
      }
      const hit = hitAt(e.target)
      const direct = !linkMode && (!!handle || tool !== "select" || (!!hit && !hit.title && sel.includes(hit.id) && !doc.boards.some((b) => b.nodes[0]?.id === hit.id)))
      if (!direct) { gesture.current = { k: "pan", startX: e.clientX, startY: e.clientY, view: viewNow.current, tap: hit ?? "none", moved: false }; return }
    }
    if (e.button === 1 || space.current) {
      gesture.current = { k: "pan", startX: e.clientX, startY: e.clientY, view: viewNow.current }
      viewport.current!.setPointerCapture(e.pointerId)
      return
    }
    if (e.button !== 0) return
    const title = (e.target as Element).closest?.("[data-section-title]") as HTMLElement | null
    if (title) {
      pickSection(title.dataset.sectionTitle!)
      if (canPlace) { gesture.current = { k: "section", name: title.dataset.sectionTitle!, startX: e.clientX, startY: e.clientY, moved: false }; viewport.current!.setPointerCapture(e.pointerId) }
      return
    }
    const target = targetAt(e)
    if (linkMode) { const hit = hitAt(target); if (hit && !hit.title) select([hit.id], hit.boardId); return }
    if (handle) { startDrag(e, sel, selectedBoardId!, handle, null); return }
    if (tool === "note") {
      const hit = hitAt(target)
      // the browser focuses the editor after this event: the note field takes the focus a moment later
      if (hit) { select([hit.id], hit.boardId); setTimeout(() => setNoteFocus((n) => n + 1), 0) }
      setTool("select")
      return
    }
    if (tool !== "select") { if (canEdit || !p.readOnly) startCreate(e, target); return }
    const hit = hitAt(target)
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

  /** Shifts a section on screen while it is carried (world units); the editor is not drawn for it. */
  const shiftSection = (name: string, x: number, y: number) => {
    const els = [world.current?.querySelector<HTMLElement>(`[data-section="${esc(name)}"]`), ...spots.filter((b) => b.section === name).map((b) => boardEls.current.get(b.id))]
    for (const el of els) if (el) { el.style.translate = x || y ? `${x}px ${y}px` : ""; el.style.zIndex = x || y ? "2" : "" }
  }
  /** The section a carried board would stand in; undefined while no whole board is carried. */
  const dropSection = (g: Gesture | null, next: Board | null): string | null | undefined => {
    if (!g || g.k !== "drag" || !g.moved || g.kind !== "move" || !g.items[0]?.root || g.alt || !next || !canPlace) return undefined
    const spot = spots.find((x) => x.id === g.boardId)
    return spot ? sectionAt(spots, { ...spot, x: next.header.x, y: next.header.y }) : undefined
  }

  const applyDrag = (d: DragGesture, e: ReactPointerEvent<HTMLDivElement>) => {
    const screenX = e.clientX - d.startX, screenY = e.clientY - d.startY
    const inTs = () => {
      let dx = screenX, dy = screenY
      if (d.kind === "move" && e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0 }
      const r = dragGesture(d.union, d.kind, dx, dy, view, d.frame, d.others, { disabled: e.metaKey || e.ctrlKey || !d.plain, keepRatio: e.shiftKey && d.kind !== "move", fromCenter: e.altKey && d.kind !== "move", min: 1 })
      return { box: r.box, guides: r.guides, marks: d.plain ? distanceMarks(r.box, d.others, d.frame) : [] }
    }
    const inModule = () => d.native?.move(screenX, screenY, view.zoom, { meta: e.metaKey || e.ctrlKey, shift: e.shiftKey, alt: e.altKey }) ?? null
    let r = native.current!.mode === "on" ? inModule() : null
    if (!r) {
      const mine = timed(inTs)
      r = mine.value
      if (native.current!.mode === "shadow") {
        const theirs = timed(inModule)
        if (theirs.value) reportShadow("dragMove", mine.ms, theirs.ms, firstDifference(mine.value, theirs.value))
      }
    }
    const next = applyItems(d.base, d.items, d.union, r.box, d.kind !== "move")
    d.native?.mirror(next)
    setPreview(next)
    setGuides(r.guides.map((g) => ({ ...g, boardId: d.boardId })))
    setMarks(r.marks.map((m) => ({ ...m, boardId: d.boardId })))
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
      showView({ ...z, x: z.x + mid.x - g.mid.x, y: z.y + mid.y - g.mid.y })
      return
    }
    if (g.k === "pan") {
      if (g.tap && !g.moved && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 6) return
      g.moved = true
      showView({ zoom: g.view.zoom, x: g.view.x + e.clientX - g.startX, y: g.view.y + e.clientY - g.startY })
      return
    }
    if (g.k === "section") {
      if (!g.moved && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 3) return
      g.moved = true
      shiftSection(g.name, (e.clientX - g.startX) / view.zoom, (e.clientY - g.startY) / view.zoom)
      return
    }
    if (g.k === "drag") {
      if (!g.moved && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 3) return
      if (!g.moved) {
        g.moved = true
        if (g.alt) {
          // Alt: the copies stay where the originals are, the copies are dragged
          const dup = ops.duplicateNodes(g.base, g.items.map((it) => it.id), { x: 0, y: 0 })
          const ids = topLevelIds(g.base, g.items.map((it) => it.id))
          g.items = g.items.map((it) => ({ ...it, id: dup.ids[ids.indexOf(it.id)] ?? it.id }))
          g.base = dup.board
          select(g.items.map((it) => it.id), g.boardId)
        }
        g.native = native.current!.dragStart({ board: g.base, kind: g.kind, items: g.items, frame: g.frame, others: g.others, plain: g.plain }, inputs)
      }
      applyDrag(g, e)
      return
    }
    if (g.k === "marquee") {
      const dx = e.clientX - g.startX, dy = e.clientY - g.startY
      if (!g.moved && Math.hypot(dx, dy) < 3) return
      g.moved = true
      openBoards(g.info.map((bi) => bi.boardId))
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
    endMove()
    if (opened.current.size) { opened.current.clear(); setFarTick((n) => n + 1) }
    const g = gesture.current
    touches.current.delete(e.pointerId)
    if (g?.k === "pinch") {
      // one finger stays down: it goes on moving the canvas from where the two left it
      const rest = [...touches.current.values()][0]
      gesture.current = rest ? { k: "pan", startX: rest.x, startY: rest.y, view: viewNow.current } : null
      return
    }
    gesture.current = null
    setGuides([]); setMarks([]); setMarquee(null); setDraft(null)
    if (g?.k === "pan" && g.tap && !g.moved && e.type !== "pointercancel") {
      let hit = g.tap === "none" ? null : g.tap
      // a far board was tapped on its picture: draw it and ask again what is under the finger
      if (hit && openBoards([hit.boardId])) { hit = hitAt(document.elementFromPoint?.(e.clientX, e.clientY) ?? null) ?? hit; opened.current.clear() }
      if (linkMode) { if (hit && !hit.title) select([hit.id], hit.boardId) }
      else if (hit) select([hit.id], hit.boardId)
      else select([])
    }
    if (g?.k === "section") {
      shiftSection(g.name, 0, 0)
      if (g.moved && e.type !== "pointercancel") {
        const dx = Math.round((e.clientX - g.startX) / view.zoom), dy = Math.round((e.clientY - g.startY) / view.zoom)
        p.onPlace?.(spots.filter((b) => b.section === g.name).map((b) => ({ id: b.id, x: b.x + dx, y: b.y + dy })))
      }
      return
    }
    if (g?.k === "drag") {
      g.native?.end()
      const into = dropSection(g, preview)
      // a whole screen that was carried is placed, not edited: it keeps its approval and needs no «Сохранить»
      if (into !== undefined && preview) p.onPlace!([{ id: g.boardId, x: preview.header.x, y: preview.header.y, section: into }])
      else if (g.moved && preview) commit(preview)
      else if (g.clickId) select([g.clickId], g.boardId)
    } else if (g?.k === "marquee" && !g.moved) {
      if (g.clickId && g.only) select([g.clickId], g.only)
      else select([])
    } else if (g?.k === "create") {
      const board = boards.find((b) => b.header.id === g.boardId)
      if (board && canEdit) {
        const dflt = g.kind === "TEXT" ? { w: 80, h: 20 } : g.kind === "FRAME" ? { w: 100, h: 100 } : { w: 100, h: 100 }
        const box = g.box && g.box.w >= 4 && g.box.h >= 4 ? g.box : { x: g.start.x - g.origin.x, y: g.start.y - g.origin.y, ...dflt }
        const made = ops.insertShape(board, g.kind, box, t(`structure.designCanvasEditor.newName.${g.kind}`), g.parent)
        const id = made.id
        if (id) { commit(made.board); select([id], g.boardId); if (g.kind === "TEXT") setEditing({ id, fresh: true }) }
      }
      setTool("select")
    }
    setPreview(null)
  }

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const title = (document.elementFromPoint?.(e.clientX, e.clientY) ?? (e.target as Element)).closest?.("[data-section-title]") as HTMLElement | null
    if (title) { if (canPlace) setRenaming(title.dataset.sectionTitle!); return }
    if (!canEdit || tool !== "select") return
    // the pointer is captured while pressed, so the event's own target is the viewport: ask the page what is under the pointer
    const hit = hitAt(document.elementFromPoint(e.clientX, e.clientY))
    const r = hit ? byId.get(hit.id) : undefined
    if (r && r.n.type === "TEXT") { select([r.n.id], hit!.boardId); setEditing({ id: r.n.id, fresh: false }) }
  }

  // ---- actions on the selection ----
  const ids = selNodes.map((r) => r.n.id)
  const afterStructure = (next: Board, pick: string[]) => { commit(next); select(pick) }
  const doDelete = () => { if (!canEdit || !activeBoard) return; const next = ops.deleteNodes(activeBoard, ids); if (next !== activeBoard) afterStructure(next, []) }
  const doDuplicate = () => { if (!canEdit || !activeBoard) return; const r = ops.duplicateNodes(activeBoard, ids); if (r.board !== activeBoard) afterStructure(r.board, r.ids) }
  const doCopy = (): boolean => { if (!activeBoard) return false; const c = copyNodes(activeBoard, ids); if (c) canvasClip = c; return !!c }
  const doPaste = () => {
    if (!canEdit || !activeBoard || !canvasClip) return
    const first = primary?.n
    const into = first ? (canHold(first) && !isVirtualId(first.id) && first.p !== undefined ? first.id : first.p ?? activeBoard.nodes[0]!.id) : activeBoard.nodes[0]!.id
    const r = pasteNodes(activeBoard, canvasClip, into)
    if (r.board !== activeBoard) afterStructure(r.board, r.ids)
  }
  const doGroup = () => { if (!canEdit || !activeBoard) return; const r = ops.groupNodes(activeBoard, ids, t("structure.designCanvasEditor.newName.GROUP")); if (r.id) afterStructure(r.board, [r.id]) }
  const doUngroup = () => { if (!canEdit || !activeBoard || ids.length !== 1) return; const r = ops.ungroupNode(activeBoard, ids[0]!); if (r.ids.length) afterStructure(r.board, r.ids) }
  const doAlign = (how: AlignHow) => edit((b) => ops.alignNodes(b, ids, how))
  const doOrder = (dir: 1 | -1) => edit((b) => ops.shiftOrder(b, ids, dir))
  const doSelectAll = () => {
    if (!activeBoard) return
    const parent = primary?.parent ?? activeBoard.nodes[0]!.id
    select(activeBoard.nodes.filter((n) => n.p === parent && n.visible !== false && !n.locked).map((n) => n.id), activeBoard.header.id)
  }
  const onMoveLayers = (moving: string[], parentId: string, index: number | undefined) => {
    if (!activeBoard || !canEdit) return
    let measured = boxes
    if (openBoards([activeBoard.header.id])) {
      const root = boardEls.current.get(activeBoard.header.id)?.querySelector("[data-board]")
      if (root) measured = measureBoxes(root, view.zoom)
    }
    opened.current.delete(activeBoard.header.id)
    edit((b) => ops.moveNodes(b, moving, parentId, index, measured))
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
    if (pickedSection && e.key === "Enter" && canPlace) { e.preventDefault(); setRenaming(pickedSection); return }
    if (pickedSection && (e.key === "Delete" || e.key === "Backspace")) { e.preventDefault(); dissolveSection(pickedSection); return }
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
    if (cur.fresh && value.trim() === "") { const next = ops.deleteNodes(activeBoard, [cur.id]); if (next !== activeBoard) { commit(next); select([]) } return }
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

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const qaLines = useMemo(() => (activeLive && !p.v1.has(activeLive.header.id) ? boardQaLines(activeLive) : undefined), [activeLive, p.v1])
  const dropInto = dropSection(gesture.current, preview) ?? null
  const endRenaming = useCallback(() => setRenaming(null), [])
  const probed = probe && !whole.has(probe) ? unknown.find((b) => b.header.id === probe) : undefined
  /** The colour of a board that is not in the page yet. */
  const sheetOf = (b: Board): string => resolver.hex((b.nodes[0]?.fills ?? []).find((f) => f.type === "SOLID" && f.visible !== false)?.color) ?? "transparent"
  // the list: the sections with their screens, then the screens that stand in none
  const boardById = new Map(listBoards.map((b) => [b.header.id, b] as const))
  const inSections = [...frames.keys()].map((name) => ({ name, boards: shownSpots.filter((x) => x.section === name).sort((a, b) => a.y - b.y || a.x - b.x).flatMap((x) => { const b = boardById.get(x.id); return b ? [b] : [] }) }))
  const loose = frames.size ? listBoards.filter((b) => !b.header.section) : listBoards
  /** A page of many sections lists their names; the one being worked in is open. */
  const sectionOpen = (name: string): boolean => sectionFolds.get(name) ?? (frames.size <= 6 || activeBoard?.header.section === name)
  // the screen's own panel: whole when nothing is picked, its head and checks over the sections when the screen itself is
  const boardPanel = (brief: boolean) => (activeBoard ? (
          <BoardPanel
            name={activeBoard.header.name}
            w={activeBoard.nodes[0]?.w ?? 0}
            h={activeBoard.nodes[0]?.h ?? 0}
            device={ke(`device.${kindOfBoard(activeBoard)}`)}
            status={activeBoard.header.status}
            dirty={p.dirty.has(activeBoard.header.id)}
            canEdit={canEdit}
            brief={brief}
            qa={qaLines}
            onOpenChecks={() => setInspTab("checks")}
            section={onKit ? undefined : {
              name: activeBoard.header.section ?? null,
              others: [...frames.keys()],
              fresh: activeBoard.header.section ? null : freeSection(sectionNameOf(activeBoard.header.name)),
              onPick: canPlace ? (name) => putInSection(activeBoard.header.id, name) : undefined,
            }}
            onRename={(v) => edit((b) => ({ ...b, header: { ...b.header, name: v }, nodes: b.nodes.map((n, i) => (i === 0 ? { ...n, name: v } : n)) }))}
            onSize={(w, h) => edit((b) => (b.nodes[0] ? setFields(b, b.nodes[0].id, { w, h, layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED" }) : b))}
          />
  ) : null)

  const zoomBy = (f: number) => setView((v) => zoomAt(v, clampZoom(v.zoom * f), { x: size.w / 2, y: size.h / 2 }))
  const boardRow = (b: Board, inside: boolean) => {
              const Dev = DEVICE_ICON[kindOfBoard(b)]
              const active = b.header.id === selectedBoardId
              const open = active && !folded
              const st = b.header.status
              const picked = active && sel.length <= 1 && (sel.length === 0 || sel[0] === b.header.id || sel[0] === b.nodes[0]?.id)
              return (
                <div key={b.header.id} data-testid="canvas-board-row" data-active={active ? "1" : undefined}>
                  <div className={cn("group flex h-8 items-center gap-1 pr-2.5 text-meta", inside ? "pl-5" : "pl-1.5", picked ? "bg-foreground/[0.1] text-foreground" : active ? "text-foreground" : "text-foreground/80 hover:bg-foreground/[0.05]")} data-status={st} data-layer-id={open ? b.nodes[0]?.id : undefined} onClick={(e) => { if (e.target === e.currentTarget && b.nodes[0]) select([b.nodes[0].id], b.header.id) }}>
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
                      onRename={(id, name) => edit((x) => ops.renameNode(x, id, name))}
                      onMove={onMoveLayers}
                    />
                  ) : null}
                </div>
              )
  }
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
                  <span className="flex-shrink-0 font-normal tabular-nums text-muted-foreground">{doc.boards.filter((b) => pageOf(b) === pg.id).length}</span>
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
            {canPlace && pageBoards.length > 1 ? <button type="button" className={cn(headerBtn, "h-6 w-6")} onClick={() => setArranging(true)} disabled={arranging} title={ke("section.arrangeTitle")} aria-label={ke("section.arrange")} data-testid="canvas-arrange">{arranging ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <SectionsGlyph className="h-3.5 w-3.5" />}</button> : null}
            {p.onAddBoard && !p.readOnly && page?.id !== UI_KIT_PAGE ? (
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
            {inSections.map(({ name, boards: list }) => {
              const open = sectionOpen(name)
              return (
                <div key={`section:${name}`} data-testid="canvas-section-row" data-section-row={name}>
                  <div className={cn("flex h-8 items-center gap-1 pl-1.5 pr-2.5 text-meta", pickedSection === name ? "bg-foreground/[0.1] text-foreground" : "text-foreground hover:bg-foreground/[0.05]")}>
                    <button type="button" className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground" onClick={() => setSectionFolds((m) => new Map(m).set(name, !open))} aria-label={t("structure.designCanvas.layers")} aria-expanded={open} data-testid="canvas-section-fold">
                      {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    </button>
                    <SectionsGlyph className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
                    <button type="button" className="h-full min-w-0 flex-1 truncate text-left font-medium" onClick={() => { focusSection(name); if (compact) setSheet(null) }} title={name}>{name}</button>
                    <span className="flex-shrink-0 tabular-nums text-muted-foreground">{list.length}</span>
                  </div>
                  {open ? list.map((b) => boardRow(b, true)) : null}
                </div>
              )
            })}
            {loose.map((b) => boardRow(b, false))}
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
            style={{ cursor: space.current ? "grab" : tool !== "select" ? "crosshair" : undefined }}
            // what is pressed is found by the view the editor knows: it is told first
            onPointerDownCapture={() => { if (pending.current.view) flushSync(endMove) }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onDoubleClick={onDoubleClick}
            data-testid="canvas-viewport"
            data-tool={tool}
          >
            <div ref={grid} aria-hidden className="pointer-events-none absolute bottom-0 right-0" style={{ left: -gridStep(view.zoom), top: -gridStep(view.zoom), transform: gridTransform(view), backgroundImage: "radial-gradient(circle, rgba(120,124,132,.38) 1px, transparent 1.4px)", backgroundSize: `${gridStep(view.zoom)}px ${gridStep(view.zoom)}px` }} data-testid="canvas-grid" />
            <div ref={world} className="absolute left-0 top-0" style={{ transform: worldTransform(view), transformOrigin: "0 0" }} data-testid="canvas-world" data-zoom={view.zoom}>
              {frames.size ? <SectionFrames frames={frames} zoom={view.zoom} picked={pickedSection} target={dropInto} renaming={renaming} counts={sectionCounts} onRename={renameSection} onRenameEnd={endRenaming} /> : null}
              {boards.map((board) => {
                const lb = live(board)
                const { w, h } = drawnSize(lb)
                const st = lb.header.status
                const active = board.header.id === selectedBoardId
                const caption = `${lb.header.name} ${Math.round(w)}${st ? ` · ${t(`structure.designCanvas.status.${st}`)}` : ""}${p.dirty.has(board.header.id) ? " •" : ""}`
                // (inside a section there is room for it only while the strip over the boards is as high as a line)
                // the name has the board's width and the gap to the next one; when that is too little to read, only the picked board is named
                const room = (w + 56) * view.zoom
                return (
                  <div key={board.header.id} data-board-wrap={board.header.id} ref={(el) => { if (el) boardEls.current.set(board.header.id, el); else boardEls.current.delete(board.header.id) }} className={cn("absolute shadow-sm", active && "z-[1]")} style={{ left: lb.header.x, top: lb.header.y, width: w || undefined, height: h || undefined }}>
                    {active || (room >= 72 && !(lb.header.section && SECTION_TOP * view.zoom < 22)) ? (
                      <div className={cn("absolute bottom-full left-0 mb-1.5 flex cursor-default items-center gap-1 whitespace-nowrap text-meta", active ? "font-medium text-foreground" : "text-muted-foreground")} style={{ transform: `scale(${1 / view.zoom})`, transformOrigin: "left bottom", maxWidth: active ? undefined : room }} title={caption} data-board-title data-status={st}>
                        {st === "approved" ? <Check className="h-3 w-3 flex-shrink-0 text-emerald-600" aria-hidden /> : st === "review" ? <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-amber-500" aria-hidden /> : null}
                        <span className="block min-w-0 truncate">{lb.header.name}</span>
                        {p.dirty.has(board.header.id) ? <span className="flex-shrink-0 text-muted-foreground" aria-hidden>•</span> : null}
                      </div>
                    ) : null}
                    {isDrawn(board) ? <div style={{ contentVisibility: active || isVisible(board) ? undefined : "hidden" }}>{pictures.has(board.header.id) ? <FarBoard picture={pictures.get(board.header.id)!} /> : whole.has(board.header.id) ? <RNodeView node={treeFor(board)} /> : <div style={{ width: w, height: h, backgroundColor: sheetOf(lb) }} data-testid="canvas-sheet" />}</div> : null}
                  </div>
                )
              })}
            {probed ? <div ref={probeEl} aria-hidden className="pointer-events-none invisible absolute left-0 top-0" style={{ contain: "layout style" }} data-testid="canvas-probe"><RNodeView node={treeFor(probed)} /></div> : null}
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
            <div ref={farHost} aria-hidden className="pointer-events-none invisible absolute left-0 top-0" style={{ contain: "layout style" }} />
            <div ref={overlay} className="absolute left-0 top-0 h-0 w-0">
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
            {/* on top only while the canvas is panned: the browser does not look for what is under the pointer among thousands of elements */}
            <div ref={cover} hidden className="absolute inset-0 z-10" onPointerMove={endMove} />
          </div>

          {/* top left: the folded layers panel comes back from here */}
          {!leftOpen ? (
            <div className={cn(pill, "absolute left-3 top-3 z-30")}>
              <button type="button" className={cn(headerBtn, "gap-1.5 pl-1.5 pr-2 text-caption")} onClick={() => togglePanel("left")} title={ke("panelLeft")} aria-label={ke("panelLeft")} data-testid="canvas-open-left"><PanelLeft {...headerIcon} />{t("structure.designCanvas.layers")}</button>
            </div>
          ) : null}
          {/* under it: the sections of the tab */}
          {p.rail?.(leftOpen && !compact ? "bottom-16 left-3 top-3" : "bottom-16 left-3 top-14")}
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
                    {canPlace && pageBoards.length > 1 ? <MenuRow label={ke("section.arrange")} disabled={arranging} onSelect={() => { close(); setArranging(true) }} testId="canvas-arrange-menu" /> : null}
                    <MenuRow label={t("structure.designCanvasLinks.mode")} checked={linkMode} onSelect={() => { close(); setLinkMode((x) => !x); setPickThen(null) }} testId="canvas-links-toggle" />
                    <MenuRow label={t("structure.designCanvas.themeDark")} checked={theme === "dark"} onSelect={() => { close(); p.onTheme(theme === "dark" ? "light" : "dark") }} testId="canvas-theme" />
                  </>
                )}
              </TextMenu>
            </span>
          </div>

          {p.tools ? <div className="absolute right-3 z-20 flex flex-col items-center gap-0.5 rounded-lg bg-background p-1 shadow-md ring-1 ring-border" style={{ top: 56 + barExtra }} data-testid="canvas-tools">{p.tools}</div> : null}
          {boards.length === 0 && page?.id === UI_KIT_PAGE ? (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 p-8 text-center" data-testid="canvas-kit-empty">
              <p className="text-heading font-medium text-foreground">{ke("uiKit")}</p>
              <p className="max-w-sm text-body text-muted-foreground">{ke("uiKitEmpty")}</p>
            </div>
          ) : null}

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
            above={arranging && unknown.length ? (
              <p className="pointer-events-none whitespace-nowrap rounded-sm bg-foreground px-2 py-0.5 text-meta tabular-nums text-background" data-testid="canvas-measuring">{ke("section.measuring", { done: pageBoards.length - unknown.length, total: pageBoards.length })}</p>
            ) : previewHint ? (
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
        ) : pickedSection && frames.has(pickedSection) ? (
          <SectionPanel name={pickedSection} count={sectionCounts.get(pickedSection) ?? 0} canEdit={canPlace} onRename={(to) => renameSection(pickedSection, to)} onTidy={() => { const moves = tidySection(spots, pickedSection); if (moves.length) p.onPlace?.(moves) }} onDissolve={() => dissolveSection(pickedSection)} />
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
