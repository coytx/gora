/**
 * The canvas document on disk, inside `.gora/design/canvas/`:
 *
 *   index.json  variables.json  components.json  styles.json
 *   pages/<page dir>/<slug>.<id>.jsonl      one file per board (a top-level frame)
 *   media/<hash>.<ext>                      images
 *   <app>/<slug>.<dev>.jsonl                v1 frames (the first format): read only, shown as boards of the page "v1"
 *
 * Everything is written through the design layer's atomic writer (writeDesignAtomic: the lock per working copy, no symlink on the way,
 * temporary file and rename). Reading never throws for a bad file: it is a gap and the rest loads. Pure node (no electron, no database).
 */
import { parsePlan, type DesignPlan } from "../../../shared/design-canvas/plan"
import { createHash, randomBytes } from "node:crypto"
import { lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { DESIGN_DIR, isDotted, isSlug } from "../../../shared/design"
import {
  boardFileName, CANVAS_DIR, headerLine, idToFile, CANVAS_LIMITS, parseBoard, parseIndex, parseRecord, parseVariables, serializeBoard, serializeIndex, serializeRecord, serializeVariables,
  type FrameIssue,
} from "../../../shared/design-canvas/format"
import { parseFrame } from "../../../shared/design-canvas/format-v1"
import { migrateV1Frame } from "../../../shared/design-canvas/migrate-v1"
import { mediaRefsOf } from "../../../shared/design-canvas/media"
import { emptyDocument, type Board, type CanvasDocument, type ComponentMeta, type StyleMeta } from "../../../shared/design-canvas/model"
import { canvasCore, canvasWrite } from "./canvas-core"
import { forgetReadings, remember, sharedReading } from "./read-cache"
import { DesignStoreError, plainEntry, realRootOf, withDesignLock, writeDesignAtomic, type DesignGap } from "./store"

const GAP_CAP = 60
const MEDIA_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml" }
const PAGE_DIR_RE = /^[A-Za-z0-9._-]{1,80}$/
// ids, names and page folders reach us from Figma files, stored boards and agents' calls: none may lead a path elsewhere
const isPageDir = (dir: string): boolean => PAGE_DIR_RE.test(dir) && dir !== "." && dir !== ".."
function assertPlainName(name: string): void {
  if (!name || name === "." || name === ".." || name.includes("\0") || basename(name) !== name) throw new DesignStoreError("UNSAFE", `The path "${name}" leaves the design folder`)
}

export interface BoardFile { id: string; page: string; /** Relative to `.gora/design/`. */ path: string; /** Changes whenever the file does (mtime and size): the editor asks for boards whose key it does not have. */ key: string; errors: FrameIssue[]; warnings: FrameIssue[]; v1: boolean }
export interface LoadedCanvas { doc: CanvasDocument; files: BoardFile[]; gaps: DesignGap[] }

export const boardRel = (pageDir: string, board: Pick<Board["header"], "id" | "name">): string => `${CANVAS_DIR}/pages/${pageDir}/${boardFileName(board)}`

/** The folder `.gora/design/canvas` of a working copy, or null when it is not there; a symlink anywhere is refused. */
export async function canvasDir(root: string): Promise<string | null> {
  const real = await realRootOf(root)
  let dir = real
  for (const part of [...DESIGN_DIR.split("/"), CANVAS_DIR]) {
    dir = join(dir, part)
    const e = await plainEntry(dir)
    if (!e) return null
    if (!e.isDir) throw new DesignStoreError("UNSAFE", "A file is in the way of the canvas folder")
  }
  return dir
}

const keyOf = (st: { mtimeMs: number; size: number }): string => `${Math.round(st.mtimeMs)}-${st.size}`

/** The plan of the product beside the boards (`shared/design-canvas/plan.ts`); null when there is none. */
export async function readPlan(root: string): Promise<DesignPlan | null> {
  const dir = await canvasDir(root)
  return dir ? parsePlan(await readSmall(dir, "plan.json")) : null
}

/** Only the variables of the canvas (the brand sync needs nothing else: it used to read and parse every board for them). */
export async function readCanvasVariables(root: string): Promise<CanvasDocument["variables"] | null> {
  const dir = await canvasDir(root)
  return dir ? parseVariables(await readSmall(dir, "variables.json")) : null
}

async function readSmall(dir: string, name: string): Promise<string | null> {
  try {
    const f = join(dir, name)
    const st = await lstat(f)
    if (!st.isFile() || st.size > CANVAS_LIMITS.metaBytes) return null
    return await readFile(f, "utf8")
  } catch { return null }
}

/**
 * Parsed board files, by path. Parsing is the expensive part of reading a canvas (a schema check of every node), and every canvas
 * tool call, every sync of the screens and every poll after a change read the whole canvas again: with some fifty boards that kept
 * the server's only thread busy most of the time, and everything else waited behind it. A file is parsed again only when it changed
 * (inode, times, size: a write is a new file renamed in place).
 */
interface ParsedFile { stamp: string; bytes: number; board: Board; errors: FrameIssue[]; warnings: FrameIssue[] }
const parsedFiles = new Map<string, ParsedFile>()
let parsedBytes = 0
const PARSED_MAX_FILES = 1500
const PARSED_MAX_BYTES = 128 * 1024 * 1024

const stampOf = (st: { ino: number; mtimeMs: number; ctimeMs: number; size: number }): string => `${st.ino}-${st.mtimeMs}-${st.ctimeMs}-${st.size}`

function keepParsed(abs: string, entry: ParsedFile): void {
  const old = parsedFiles.get(abs)
  if (old) { parsedBytes -= old.bytes; parsedFiles.delete(abs) }
  parsedFiles.set(abs, entry)
  parsedBytes += entry.bytes
  while (parsedFiles.size > PARSED_MAX_FILES || (parsedBytes > PARSED_MAX_BYTES && parsedFiles.size > 1)) {
    const first = parsedFiles.keys().next().value as string
    parsedBytes -= parsedFiles.get(first)!.bytes
    parsedFiles.delete(first)
  }
}

/** A copy of parsed JSON (plain objects, arrays, scalars): several times cheaper than `structuredClone`, which serializes. */
export function copyPlain<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value
  if (Array.isArray(value)) return value.map(copyPlain) as T
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) out[key] = copyPlain((value as Record<string, unknown>)[key])
  return out as T
}

