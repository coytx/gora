/**
 * Pictures on the canvas: an agent writes `fill=img:<path>/cover` with a file of its chat's folders (a generated picture, a photo of the
 * project), and the tool stores it in the canvas (`media/<hash>.webp`) and rewrites the reference. Big files are scaled to MAX_SIDE and packed
 * as WebP, so a page of photos stays light in the editor. `img:gora:grain` is a built-in film grain tile.
 */
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { deflateSync } from "node:zlib"
import { CANVAS_LIMITS } from "../../../shared/design-canvas/format"
import type { Board, CanvasNode, Paint } from "../../../shared/design-canvas/model"
import { execRunner, withMediaSlot, type MediaRunner } from "../media-process/ffmpeg"
import { writeCanvasMedia } from "./canvas-store"

export const MAX_SIDE = 2400
const SOURCE_MAX_BYTES = 60 * 1024 * 1024
/** A file this small that is already packed is stored as it is. */
const KEEP_BYTES = 400 * 1024

export type LocateFile = (path: string) => { ok: true; real: string } | { ok: false; message: string }
export interface ImageImportDeps { locate: LocateFile; run?: MediaRunner }

export const isStoredRef = (ref: string): boolean => ref.startsWith("media/") || ref.startsWith("fig:")

function kindOf(head: Buffer): "png" | "jpg" | "webp" | "gif" | "svg" | null {
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47) return "png"
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpg"
  if (head.length >= 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "webp"
  if (head.toString("latin1", 0, 4) === "GIF8") return "gif"
  if (/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head.toString("utf8"))) return "svg"
  return null
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (b: Buffer): number => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4)
  return out
}
/** Film grain: a grey tile of noise around the middle, the same bytes every time (so it is stored once). */
export function grainPng(size = 192): Buffer {
  let s = 0x2f6e2b1
  const rnd = (): number => { s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x1b873593) >>> 0; return ((s ^ (s >>> 13)) >>> 0) / 4294967296 }
  const raw = Buffer.alloc((size + 1) * size)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) raw[y * (size + 1) + x + 1] = Math.round(128 + (rnd() + rnd() + rnd() - 1.5) * 84)
  const head = Buffer.alloc(13)
  head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
}

/** `ffmpeg` to a WebP of at most `MAX_SIDE` pixels a side; `gora-core` asks for this too (`canvas-native.ts`). */
export async function packWebp(input: string, output: string, run: MediaRunner = execRunner): Promise<void> {
  await withMediaSlot(() => run("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file,pipe", "-i", input, "-vf", `scale='min(${MAX_SIDE},iw)':'min(${MAX_SIDE},ih)':force_original_aspect_ratio=decrease`, "-frames:v", "1", "-c:v", "libwebp", "-quality", "86", output], { timeoutMs: 30_000 }))
}

/** Stores the picture a reference names and returns its `media/...` ref. Throws with words the agent can act on. */
export async function importImage(root: string, ref: string, deps: ImageImportDeps): Promise<string> {
  if (/^gora:grain$/i.test(ref)) return writeCanvasMedia(root, grainPng(), "png")
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref) || ref.startsWith("data:")) throw new Error("a picture is a file, not an address: save it into the project first, then img:<path>")
  let found = deps.locate(ref)
  if (!found.ok && !isAbsolute(ref)) found = deps.locate(join(root, ref))
  if (!found.ok) throw new Error(found.message)
  const size = (await stat(found.real)).size
  if (size > SOURCE_MAX_BYTES) throw new Error(`the picture is ${Math.round(size / 1048576)} MB, at most ${SOURCE_MAX_BYTES / 1048576} MB`)
  const fh = await open(found.real, "r")
  let head: Buffer
  try { const b = Buffer.alloc(4096); const { bytesRead } = await fh.read(b, 0, b.length, 0); head = b.subarray(0, bytesRead) } finally { await fh.close() }
  const kind = kindOf(head)
  if (!kind) throw new Error("not a PNG, JPEG, WebP, GIF or SVG picture")
  const asIs = async (): Promise<string> => writeCanvasMedia(root, await readFile(found.real), kind)
  if (kind === "svg" || kind === "gif" || (kind === "webp" && size <= KEEP_BYTES)) return asIs()
  const dir = await mkdtemp(join(tmpdir(), "canvas-img-"))
  try {
    const out = join(dir, "o.webp")
    await packWebp(found.real, out, deps.run)
    return await writeCanvasMedia(root, await readFile(out), "webp")
  } catch (error) {
    // no ffmpeg on this machine: the file as it is, when it is small enough to carry
    if (size <= CANVAS_LIMITS.mediaBytes) return asIs()
    throw error
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}) }
}

/** The image paints of a node (its own, and the ones an instance overrides) that still name a file. */
function pathRefs(n: CanvasNode): Set<string> {
  const out = new Set<string>()
  const take = (ps: unknown): void => { if (Array.isArray(ps)) for (const p of ps as Paint[]) if (p?.type === "IMAGE" && p.imageRef && !isStoredRef(p.imageRef)) out.add(p.imageRef) }
  take(n.fills); take(n.strokes)
  for (const o of Object.values(n.overrides ?? {})) { take(o.fills); take(o.strokes) }
  return out
}

export interface BoardImport { board: Board; stored: Array<{ from: string; ref: string }>; errors: Array<{ node: string; ref: string; message: string }> }

/** Stores every picture the board names by path and returns the board with the stored references (the same object when there is none). */
export async function importBoardImages(root: string, board: Board, deps: ImageImportDeps, cache: Map<string, string>): Promise<BoardImport> {
  const stored: BoardImport["stored"] = [], errors: BoardImport["errors"] = []
  const nodes: CanvasNode[] = []
  let changed = false
  for (const n of board.nodes) {
    const refs = pathRefs(n)
    if (!refs.size) { nodes.push(n); continue }
    for (const ref of refs) {
      if (cache.has(ref)) continue
      try { const m = await importImage(root, ref, deps); cache.set(ref, m); stored.push({ from: ref, ref: m }) } catch (e) { errors.push({ node: n.id, ref, message: e instanceof Error ? e.message : String(e) }) }
    }
    const swap = <T,>(ps: T): T => (Array.isArray(ps) ? (ps.map((p: Paint) => (p?.type === "IMAGE" && p.imageRef && cache.has(p.imageRef) ? { ...p, imageRef: cache.get(p.imageRef)! } : p)) as T) : ps)
    changed = true
    nodes.push({ ...n, ...(n.fills ? { fills: swap(n.fills) } : {}), ...(n.strokes ? { strokes: swap(n.strokes) } : {}), ...(n.overrides ? { overrides: Object.fromEntries(Object.entries(n.overrides).map(([k, o]) => [k, { ...o, ...(o.fills ? { fills: swap(o.fills) } : {}), ...(o.strokes ? { strokes: swap(o.strokes) } : {}) }])) } : {}) })
  }
  return { board: changed ? { ...board, nodes } : board, stored, errors }
}
