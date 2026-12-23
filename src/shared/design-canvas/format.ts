/**
 * The board file of the screen canvas, v2.
 *
 * One JSONL file per top-level frame (a "board"): line 1 is the header, every next line is one node (the first is the root and has the
 * board's id), the line order is the depth-first z-order (a parent comes before its children, `p` names the parent). Keys are written
 * in the fixed order of `FIELD_ORDER`, defaults are not written, numbers have at most four decimals, `ext` is key-sorted: parse then
 * write then parse then write gives the same bytes.
 *
 * Parsing is forgiving and reports EVERYTHING at once: a bad line is skipped, a bad field is dropped, both listed with their line, so an
 * agent corrects a whole board in one round. Unknown fields are not errors: they go to `ext` and come back verbatim.
 * Nothing here touches the disk (src/main/lib/design/canvas-store.ts).
 */
import { translit } from "./translit"
import { z } from "zod"
import { FIELD_DEFAULTS, FIELD_ORDER, FIELD_SCHEMAS, ID_RE, NODE_TYPES, VariablesSchema, type Board, type BoardHeader, type CanvasIndex, type CanvasNode, type FieldName, type NodeType, type PageInfo, type VariablesFile } from "./model"

export const CANVAS_DIR = "canvas"
export const CANVAS_FORMAT_VERSION = 2
export const CANVAS_LIMITS = {
  /** One board file, in UTF-8 bytes. */
  fileBytes: 2 * 1024 * 1024,
  /** Nodes in one board. */
  nodes: 5000,
  /** Boards per import / per document read. */
  boards: 1200,
  /** One image in `media/`, in bytes. */
  mediaBytes: 8 * 1024 * 1024,
  /** A small metadata file (index, variables, components, styles). */
  metaBytes: 2 * 1024 * 1024,
} as const

export interface FrameIssue { line: number; field?: string; message: string }
export interface ParsedBoard { ok: boolean; board: Board | null; errors: FrameIssue[]; warnings: FrameIssue[] }

const NODE_TYPE_SET = new Set<string>(NODE_TYPES)
const HeaderSchema = z.object({
  v: z.literal(2),
  kind: z.literal("board"),
  id: z.string().regex(ID_RE),
  name: z.string().max(400),
  page: z.string().max(120),
  x: z.number().finite(),
  y: z.number().finite(),
  screen: z.string().max(200).optional(),
  dev: z.string().max(16).optional(),
  section: z.string().max(120).optional(),
  status: z.enum(["draft", "review", "approved"]).optional(),
  qa: z.object({
    check: z.object({ rev: z.string().max(40), errors: z.number().int().min(0), warns: z.number().int().min(0), measured: z.boolean(), at: z.number() }).optional(),
    shots: z.object({ light: z.object({ rev: z.string().max(40), scale: z.number(), at: z.number() }).optional(), dark: z.object({ rev: z.string().max(40), scale: z.number(), at: z.number() }).optional() }).optional(),
    critic: z.object({ rev: z.string().max(40), blockers: z.number().int().min(0), majors: z.number().int().min(0), at: z.number(), summary: z.string().max(4000), rounds: z.number().int().min(0).optional() }).optional(),
    comps: z.object({ light: z.record(z.string().max(40)).optional(), dark: z.record(z.string().max(40)).optional(), critic: z.record(z.string().max(40)).optional() }).optional(),
  }).optional().catch(undefined),
}).passthrough()

const byteLength = (s: string): number => new TextEncoder().encode(s).length

/** Deep key sort (arrays keep their order): the canonical form of the open `ext` bag. */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value).sort()) out[k] = sortKeys((value as Record<string, unknown>)[k])
    return out
  }
  return value
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** One field through its schema (the importer uses it to move what does not fit into `ext`). */
export function parseField(field: FieldName, value: unknown): { ok: true; data: unknown } | { ok: false; message: string } {
  const r = (FIELD_SCHEMAS[field] as z.ZodTypeAny).safeParse(value)
  return r.success ? { ok: true, data: r.data } : { ok: false, message: r.error.issues.slice(0, 2).map((i) => `${i.path.length ? i.path.join(".") + ": " : ""}${i.message}`).join("; ") }
}