/** The whole canvas, the caller's own copy: it may be changed (the tools edit it and write it back). */
export const readCanvas = (root: string): Promise<LoadedCanvas> => loadCanvas(root, true)

async function loadCanvas(root: string, own: boolean): Promise<LoadedCanvas> {
  const out: LoadedCanvas = { doc: emptyDocument(), files: [], gaps: [] }
  const gap = (path: string, message: string) => { if (out.gaps.length < GAP_CAP) out.gaps.push({ path, message }) }
  const dir = await canvasDir(root)
  if (!dir) return out
  const list = (rel: string) => readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])
  const doc = out.doc
  doc.index = parseIndex(await readSmall(dir, "index.json"))
  doc.variables = parseVariables(await readSmall(dir, "variables.json"))
  doc.components = parseRecord<ComponentMeta>(await readSmall(dir, "components.json"))
  doc.styles = parseRecord<StyleMeta>(await readSmall(dir, "styles.json"))
  let boards = 0
  const readBoardFile = async (rel: string, abs: string, fallbackPage: string, v1: boolean): Promise<void> => {
    if (boards >= CANVAS_LIMITS.boards) { gap(rel, `more than ${CANVAS_LIMITS.boards} boards; the rest is not read`); return }
    try {
      const st = await lstat(abs)
      if (st.size > CANVAS_LIMITS.fileBytes) { gap(rel, `file is larger than ${CANVAS_LIMITS.fileBytes} bytes; not read`); return }
      const stamp = stampOf(st)
      let hit = parsedFiles.get(abs)
      if (hit?.stamp === stamp) keepParsed(abs, hit)
      else {
        const text = await readFile(abs, "utf8")
        if (v1) {
          const parsed = parseFrame(text)
          if (!parsed.frame) { gap(rel, `v1 frame: ${parsed.errors[0]?.message ?? "unreadable"}`); return }
          hit = { stamp, bytes: text.length, board: migrateV1Frame(parsed.frame), errors: parsed.errors, warnings: parsed.warnings }
        } else {
          const parsed = parseBoard(text)
          if (!parsed.board) { gap(rel, `line ${parsed.errors[0]?.line ?? 1}: ${parsed.errors[0]?.message ?? "unreadable"}`); return }
          hit = { stamp, bytes: text.length, board: parsed.board, errors: parsed.errors, warnings: parsed.warnings }
        }
        keepParsed(abs, hit)
      }
      // the kept board is never handed out to be changed
      const board = own ? copyPlain(hit.board) : hit.board
      const errors = own ? copyPlain(hit.errors) : hit.errors
      const warnings = own ? copyPlain(hit.warnings) : hit.warnings
      doc.boards.push(board)
      boards++
      out.files.push({ id: board.header.id, page: v1 ? "v1" : board.header.page || fallbackPage, path: rel, key: keyOf(st), errors, warnings, v1 })
      if (!v1) for (const e of errors.slice(0, 3)) gap(rel, `line ${e.line}: ${e.message}`)
    } catch { gap(rel, "the file cannot be read") }
  }
  // v2 boards, page by page
  const pageDirs = new Set(doc.index.pages.map((p) => p.dir))
  for (const pageDir of [...pageDirs].sort()) {
    if (!PAGE_DIR_RE.test(pageDir)) continue
    const rels = (await list(`pages/${pageDir}`)).filter((f) => f.name.endsWith(".jsonl")).sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const f of rels) {
      const rel = `${CANVAS_DIR}/pages/${pageDir}/${f.name}`
      if (f.isSymbolicLink() || !f.isFile()) { gap(rel, "a symbolic link or a folder is not read"); continue }
      await readBoardFile(rel, join(dir, "pages", pageDir, f.name), pageDir, false)
    }
  }
  // v1 frames: <app>/<slug>.<dev>.jsonl
  for (const app of await list("")) {
    if (["pages", "media"].includes(app.name) || app.name.startsWith(".") || app.isFile()) continue
    if (!app.isDirectory() || !isSlug(app.name)) { gap(`${CANVAS_DIR}/${app.name}`, "not an app folder of the canvas"); continue }
    for (const f of await list(app.name)) {
      const m = /^(.+)\.([a-z][a-z0-9]{0,15})\.jsonl$/.exec(f.name)
      if (!f.isFile() || !m || !isDotted(m[1]!)) continue
      await readBoardFile(`${CANVAS_DIR}/${app.name}/${f.name}`, join(dir, app.name, f.name), "v1", true)
    }
  }
  if (doc.boards.some((b) => b.header.page === "v1") && !doc.index.pages.some((p) => p.id === "v1")) doc.index.pages.push({ id: "v1", name: "v1", dir: "v1" })
  return out
}

