/**
 * The fidelity report: every imported frame drawn by Gora (the server PNG) against Figma's own picture of it (the plugin's render
 * or `/v1/images`), by pixels (share of matching pixels after a 1 px blur) and by boxes (every node's box in the browser layout against
 * Figma's `absoluteBoundingBox`). Stored in `.gora/design/canvas/fidelity/` with small pictures: Gora, Figma, the difference.
 */
import { lstat, readFile, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { CANVAS_DIR } from "../../../shared/design-canvas/format"
import type { Board, CanvasDocument } from "../../../shared/design-canvas/model"
import { measureBoard, type MeasuredBoard } from "./canvas-png"
import { canvasDir } from "./canvas-store"
import { decodePng, diffRasters, encodePng, thumbnail } from "./png-raster"
import { plainEntry, withDesignLock, writeDesignAtomic } from "./store"

type Box = { x: number; y: number; w: number; h: number }
export interface BoxDiff { compared: number; bad: number; match: number; worst: Array<{ id: string; name: string; dx: number; dy: number; dw: number; dh: number }> }
export interface FrameFidelity {
  id: string
  name: string
  w: number
  h: number
  status: "ok" | "noReference" | "error"
  /** 0..1 share of matching pixels; null when there is no Figma picture. */
  pixelMatch: number | null
  boxMatch: number | null
  /** 0..100, pixels and boxes together. */
  score: number | null
  sizeMismatch?: { gora: [number, number]; figma: [number, number] }
  worstBoxes: BoxDiff["worst"]
  /** File names under `fidelity/`. */
  thumbs?: { gora: string; figma: string; diff: string }
  message?: string
}
export interface FidelityReport { v: 1; createdAt: string; source: string; frames: FrameFidelity[]; /** Mean score of the frames that have one. */ score: number | null; fontsMissing: string[]; notes: string[] }

export const FIDELITY_REL = `${CANVAS_DIR}/fidelity`
const SAFE = /^[A-Za-z0-9_-]{1,80}$/
export const thumbKey = (boardId: string): string => boardId.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 70)
const BOX_TOL = 1.5

/** Board-relative boxes of the nodes of a Figma frame (by node id) from the REST tree. */
export function figmaBoxes(frame: Record<string, any>): Record<string, Box> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: Record<string, Box> = {}
  const root = frame.absoluteBoundingBox as { x: number; y: number } | undefined
  if (!root) return out
  const walk = (n: Record<string, any>, depth: number): void => { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (depth > 200 || !n) return
    const b = n.absoluteBoundingBox as { x: number; y: number; width: number; height: number } | undefined
    // a node that is rotated or flipped has a bounding box of its rotated shape: not comparable with the box Gora lays out
    const tf = n.relativeTransform as number[][] | undefined
    const rotated = tf && (Math.abs(tf[0]?.[1] ?? 0) > 1e-6 || Math.abs(tf[1]?.[0] ?? 0) > 1e-6)
    if (b && n.visible !== false && !rotated && typeof n.id === "string") out[n.id] = { x: b.x - root.x, y: b.y - root.y, w: b.width, h: b.height }
    if (Array.isArray(n.children)) for (const c of n.children) walk(c, depth + 1)
  }
  walk(frame, 0)
  return out
}

export function compareBoxes(gora: Record<string, Box>, figma: Record<string, Box>, names: Record<string, string> = {}): BoxDiff {
  let compared = 0, bad = 0
  const diffs: BoxDiff["worst"] = []
  for (const [id, f] of Object.entries(figma)) {
    const g = gora[id]
    if (!g) continue
    compared++
    const d = { dx: g.x - f.x, dy: g.y - f.y, dw: g.w - f.w, dh: g.h - f.h }
    const worst = Math.max(...Object.values(d).map(Math.abs))
    if (worst > BOX_TOL) { bad++; diffs.push({ id, name: names[id] ?? id, ...Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Math.round(v * 10) / 10])) as typeof d }) }
  }
  diffs.sort((a, b) => Math.max(...[b.dx, b.dy, b.dw, b.dh].map(Math.abs)) - Math.max(...[a.dx, a.dy, a.dw, a.dh].map(Math.abs)))
  return { compared, bad, match: compared ? 1 - bad / compared : 1, worst: diffs.slice(0, 6) }
}

export interface FidelityInput {
  root: string
  doc: CanvasDocument
  /** Boards to check (the imported ones). */
  boards: Board[]
  /** Figma's picture of a frame (PNG bytes), or null when there is none. */
  reference: (boardId: string) => Promise<Uint8Array | null>
  /** The REST node of a frame, for the boxes. */
  figmaNode?: (boardId: string) => Record<string, any> | undefined // eslint-disable-line @typescript-eslint/no-explicit-any
  media?: (src: string) => string | null | undefined
  fonts?: string[]
  extraFontCss?: string
  source: string
  fontsMissing?: string[]
  notes?: string[]
  /** Cap on the frames checked (each takes about a second). */
  limit?: number
  measure?: (board: Board) => Promise<MeasuredBoard>
  progress?: (done: number, total: number) => void
}