/** Parse one node object (a line, or a Figma node mapped by the importer). Invalid known fields are dropped and listed. */
export function parseNodeObject(raw: Record<string, unknown>, line: number, errors: FrameIssue[], warnings: FrameIssue[]): CanvasNode | null {
  const id = raw.id
  if (typeof id !== "string" || !ID_RE.test(id)) { errors.push({ line, field: "id", message: "id is required: 1-120 characters of A-Za-z0-9_.:;-" }); return null }
  const name = typeof raw.name === "string" ? raw.name.slice(0, 400) : (warnings.push({ line, field: "name", message: "name is missing: the id is used" }), id)
  let type: NodeType
  const ext: Record<string, unknown> = {}
  if (typeof raw.type === "string" && NODE_TYPE_SET.has(raw.type)) type = raw.type as NodeType
  else {
    type = "UNSUPPORTED"
    if (typeof raw.type === "string") ext._type = raw.type
    else errors.push({ line, field: "type", message: "type is required (FRAME, TEXT, RECTANGLE ...)" })
  }
  const node: Record<string, unknown> = { id, type, name }
  if (raw.p !== undefined) {
    if (typeof raw.p === "string" && ID_RE.test(raw.p)) node.p = raw.p
    else errors.push({ line, field: "p", message: "p must be the id of the parent node" })
  }
  const parsed: Partial<Record<FieldName, unknown>> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === "id" || key === "type" || key === "name" || key === "p") continue
    if (Object.hasOwn(FIELD_SCHEMAS, key)) {
      const field = key as FieldName
      const r = (FIELD_SCHEMAS[field] as z.ZodTypeAny).safeParse(value)
      if (r.success) parsed[field] = r.data
      else errors.push({ line, field: key, message: r.error.issues.slice(0, 2).map((i) => `${i.path.length ? i.path.join(".") + ": " : ""}${i.message}`).join("; ") })
    } else ext[key] = value
  }
  // `ext` given as a field: merge (the explicit bag first)
  const bag = parsed.ext as Record<string, unknown> | undefined
  const merged = { ...(bag ?? {}), ...ext }
  delete parsed.ext
  Object.assign(node, parsed)
  if (Object.keys(merged).length) node.ext = merged
  return node as unknown as CanvasNode
}

/** A field value through its schema: the same keys in the same order whoever built the object (a parse of a written line gives the same). */
function canon(f: FieldName, v: unknown): unknown {
  if (typeof v !== "object" || v === null) return v
  const r = (FIELD_SCHEMAS[f] as z.ZodTypeAny).safeParse(v)
  return r.success ? r.data : v
}

/** The canonical line of a node: fixed key order, defaults dropped, `ext` sorted. */
export function nodeLine(n: CanvasNode): string {
  const out: Record<string, unknown> = { id: n.id, type: n.type, name: n.name }
  if (n.p !== undefined) out.p = n.p
  const rec = n as unknown as Record<string, unknown>
  for (const f of FIELD_ORDER) {
    const v = rec[f]
    if (v === undefined) continue
    if (f in FIELD_DEFAULTS && sameValue(FIELD_DEFAULTS[f], v)) continue
    if (f === "ext") { if (Object.keys(v as object).length) out.ext = sortKeys(v); continue }
    out[f] = canon(f, v)
  }
  return JSON.stringify(out)
}

export function headerLine(h: BoardHeader): string {
  const out: Record<string, unknown> = { v: 2, kind: "board", id: h.id, name: h.name, page: h.page, x: h.x, y: h.y }
  if (h.screen !== undefined) out.screen = h.screen
  if (h.dev !== undefined) out.dev = h.dev
  if (h.section !== undefined) out.section = h.section
  if (h.status !== undefined) out.status = h.status
  if (h.qa !== undefined && Object.keys(h.qa).length) out.qa = h.qa
  return JSON.stringify(out)
}

export function serializeBoard(board: Board): string {
  return [headerLine(board.header), ...board.nodes.map(nodeLine)].join("\n") + "\n"
}