export interface WrittenBoard { path: string; text: string; board: Board; warnings: FrameIssue[] }

/**
 * Validate board text and write it in canonical form under its page folder. Refuses text with any error (the message lists them
 * all, a line each); warnings are fixed by the canonical form. An older file of the same board (another name) is removed.
 */
export async function writeCanvasBoard(root: string, pageDir: string, text: string, expectId?: string): Promise<WrittenBoard> {
  if (!isPageDir(pageDir)) throw new DesignStoreError("UNSAFE", "Not a page folder")
  const parsed = parseBoard(text)
  if (!parsed.ok || !parsed.board) throw new DesignStoreError("INVALID", parsed.errors.slice(0, 40).map((e) => `line ${e.line}${e.field ? ` ${e.field}` : ""}: ${e.message}`).join("\n") || "the board is empty")
  if (expectId !== undefined && parsed.board.header.id !== expectId) throw new DesignStoreError("INVALID", "the header does not name the board that is being saved")
  // a board lives on a page of the index, in that page's folder: anything else would be written where nothing reads it
  const dir = await canvasDir(root)
  const index = parseIndex(dir ? await readSmall(dir, "index.json") : null)
  const page = index.pages.find((p) => p.dir === pageDir)
  if (!page) throw new DesignStoreError("INVALID", `no page of the canvas has the folder "${pageDir}"`)
  if (parsed.board.header.page !== page.id) throw new DesignStoreError("INVALID", `the header names the page "${parsed.board.header.page}", the folder "${pageDir}" is the page "${page.id}"`)
  return writeParsedBoard(root, pageDir, parsed.board, parsed.warnings)
}