export async function runFidelity(input: FidelityInput): Promise<FidelityReport> {
  const limit = input.limit ?? 24
  const boards = input.boards.slice(0, limit)
  const frames: FrameFidelity[] = []
  const files: Array<[string, Uint8Array]> = []
  const notes = [...(input.notes ?? [])]
  if (input.boards.length > boards.length) notes.push(`only the first ${boards.length} of ${input.boards.length} frames were checked`)
  const measure = input.measure ?? ((b: Board) => measureBoard(b, { doc: input.doc, media: input.media, fonts: input.fonts, extraFontCss: input.extraFontCss }))
  let done = 0
  input.progress?.(0, boards.length)
  for (const board of boards) {
    const root = board.nodes[0]!
    const base = { id: board.header.id, name: board.header.name, w: Math.round(root.w ?? 0), h: Math.round(root.h ?? 0), worstBoxes: [] as BoxDiff["worst"] }
    try {
      const ref = await input.reference(board.header.id)
      const m = await measure(board)
      const goraRaster = decodePng(Buffer.from(m.png))
      const node = input.figmaNode?.(board.header.id)
      const names = Object.fromEntries(board.nodes.map((n) => [n.id, n.name]))
      const boxes = node ? compareBoxes(m.boxes, figmaBoxes(node), names) : null
      if (!ref) {
        frames.push({ ...base, status: "noReference", pixelMatch: null, boxMatch: boxes ? boxes.match : null, score: boxes ? Math.round(boxes.match * 100) : null, worstBoxes: boxes?.worst ?? [], message: "Figma gave no picture of this frame" })
      } else {
        const figmaRaster = decodePng(Buffer.from(ref))
        const d = diffRasters(goraRaster, figmaRaster)
        const k = thumbKey(board.header.id)
        const names3 = { gora: `${k}-gora.png`, figma: `${k}-figma.png`, diff: `${k}-diff.png` }
        files.push([names3.gora, encodePng(thumbnail(goraRaster))], [names3.figma, encodePng(thumbnail(figmaRaster))], [names3.diff, encodePng(thumbnail(d.diff))])
        const score = Math.round(100 * (boxes && boxes.compared ? 0.8 * d.match + 0.2 * boxes.match : d.match))
        frames.push({ ...base, status: "ok", pixelMatch: Math.round(d.match * 10000) / 10000, boxMatch: boxes ? Math.round(boxes.match * 10000) / 10000 : null, score, ...(d.sizeMismatch ? { sizeMismatch: { gora: [goraRaster.width, goraRaster.height] as [number, number], figma: [figmaRaster.width, figmaRaster.height] as [number, number] } } : {}), worstBoxes: boxes?.worst ?? [], thumbs: names3 })
      }
    } catch (e) {
      frames.push({ ...base, status: "error", pixelMatch: null, boxMatch: null, score: null, message: e instanceof Error ? e.message.slice(0, 200) : "failed" })
    }
    done++
    input.progress?.(done, boards.length)
  }
  const scored = frames.filter((f) => f.score !== null)
  const report: FidelityReport = { v: 1, createdAt: new Date().toISOString(), source: input.source, frames, score: scored.length ? Math.round(scored.reduce((a, f) => a + f.score!, 0) / scored.length) : null, fontsMissing: input.fontsMissing ?? [], notes }
  await writeReport(input.root, report, files)
  return report
}

async function writeReport(root: string, report: FidelityReport, files: Array<[string, Uint8Array]>): Promise<void> {
  await withDesignLock(root, async () => {
    const dir = await canvasDir(root)
    if (dir) { // the old pictures go: a report is always of the last import
      const old = join(dir, "fidelity")
      await plainEntry(old) // a linked folder is refused before anything in it is removed
      for (const name of await readdir(old).catch(() => [] as string[])) if (/^[A-Za-z0-9_.-]+$/.test(name)) await rm(join(old, name), { force: true }).catch(() => undefined)
    }
    for (const [name, bytes] of files) await writeDesignAtomic(root, `${FIDELITY_REL}/${name}`, bytes, 4 * 1024 * 1024)
    await writeDesignAtomic(root, `${FIDELITY_REL}/report.json`, JSON.stringify(report), 4 * 1024 * 1024)
  })
}

export async function readReport(root: string): Promise<FidelityReport | null> {
  try {
    const dir = await canvasDir(root)
    if (!dir) return null
    const j = JSON.parse(await readFile(join(dir, "fidelity", "report.json"), "utf8")) as FidelityReport
    return j && j.v === 1 && Array.isArray(j.frames) ? j : null
  } catch { return null }
}

/** A report picture as a data: URL (null when it is not there). */
export async function readThumb(root: string, name: string): Promise<string | null> {
  const m = /^([A-Za-z0-9_-]{1,80})-(gora|figma|diff)\.png$/.exec(name)
  if (!m || !SAFE.test(m[1]!)) return null
  try {
    const dir = await canvasDir(root)
    if (!dir) return null
    const p = join(dir, "fidelity", name)
    const st = await lstat(p)
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4 * 1024 * 1024) return null
    return `data:image/png;base64,${(await readFile(p)).toString("base64")}`
  } catch { return null }
}
