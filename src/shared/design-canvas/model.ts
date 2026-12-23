/**
 * The document model of the screen canvas: the node model of a real Figma file.
 *
 * Layer A: nodes keep the names and the enum values of the Figma REST API (`fills`, `layoutMode`, `itemSpacing`,
 * `characterStyleOverrides`, `interactions` ...). Fields Gora does not know are kept verbatim in `ext`. Layer B: `gora` (what makes a
 * design an app: bind, go, role, note) and `interactions` (the prototype). Both are never overwritten by a re-import.
 *
 * `NODE_FIELDS` is the one registry of node fields: it parses, validates, orders the keys and drops defaults, so nothing else lists them.
 * Pure TypeScript with zod: no DOM, no node, no electron.
 */
import { z } from "zod"

// ---- primitives ----
export const round4 = (n: number): number => Math.round(n * 10000) / 10000

/** A finite number; a numeric string is accepted; written with at most four decimals (so a second write is byte-identical). */
export const Num = z.preprocess((v) => (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : v), z.number().finite()).transform(round4)
const Bool = z.boolean()
const Str = z.string().max(100_000)
const ShortStr = z.string().max(400)

/** `#rrggbb[aa]` or a token `$name`. Figma's `{r,g,b,a}` (0..1) is accepted and becomes hex; `#rgb` is expanded; an opaque alpha is dropped. */
export const TOKEN_RE = /^\$[A-Za-z0-9_.\/-]{1,80}$/
const HEX_RE = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/
const to255 = (n: number): number => Math.min(255, Math.max(0, Math.round(n * 255)))
const hex2 = (n: number): string => n.toString(16).padStart(2, "0")
export function normalizeColor(v: unknown): unknown {
  if (typeof v === "object" && v !== null && "r" in v && "g" in v && "b" in v) {
    const c = v as { r: number; g: number; b: number; a?: number }
    if ([c.r, c.g, c.b].some((n) => typeof n !== "number")) return v
    const a = typeof c.a === "number" ? to255(c.a) : 255
    return `#${hex2(to255(c.r))}${hex2(to255(c.g))}${hex2(to255(c.b))}${a === 255 ? "" : hex2(a)}`
  }
  if (typeof v !== "string") return v
  let s = v.trim()
  if (s.startsWith("$")) return s
  s = s.toLowerCase()
  if (/^#[0-9a-f]{3}$/.test(s)) s = `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`
  if (/^#[0-9a-f]{4}$/.test(s)) s = `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}${s[4]}${s[4]}`
  if (/^#[0-9a-f]{8}$/.test(s) && s.endsWith("ff")) s = s.slice(0, 7)
  return s
}
export const Color = z.preprocess(normalizeColor, z.string().refine((s) => HEX_RE.test(s) || TOKEN_RE.test(s), "a colour is #rrggbb, #rrggbbaa or a token $name"))

const Vec = z.object({ x: Num, y: Num })
const Matrix = z.array(z.array(Num).length(3)).length(2)

// ---- enums (the Figma values) ----
export const NODE_TYPES = ["FRAME", "GROUP", "SECTION", "RECTANGLE", "ELLIPSE", "LINE", "STAR", "REGULAR_POLYGON", "VECTOR", "BOOLEAN_OPERATION", "TEXT", "COMPONENT", "COMPONENT_SET", "INSTANCE", "SLICE", "UNSUPPORTED"] as const
export type NodeType = (typeof NODE_TYPES)[number]
export const BLEND_MODES = ["PASS_THROUGH", "NORMAL", "DARKEN", "MULTIPLY", "LINEAR_BURN", "COLOR_BURN", "LIGHTEN", "SCREEN", "LINEAR_DODGE", "COLOR_DODGE", "OVERLAY", "SOFT_LIGHT", "HARD_LIGHT", "DIFFERENCE", "EXCLUSION", "HUE", "SATURATION", "COLOR", "LUMINOSITY"] as const
const BlendMode = z.enum(BLEND_MODES)

// ---- paints, effects, text style ----
export const PAINT_TYPES = ["SOLID", "GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND", "IMAGE", "EMOJI", "VIDEO"] as const
export const PaintSchema = z.object({
  type: z.enum(PAINT_TYPES),
  visible: Bool.optional(),
  opacity: Num.optional(),
  blendMode: BlendMode.optional(),
  color: Color.optional(),
  gradientStops: z.array(z.object({ position: Num, color: Color })).optional(),
  gradientHandlePositions: z.array(Vec).optional(),
  scaleMode: z.enum(["FILL", "FIT", "TILE", "STRETCH"]).optional(),
  /** `media/<hash>.<ext>` (a file of the canvas) or a placeholder `fig:<hash>` until the image is downloaded. */
  imageRef: z.string().max(1000).optional(),
  imageTransform: Matrix.optional(),
  scalingFactor: Num.optional(),
  rotation: Num.optional(),
}).passthrough()
export type Paint = z.infer<typeof PaintSchema>

export const EffectSchema = z.object({
  type: z.enum(["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"]),
  visible: Bool.optional(),
  color: Color.optional(),
  offset: Vec.optional(),
  radius: Num.optional(),
  spread: Num.optional(),
  blendMode: BlendMode.optional(),
  showShadowBehindNode: Bool.optional(),
}).passthrough()
export type Effect = z.infer<typeof EffectSchema>

export const TypeStyleSchema = z.object({
  fontFamily: ShortStr.optional(),
  fontPostScriptName: ShortStr.nullable().optional(),
  fontWeight: Num.optional(),
  fontSize: Num.optional(),
  italic: Bool.optional(),
  textCase: z.enum(["ORIGINAL", "UPPER", "LOWER", "TITLE", "SMALL_CAPS", "SMALL_CAPS_FORCED"]).optional(),
  textDecoration: z.enum(["NONE", "STRIKETHROUGH", "UNDERLINE"]).optional(),
  letterSpacing: Num.optional(),
  lineHeightPx: Num.optional(),
  lineHeightPercentFontSize: Num.optional(),
  lineHeightUnit: z.enum(["PIXELS", "FONT_SIZE_%", "INTRINSIC_%"]).optional(),
  textAlignHorizontal: z.enum(["LEFT", "RIGHT", "CENTER", "JUSTIFIED"]).optional(),
  textAlignVertical: z.enum(["TOP", "CENTER", "BOTTOM"]).optional(),
  textAutoResize: z.enum(["NONE", "WIDTH_AND_HEIGHT", "HEIGHT", "TRUNCATE"]).optional(),
  textTruncation: z.enum(["DISABLED", "ENDING"]).optional(),
  maxLines: Num.optional(),
  paragraphSpacing: Num.optional(),
  paragraphIndent: Num.optional(),
  fills: z.array(PaintSchema).optional(),
  hyperlink: z.object({ type: z.enum(["URL", "NODE"]), url: z.string().max(2000).optional(), nodeID: z.string().max(120).optional() }).passthrough().optional(),
  opentypeFlags: z.record(z.number()).optional(),
}).passthrough()
export type TypeStyle = z.infer<typeof TypeStyleSchema>

const PathSchema = z.object({ path: z.string().max(200_000), windingRule: z.enum(["NONZERO", "EVENODD"]).optional(), overrideID: Num.optional() }).passthrough()
export type GeometryPath = z.infer<typeof PathSchema>

// ---- prototype ----
export const InteractionSchema = z.object({
  trigger: z.object({ type: z.string().max(40) }).passthrough().nullable(),
  actions: z.array(z.object({ type: z.string().max(40) }).passthrough()).optional(),
}).passthrough()
export type Interaction = z.infer<typeof InteractionSchema>

/** Layer B: what makes a design an app. `bind` (endpoint or data field) and `go` (screen key) are written by Gora, never by an import. */
/** A backend binding of a node (src/shared/design-canvas/links.ts reads and projects it): list, value, form, field, call, route. */
export const BIND_KINDS = ["list", "value", "form", "field", "call", "route"] as const
export const BindSchema = z.object({
  kind: z.enum(BIND_KINDS),
  /** A request key `endpoint:GET /api/orders` (the one the structure and «Связи» know). */
  endpoint: ShortStr.optional(),
  /** The id of the screen's data read (list, value). */
  data: z.string().max(60).optional(),
  path: ShortStr.optional(),
  as: z.enum(["text", "src", "visible", "state"]).optional(),
  item: ShortStr.optional(),
  form: ShortStr.optional(),
  field: ShortStr.optional(),
  on: z.enum(["click", "submit"]).optional(),
  args: z.record(z.string().max(120)).optional(),
  /** Boards that show the loading / empty / error state of the read. */
  states: z.object({ loading: z.string().max(120).optional(), empty: z.string().max(120).optional(), error: z.string().max(120).optional() }).optional(),
  planned: Bool.optional(),
  by: z.enum(["owner", "agent", "suggest"]).optional(),
}) // unknown keys are dropped: a bind carries only what the panel and the projection know
export type Bind = z.infer<typeof BindSchema>

export const GoraSchema = z.object({
  role: ShortStr.optional(),
  bind: z.union([ShortStr, BindSchema]).optional(),
  go: ShortStr.optional(),
  data: z.record(z.unknown()).optional(),
  note: z.string().max(2000).optional(),
  /** A Gora icon name (canvas-icons.ts): the node draws that glyph with its stroke colour. */
  icon: ShortStr.optional(),
  /** The kit call that made this node (`comp ListRow "Склад" icon=folder`): a read prints that line while the subtree is still what it expands to. */
  kit: z.string().max(2000).optional(),
}).passthrough()
export type GoraLayer = z.infer<typeof GoraSchema>

const Padding = Num
const SizingMode = z.enum(["FIXED", "HUG", "FILL"])

/** The registry: field name to its schema, in the order the keys are written. Everything about a node field starts here. */
export const FIELD_SCHEMAS = {
  // box
  x: Num, y: Num, w: Num, h: Num, rotation: Num,
  /** A reflection of the node's own axes (Figma: a negative determinant); applied before the rotation. */
  flip: z.enum(["X", "Y"]),
  visible: Bool, locked: Bool, opacity: Num, blendMode: BlendMode,
  isMask: Bool, maskType: z.enum(["ALPHA", "VECTOR", "LUMINANCE"]),
  clipsContent: Bool,
  constraints: z.object({ horizontal: z.enum(["MIN", "MAX", "CENTER", "STRETCH", "SCALE", "LEFT", "RIGHT", "LEFT_RIGHT", "TOP", "BOTTOM", "TOP_BOTTOM"]), vertical: z.enum(["MIN", "MAX", "CENTER", "STRETCH", "SCALE", "LEFT", "RIGHT", "LEFT_RIGHT", "TOP", "BOTTOM", "TOP_BOTTOM"]) }),
  // auto-layout of the node as a container
  layoutMode: z.enum(["NONE", "HORIZONTAL", "VERTICAL", "GRID"]),
  layoutWrap: z.enum(["NO_WRAP", "WRAP"]),
  primaryAxisSizingMode: z.enum(["FIXED", "AUTO"]),
  counterAxisSizingMode: z.enum(["FIXED", "AUTO"]),
  primaryAxisAlignItems: z.enum(["MIN", "CENTER", "MAX", "SPACE_BETWEEN"]),
  counterAxisAlignItems: z.enum(["MIN", "CENTER", "MAX", "BASELINE"]),
  counterAxisAlignContent: z.enum(["AUTO", "SPACE_BETWEEN"]),
  paddingLeft: Padding, paddingRight: Padding, paddingTop: Padding, paddingBottom: Padding,
  itemSpacing: Num, counterAxisSpacing: Num,
  itemReverseZIndex: Bool, strokesIncludedInLayout: Bool,
  gridColumnCount: Num, gridRowCount: Num, gridColumnGap: Num, gridRowGap: Num,
  gridColumnsSizing: ShortStr, gridRowsSizing: ShortStr,
  // the node as a child of an auto-layout
  layoutPositioning: z.enum(["AUTO", "ABSOLUTE"]),
  layoutAlign: z.enum(["INHERIT", "STRETCH", "MIN", "CENTER", "MAX"]),
  layoutGrow: z.union([z.literal(0), z.literal(1)]),
  layoutSizingHorizontal: SizingMode, layoutSizingVertical: SizingMode,
  minWidth: Num, maxWidth: Num, minHeight: Num, maxHeight: Num,
  gridChildHorizontalAlign: z.enum(["AUTO", "MIN", "CENTER", "MAX"]), gridChildVerticalAlign: z.enum(["AUTO", "MIN", "CENTER", "MAX"]),
  gridRowSpan: Num, gridColumnSpan: Num, gridRowAnchorIndex: Num, gridColumnAnchorIndex: Num,
  // paint
  fills: z.array(PaintSchema),
  strokes: z.array(PaintSchema),
  strokeWeight: Num,
  strokeAlign: z.enum(["INSIDE", "OUTSIDE", "CENTER"]),
  individualStrokeWeights: z.object({ top: Num, right: Num, bottom: Num, left: Num }),
  strokeDashes: z.array(Num),
  strokeCap: z.enum(["NONE", "ROUND", "SQUARE", "LINE_ARROW", "TRIANGLE_ARROW", "DIAMOND_FILLED", "CIRCLE_FILLED", "TRIANGLE_FILLED", "WASHI_TAPE_1", "WASHI_TAPE_2", "WASHI_TAPE_3", "WASHI_TAPE_4", "WASHI_TAPE_5", "WASHI_TAPE_6"]),
  strokeJoin: z.enum(["MITER", "BEVEL", "ROUND"]),
  cornerRadius: Num,
  rectangleCornerRadii: z.array(Num).length(4),
  cornerSmoothing: Num,
  effects: z.array(EffectSchema),
  // text
  characters: Str,
  style: TypeStyleSchema,
  characterStyleOverrides: z.array(Num),
  styleOverrideTable: z.record(TypeStyleSchema),
  // vector
  fillGeometry: z.array(PathSchema),
  strokeGeometry: z.array(PathSchema),
  booleanOperation: z.enum(["UNION", "INTERSECT", "SUBTRACT", "EXCLUDE"]),
  arcData: z.object({ startingAngle: Num, endingAngle: Num, innerRadius: Num }),
  pointCount: Num, starInnerRadius: Num,
  // components
  componentId: z.string().max(120),
  componentProperties: z.record(z.unknown()),
  /** Overrides of an instance: the id of a node inside the component (`3:4`, nested `3:4;5:6`) to the fields that differ. */
  overrides: z.record(z.record(z.unknown())),
  variantProperties: z.record(z.string()),
  // prototype and Gora
  interactions: z.array(InteractionSchema),
  gora: GoraSchema,
  ext: z.record(z.unknown()),
} as const

export type FieldName = keyof typeof FIELD_SCHEMAS
export const FIELD_ORDER = Object.keys(FIELD_SCHEMAS) as FieldName[]
export type NodeFields = { [K in FieldName]?: z.infer<(typeof FIELD_SCHEMAS)[K]> }

/** Values that are not written (a missing field means this). Everything else, `[]` and `{}` included, is written as it is. */
export const FIELD_DEFAULTS: Partial<Record<FieldName, unknown>> = {
  rotation: 0, visible: true, locked: false, opacity: 1, isMask: false, clipsContent: false,
  constraints: { horizontal: "MIN", vertical: "MIN" },
  layoutMode: "NONE", layoutWrap: "NO_WRAP", primaryAxisSizingMode: "FIXED", counterAxisSizingMode: "FIXED",
  primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN", counterAxisAlignContent: "AUTO",
  paddingLeft: 0, paddingRight: 0, paddingTop: 0, paddingBottom: 0, itemSpacing: 0, counterAxisSpacing: 0,
  layoutPositioning: "AUTO", layoutAlign: "INHERIT", layoutGrow: 0,
  fills: [], strokes: [], effects: [],
}

export interface CanvasNode extends NodeFields {
  /** The Figma id verbatim (`12:34`, `I12:34;56:78`); a node made in Gora gets a short id. */
  id: string
  type: NodeType
  name: string
  /** Parent node id; absent on the root of a board. */
  p?: string
}

export const ID_RE = /^[A-Za-z0-9_.:;-]{1,120}$/

// ---- boards and the document ----
export interface BoardHeader {
  id: string
  name: string
  /** The page the board belongs to (`index.json`). */
  page: string
  /** Position of the board on the page, in canvas units. */
  x: number
  y: number
  /** `screen:<app>/<slug>` once the owner links the board to a screen. */
  screen?: string
  /** Device key: `m390`, `web1200`. */
  dev?: string
  section?: string
  /** Where the screen stands: draft, on review, approved (shown in its caption on the canvas). */
  status?: "draft" | "review" | "approved"
  /** The recorded checks of the board (qa.ts): a layout check, a picture in each theme, the critic's verdict, each for one content `rev`. */
  qa?: BoardQa
}
export interface BoardQa {
  check?: { rev: string; errors: number; warns: number; measured: boolean; at: number }
  shots?: Partial<Record<"light" | "dark", { rev: string; scale: number; at: number }>>
  critic?: { rev: string; blockers: number; majors: number; at: number; summary: string; rounds?: number }
  /** On a board of the UI kit: what each component looked like when it was last seen in a picture and by the critic. */
  comps?: Partial<Record<"light" | "dark" | "critic", Record<string, string>>>
}
export interface Board { header: BoardHeader; nodes: CanvasNode[] }

export interface PageInfo {
  id: string
  name: string
  /** Folder under `pages/`. */
  dir: string
  backgroundColor?: string
  flowStartingPoints?: Array<{ nodeId: string; name: string }>
  prototypeDevice?: Record<string, unknown>
}
export interface CanvasIndex {
  v: 2
  source?: { fileKey: string; name?: string; version?: string; importedAt?: string }
  pages: PageInfo[]
}

export interface VariableDef { id: string; name: string; type: "COLOR" | "FLOAT" | "STRING" | "BOOLEAN"; values: Record<string, string | number | boolean> }
export interface VariableCollection { id: string; name: string; modes: Array<{ modeId: string; name: string }>; defaultModeId: string; variables: VariableDef[] }
export interface VariablesFile { collections: VariableCollection[] }
export interface ComponentMeta { name: string; key?: string; description?: string; componentSetId?: string }
export interface StyleMeta { name: string; styleType: "FILL" | "TEXT" | "EFFECT" | "GRID"; key?: string; description?: string }

export interface CanvasDocument {
  index: CanvasIndex
  boards: Board[]
  variables: VariablesFile
  components: Record<string, ComponentMeta>
  styles: Record<string, StyleMeta>
}

export const emptyDocument = (): CanvasDocument => ({ index: { v: 2, pages: [] }, boards: [], variables: { collections: [] }, components: {}, styles: {} })

export const VariablesSchema = z.object({
  collections: z.array(z.object({
    id: z.string().max(120), name: ShortStr,
    modes: z.array(z.object({ modeId: z.string().max(120), name: ShortStr })),
    defaultModeId: z.string().max(120),
    variables: z.array(z.object({
      id: z.string().max(120), name: ShortStr, type: z.enum(["COLOR", "FLOAT", "STRING", "BOOLEAN"]),
      values: z.record(z.union([Color, Num, z.string().max(2000), z.boolean()])),
    })),
  })),
})

// ---- tree helpers ----
export interface BoardTree {
  root: CanvasNode
  byId: Map<string, CanvasNode>
  children: Map<string, CanvasNode[]>
}
/** The parent/children view of a board's flat node list (line order is z-order, bottom first). */
export function treeOf(board: Board): BoardTree {
  const byId = new Map<string, CanvasNode>()
  const children = new Map<string, CanvasNode[]>()
  for (const n of board.nodes) byId.set(n.id, n)
  for (const n of board.nodes) {
    if (n.p === undefined || n.p === n.id || !byId.has(n.p)) continue
    const list = children.get(n.p)
    if (list) list.push(n)
    else children.set(n.p, [n])
  }
  return { root: board.nodes[0]!, byId, children }
}
export const isContainer = (t: NodeType): boolean => t === "FRAME" || t === "GROUP" || t === "SECTION" || t === "COMPONENT" || t === "COMPONENT_SET" || t === "INSTANCE" || t === "BOOLEAN_OPERATION"