export async function writeParsedBoard(root: string, pageDir: string, board: Board, warnings: FrameIssue[] = []): Promise<WrittenBoard> {
  if (!isPageDir(pageDir)) throw new DesignStoreError("UNSAFE", "Not a page folder")
  const canonical = serializeBoard(board)
  assertPlainName(boardFileName(board.header))
  const path = boardRel(pageDir, board.header)
  // too large: the atomic writer refuses it in its own words, before anything is written
  if (Buffer.byteLength(canonical) > CANVAS_LIMITS.fileBytes) return writeHere(root, pageDir, board, warnings, canonical, path)
  // the sidecar checks the text again: the page must be in the index, as every caller here has made sure
  return canvasWrite("canvas.writeBoard", async () => {
    await canvasCore("canvas.writeBoard", { root, page: pageDir }, { body: Buffer.from(canonical) })
    forgetReadings(root)
    return { path, text: canonical, board, warnings }
  }, () => writeHere(root, pageDir, board, warnings, canonical, path))
}

async function writeHere(root: string, pageDir: string, board: Board, warnings: FrameIssue[], canonical: string, path: string): Promise<WrittenBoard> {
  await withDesignLock(root, async () => {
    const dir = await canvasDir(root)
    const folder = dir ? join(dir, "pages", pageDir) : null
    const stale: string[] = []
    if (folder && (await plainEntry(folder))) {
      for (const f of await readdir(folder)) if (f.endsWith(`.${idToFile(board.header.id)}.jsonl`) && f !== boardFileName(board.header)) stale.push(f)
    }
    await writeDesignAtomic(root, path, canonical, CANVAS_LIMITS.fileBytes)
    for (const f of stale) await rm(join(folder!, f)).catch(() => undefined)
  })
  forgetReadings(root)
  return { path, text: canonical, board, warnings }
}

export interface WrittenDocument { boards: number; /** Boards that were not written (a file over the size limit, a page missing from the index), with the reason. */ skipped: Array<{ id: string; name: string; reason: string }>; removed: number }

/**
 * The whole document: metadata and every board, all or nothing. Everything is first written into a staging folder inside the canvas
 * (`.stage-<random>`, skipped by every reader), then swapped in by renames: the `pages` folder and the four metadata files. A board that
 * is over the size limit or on a page that is not in the index is skipped and reported, the rest is written. With `replace` the boards of
 * the old canvas that the new file does not have are gone (the whole old `pages` folder is replaced); without it the old boards stay.
 * Images (`media`) and v1 frames are never touched.
 */