export function parseBoard(text: string): ParsedBoard {
  const errors: FrameIssue[] = []
  const warnings: FrameIssue[] = []
  const fail = (): ParsedBoard => ({ ok: false, board: null, errors, warnings })
  if (byteLength(text) > CANVAS_LIMITS.fileBytes) { errors.push({ line: 1, message: `the board is larger than ${CANVAS_LIMITS.fileBytes} bytes` }); return fail() }
  const lines = text.split("\n")
  while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop()
  if (lines.length === 0) { errors.push({ line: 1, message: "the file is empty: line 1 must be the board header" }); return fail() }
  let headRaw: unknown
  try { headRaw = JSON.parse(lines[0]!) } catch { errors.push({ line: 1, message: "line 1 is not JSON: it must be the board header" }); return fail() }
  const head = HeaderSchema.safeParse(headRaw)
  if (!head.success) {
    for (const i of head.error.issues.slice(0, 6)) errors.push({ line: 1, field: i.path.join("."), message: i.message })
    return fail()
  }
  const h = head.data
  const header: BoardHeader = { id: h.id, name: h.name, page: h.page, x: h.x, y: h.y, ...(h.screen !== undefined ? { screen: h.screen } : {}), ...(h.dev !== undefined ? { dev: h.dev } : {}), ...(h.section !== undefined ? { section: h.section } : {}), ...(h.status !== undefined ? { status: h.status } : {}), ...(h.qa !== undefined ? { qa: h.qa } : {}) }
  if (lines.length - 1 > CANVAS_LIMITS.nodes) errors.push({ line: CANVAS_LIMITS.nodes + 2, message: `more than ${CANVAS_LIMITS.nodes} nodes in one board` })
  const nodes: CanvasNode[] = []
  const seen = new Set<string>()
  for (let i = 1; i < lines.length && i <= CANVAS_LIMITS.nodes; i++) {
    const text1 = lines[i]!
    if (text1.trim() === "") continue
    let raw: unknown
    try { raw = JSON.parse(text1) } catch { errors.push({ line: i + 1, message: "not JSON: one node per line" }); continue }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { errors.push({ line: i + 1, message: "a node is a JSON object" }); continue }
    const node = parseNodeObject(raw as Record<string, unknown>, i + 1, errors, warnings)
    if (!node) continue
    if (seen.has(node.id)) {
      let k = 2
      while (seen.has(`${node.id}~${k}`)) k++
      warnings.push({ line: i + 1, field: "id", message: `duplicate id ${node.id}: renamed to ${node.id}~${k}` })
      node.id = `${node.id}~${k}`
    }
    seen.add(node.id)
    nodes.push(node)
  }
  if (nodes.length === 0) { errors.push({ line: 2, message: "the board has no nodes: the first node line is the root frame" }); return fail() }
  if (nodes[0]!.id !== header.id) warnings.push({ line: 2, field: "id", message: `the root node id ${nodes[0]!.id} differs from the board id ${header.id}` })
  delete (nodes[0] as { p?: string }).p
  // parents: missing -> the root; a cycle -> the root
  const root = nodes[0]!
  const parentOf = new Map(nodes.map((n) => [n.id, n.p] as const))
  nodes.forEach((n, idx) => {
    if (idx === 0) return
    if (n.p === undefined || !seen.has(n.p)) {
      warnings.push({ line: idx + 2, field: "p", message: n.p === undefined ? "no parent: put under the root" : `parent ${n.p} does not exist: put under the root` })
      n.p = root.id
      parentOf.set(n.id, root.id)
      return
    }
    let cur: string | undefined = n.p
    for (let step = 0; cur !== undefined && step <= nodes.length; step++) {
      if (cur === n.id) { warnings.push({ line: idx + 2, field: "p", message: "the parent chain loops: put under the root" }); n.p = root.id; parentOf.set(n.id, root.id); break }
      cur = parentOf.get(cur)
    }
  })
  const ok = errors.length === 0
  return { ok, board: { header, nodes }, errors, warnings }
}

// ---- the small files ----
const pretty = (v: unknown): string => JSON.stringify(v, null, 2) + "\n"

export function serializeIndex(index: CanvasIndex): string {
  const pages = index.pages.map((p) => ({ id: p.id, name: p.name, dir: p.dir, ...(p.backgroundColor ? { backgroundColor: p.backgroundColor } : {}), ...(p.flowStartingPoints?.length ? { flowStartingPoints: p.flowStartingPoints } : {}), ...(p.prototypeDevice ? { prototypeDevice: sortKeys(p.prototypeDevice) } : {}) }))
  return pretty({ v: 2, ...(index.source ? { source: index.source } : {}), pages })
}
export function parseIndex(text: string | null): CanvasIndex {
  const empty: CanvasIndex = { v: 2, pages: [] }
  if (!text) return empty
  try {
    const raw = JSON.parse(text) as { source?: CanvasIndex["source"]; pages?: unknown }
    const pages: PageInfo[] = []
    for (const p of Array.isArray(raw.pages) ? raw.pages : []) {
      const r = p as Partial<PageInfo>
      if (typeof r.id === "string" && typeof r.name === "string" && typeof r.dir === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(r.dir) && r.dir !== "." && r.dir !== "..") {
        pages.push({ id: r.id, name: r.name, dir: r.dir, ...(typeof r.backgroundColor === "string" ? { backgroundColor: r.backgroundColor } : {}), ...(Array.isArray(r.flowStartingPoints) ? { flowStartingPoints: r.flowStartingPoints } : {}), ...(r.prototypeDevice ? { prototypeDevice: r.prototypeDevice } : {}) })
      }
    }
    return { v: 2, ...(raw.source && typeof raw.source.fileKey === "string" ? { source: raw.source } : {}), pages }
  } catch { return empty }
}
export function serializeVariables(v: VariablesFile): string {
  return pretty(VariablesSchema.parse(v))
}
export function parseVariables(text: string | null): VariablesFile {
  if (!text) return { collections: [] }
  try {
    const r = VariablesSchema.safeParse(JSON.parse(text))
    return r.success ? (r.data as VariablesFile) : { collections: [] }
  } catch { return { collections: [] } }
}
export function serializeRecord(rec: Record<string, unknown>): string {
  return pretty(sortKeys(rec))
}
export function parseRecord<T>(text: string | null): Record<string, T> {
  if (!text) return {}
  try {
    const raw = JSON.parse(text)
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, T>) : {}
  } catch { return {} }
}

/** File names. A board id has `:` and `;`, which are not good in a path: they become `-` and `_`. */
export const idToFile = (id: string): string => id.replace(/:/g, "-").replace(/;/g, "_")
export const slugOf = (name: string): string => {
  const s = translit(name.toLowerCase()).normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
  return s || "board"
}
export const boardFileName = (h: Pick<BoardHeader, "id" | "name">): string => `${slugOf(h.name)}.${idToFile(h.id)}.jsonl`