export async function writeCanvasDocument(root: string, doc: CanvasDocument, options: { replace?: boolean } = {}): Promise<WrittenDocument> {
  const dirOf = new Map(doc.index.pages.map((p) => [p.id, p.dir] as const))
  const skipped: WrittenDocument["skipped"] = []
  const files: Array<{ pageDir: string; name: string; text: string }> = []
  for (const b of doc.boards) {
    const dir = dirOf.get(b.header.page)
    if (!dir || !isPageDir(dir)) { skipped.push({ id: b.header.id, name: b.header.name, reason: "its page is not in the index" }); continue }
    const text = serializeBoard(b)
    if (new TextEncoder().encode(text).length > CANVAS_LIMITS.fileBytes) { skipped.push({ id: b.header.id, name: b.header.name, reason: `larger than ${CANVAS_LIMITS.fileBytes} bytes` }); continue }
    const name = boardFileName(b.header)
    assertPlainName(name)
    files.push({ pageDir: dir, name, text })
  }
  let removed = 0
  await withDesignLock(root, async () => {
    const stage = `${CANVAS_DIR}/.stage-${randomBytes(6).toString("hex")}`
    const meta: Array<[string, string]> = [["index.json", serializeIndex(doc.index)], ["variables.json", serializeVariables(doc.variables)], ["components.json", serializeRecord(doc.components)], ["styles.json", serializeRecord(doc.styles)]]
    let stageDir: string | null = null
    try {
      for (const [name, text] of meta) await writeDesignAtomic(root, `${stage}/${name}`, text, CANVAS_LIMITS.metaBytes)
      for (const f of files) await writeDesignAtomic(root, `${stage}/pages/${f.pageDir}/${f.name}`, f.text, CANVAS_LIMITS.fileBytes)
      const dir = await canvasDir(root)
      if (!dir) throw new DesignStoreError("UNSAFE", "the canvas folder is not there")
      stageDir = join(dir, stage.slice(CANVAS_DIR.length + 1))
      const pagesNow = join(dir, "pages")
      const pagesNew = join(stageDir, "pages")
      const newPages = await plainEntry(pagesNew)
      const old = await plainEntry(pagesNow)
      if (old && !old.isDir) throw new DesignStoreError("UNSAFE", "A file is in the way of the pages folder")
      if (options.replace) {
        const had = old ? (await readdir(pagesNow, { recursive: true }).catch(() => [] as string[])).filter((f) => f.endsWith(".jsonl")) : []
        const kept = new Set(files.map((f) => `${f.pageDir}/${f.name}`))
        const parked = join(stageDir, "old-pages")
        if (old) await rename(pagesNow, parked)
        try { await rename(newPages ? pagesNew : await mkdirEmpty(pagesNew), pagesNow) } catch (e) { if (old) await rename(parked, pagesNow).catch(() => undefined); throw e }
        removed = had.filter((f) => !kept.has(f.replace(/\\/g, "/"))).length
      } else {
        // merge: new files over old ones, old boards that the file does not have stay
        for (const f of files) {
          const target = join(pagesNow, f.pageDir)
          const there = await plainEntry(target)
          if (there && !there.isDir) throw new DesignStoreError("UNSAFE", "A file is in the way of the pages folder")
          await ensureFolder(target)
          for (const stale of await readdir(target).catch(() => [] as string[])) if (stale.endsWith(`.${idOfFile(f.name)}.jsonl`) && stale !== f.name) await rm(join(target, stale)).catch(() => undefined)
          await rename(join(pagesNew, f.pageDir, f.name), join(target, f.name))
        }
      }
      for (const [name] of meta) await rename(join(stageDir, name), join(dir, name))
    } finally {
      const dir = await canvasDir(root).catch(() => null)
      const left = stageDir ?? (dir ? join(dir, stage.slice(CANVAS_DIR.length + 1)) : null)
      if (left) await rm(left, { recursive: true, force: true }).catch(() => undefined)
    }
  })
  forgetReadings(root)
  return { boards: files.length, skipped, removed }
}

const idOfFile = (name: string): string => name.replace(/^.*\.([^.]+)\.jsonl$/, "$1")
async function ensureFolder(path: string): Promise<void> { await mkdir(path, { recursive: true }) }
async function mkdirEmpty(path: string): Promise<string> { await mkdir(path, { recursive: true }); return path }

/**
 * A cheap fingerprint of the canvas on disk: the stat of the four metadata files and of every board file, no content read. The editor
 * polls this and asks for the document only when it changes, then only for the boards whose key changed (`canvasDoc` with `known`).
 */
export const canvasRevision = sharedReading(async (root: string): Promise<{ rev: string; files: Record<string, string> }> => {
  const dir = await canvasDir(root)
  const files: Record<string, string> = {}
  if (!dir) return { rev: "empty", files }
  const found: Array<[string, string]> = ["index.json", "variables.json", "components.json", "styles.json"].map((name) => [name, join(dir, name)])
  const list = (rel: string) => readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])
  for (const pageDir of await list("pages")) {
    if (!pageDir.isDirectory() || !PAGE_DIR_RE.test(pageDir.name)) continue
    for (const f of await list(`pages/${pageDir.name}`)) {
      if (f.isFile() && f.name.endsWith(".jsonl")) found.push([`${CANVAS_DIR}/pages/${pageDir.name}/${f.name}`, join(dir, "pages", pageDir.name, f.name)])
    }
  }
  for (const app of await list("")) {
    if (["pages", "media"].includes(app.name) || app.name.startsWith(".") || !app.isDirectory() || !isSlug(app.name)) continue
    for (const f of await list(app.name)) {
      if (f.isFile() && f.name.endsWith(".jsonl")) found.push([`${CANVAS_DIR}/${app.name}/${f.name}`, join(dir, app.name, f.name)])
    }
  }
  for (let i = 0; i < found.length; i += 16) {
    await Promise.all(found.slice(i, i + 16).map(async ([key, path]) => {
      const st = await lstat(path).catch(() => null)
      if (st?.isFile()) files[key] = keyOf(st)
    }))
  }
  const rev = createHash("sha1").update(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n")).digest("hex").slice(0, 16)
  return { rev, files }
})

const canvases = new Map<string, { rev: string; loaded: LoadedCanvas }>()

/** `readCanvas` for the polled reads: boards are parsed again only when the revision changed. The document is shared, do not modify it. */
export const readCanvasShared = sharedReading(async (root: string): Promise<{ rev: string; loaded: LoadedCanvas }> => {
  // the revision is taken first: a change made during the reading shows as a new one next time
  const { rev } = await canvasRevision(root)
  const hit = canvases.get(root)
  if (hit?.rev === rev) return remember(canvases, root, hit, 4)
  return remember(canvases, root, { rev, loaded: await loadCanvas(root, false) }, 4)
})

export interface BoardMove { id: string; x: number; y: number; section?: string | null }
/**
 * Boards get another place (and section): only the header line of each file is written anew, the drawing below it is not touched. Answers with
 * the new keys of those files, so whoever moved them needs not fetch them again. A board that is gone or of the first format is skipped.
 */
export async function placeCanvasBoards(root: string, moves: readonly BoardMove[]): Promise<Placed> {
  return canvasWrite("canvas.place", async () => {
    const { body } = await canvasCore("canvas.place", { root, moves })
    forgetReadings(root)
    return JSON.parse(body.toString("utf8")) as Placed
  }, () => withDesignLock(root, () => placeHere(root, moves)))
}
type Placed = { rev: string; keys: Record<string, string>; moved: number }

async function placeHere(root: string, moves: readonly BoardMove[]): Promise<Placed> {
  const dir = await canvasDir(root)
  const loaded = await loadCanvas(root, false)
  const files = new Map(loaded.files.filter((f) => !f.v1).map((f) => [f.id, f] as const))
  const boards = new Map(loaded.doc.boards.map((b) => [b.header.id, b] as const))
  const written: string[] = []
  for (const m of moves) {
    const file = files.get(m.id), board = boards.get(m.id)
    if (!dir || !file || !board) continue
    const header = { ...board.header, x: m.x, y: m.y }
    if (m.section === null) delete header.section
    else if (m.section !== undefined) header.section = m.section
    if (headerLine(header) === headerLine(board.header)) continue
    const abs = join(dir, file.path.slice(CANVAS_DIR.length + 1))
    const text = await readFile(abs, "utf8")
    const end = text.indexOf("\n")
    if (end < 0) continue
    await withDesignLock(root, () => writeDesignAtomic(root, file.path, headerLine(header) + text.slice(end), CANVAS_LIMITS.fileBytes))
    const st = await lstat(abs)
    keepParsed(abs, { stamp: stampOf(st), bytes: text.length, board: { header, nodes: board.nodes }, errors: file.errors, warnings: file.warnings })
    written.push(file.path)
  }
  if (written.length) forgetReadings(root)
  const now = await canvasRevision(root)
  return { rev: now.rev, keys: Object.fromEntries(written.flatMap((p) => (now.files[p] ? [[p, now.files[p]!]] : []))), moved: written.length }
}

export async function deleteCanvasBoard(root: string, pageDir: string, board: Pick<Board["header"], "id" | "name">): Promise<boolean> {
  return canvasWrite("canvas.deleteBoard", async () => {
    const { value } = await canvasCore<{ deleted: boolean }>("canvas.deleteBoard", { root, page: pageDir, id: board.id, name: board.name })
    if (value.deleted) forgetReadings(root)
    return value.deleted
  }, () => deleteHere(root, pageDir, board))
}

async function deleteHere(root: string, pageDir: string, board: Pick<Board["header"], "id" | "name">): Promise<boolean> {
  if (!isPageDir(pageDir)) throw new DesignStoreError("UNSAFE", "Not a page folder")
  const name = boardFileName(board)
  assertPlainName(name)
  return withDesignLock(root, async () => {
    let folder = await canvasDir(root)
    if (!folder) return false
    // one folder at a time: a linked folder on the way is refused, not followed
    for (const part of ["pages", pageDir]) {
      folder = join(folder, part)
      if (!(await plainEntry(folder))?.isDir) return false
    }
    const target = join(folder, name)
    const e = await plainEntry(target)
    if (!e) return false
    if (!e.isFile) throw new DesignStoreError("UNSAFE", "A folder is in the way of the file")
    await rm(target)
    forgetReadings(root)
    return true
  })
}

// ---- media ----
/** Store an image under `canvas/media/<hash>.<ext>` (never in the JSON) and return the ref that names it. */
export async function writeCanvasMedia(root: string, bytes: Uint8Array, ext: string): Promise<string> {
  return canvasWrite("canvas.writeMedia", async () => {
    const { value } = await canvasCore<{ ref: string }>("canvas.writeMedia", { root, ext }, { body: bytes })
    return value.ref
  }, () => writeMediaHere(root, bytes, ext))
}

async function writeMediaHere(root: string, bytes: Uint8Array, ext: string): Promise<string> {
  const e = ext.toLowerCase().replace(/^\./, "")
  if (!MEDIA_TYPES[e]) throw new DesignStoreError("INVALID", "Images may be png, jpg, webp, gif or svg")
  if (bytes.length > CANVAS_LIMITS.mediaBytes) throw new DesignStoreError("LIMIT", `An image may be at most ${CANVAS_LIMITS.mediaBytes} bytes`)
  const name = `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.${e}`
  await withDesignLock(root, () => writeDesignAtomic(root, `${CANVAS_DIR}/media/${name}`, bytes, CANVAS_LIMITS.mediaBytes))
  return `media/${name}`
}

/** A `media/...` ref as a data: URL (null when it is not there, not a plain file, too big or not a media ref). */
export async function readCanvasMedia(root: string, src: string): Promise<string | null> {
  const m = /^media\/([A-Za-z0-9][A-Za-z0-9._-]{0,80})\.(png|jpe?g|webp|gif|svg)$/.exec(src)
  if (!m) return null
  const dir = await canvasDir(root)
  if (!dir) return null
  try {
    const file = join(dir, "media", `${m[1]}.${m[2]}`)
    const st = await lstat(file)
    if (!st.isFile() || st.isSymbolicLink() || st.size > CANVAS_LIMITS.mediaBytes) return null
    return `data:${MEDIA_TYPES[m[2]!]};base64,${(await readFile(file)).toString("base64")}`
  } catch { return null }
}

/** The data: URLs of the given media refs (what the editor and the PNG render need to draw images); a ref that cannot be read is left out. */
export async function mediaOfRefs(root: string, refs: readonly string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const ref of refs) {
    if (ref in out) continue
    const url = await readCanvasMedia(root, ref)
    if (url) out[ref] = url
  }
  return out
}

/** The data: URLs of every media ref the boards use. */
export const mediaOfBoards = (root: string, boards: Board[]): Promise<Record<string, string>> => mediaOfRefs(root, mediaRefsOf(boards))
