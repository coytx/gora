/**
 * Figma import end to end, on the server: a plugin export from the project's inbox, or a file read from the REST API by link, becomes
 * the project's canvas: boards and variables through the importer, images into `media/`, Google Fonts downloaded, the Gora layer put back
 * by node id (figma-merge.ts), the document written, and the fidelity report made. The file reaches the importer as plain JSON and
 * the importer never sees a token; the network is the injected `FigmaRestClient` / `fetchImpl`.
 */
import { lstat, open, readdir } from "node:fs/promises"
import { join } from "node:path"
import { DESIGN_DIR } from "../../../shared/design"
import { importFigmaFile, rewriteImageRefs, type FigmaFileLike } from "../../../shared/design-canvas/figma-import"
import { outlineOf, type FileOutline } from "../../../shared/design-canvas/figma-outline"
import { LIBRARY_PAGE_ID, parsePluginExport, renderKeyOf, type PluginExport } from "../../../shared/design-canvas/figma-plugin-export"
import type { FigmaVariablesMeta } from "../../../shared/design-canvas/figma-source"
import { CANVAS_LIMITS } from "../../../shared/design-canvas/format"
import { canvasRead, canvasWrite } from "./canvas-core"
import { mediaOfBoards, readCanvas, writeCanvasDocument, writeCanvasMedia } from "./canvas-store"
import { exclusive } from "./canvas-turn"
import { collectFontUsage, downloadGoogleFonts, projectFonts, type FontFetchEnv } from "./figma-fonts"
import { runFidelity, type FidelityReport } from "./figma-fidelity"
import { mergeImport, type MergeStats } from "./figma-merge"
import { importThroughCore, outlineThroughCore } from "./figma-native"
import type { FigmaRestClient } from "./figma-rest"
import { realRootOf, withDesignLock } from "./store"
import type { MeasuredBoard } from "./canvas-png"
import type { Board } from "../../../shared/design-canvas/model"

type FNode = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
export type ImportPhase = "read" | "fetch" | "images" | "fonts" | "write" | "fidelity" | "done"
export interface ImportProgress { phase: ImportPhase; done: number; total: number }
export interface ImportOptions { fonts: boolean; fidelity: boolean }
export interface ImportSummary {
  boards: number
  nodes: number
  images: number
  imagesMissing: number
  fonts: { found: string[]; missing: string[]; skipped: boolean }
  merge: MergeStats
  issues: number
  unsupported: number
  instances: { total: number; resolved: number; external: number }
  warnings: string[]
  score: number | null
  frames: Array<{ id: string; name: string; score: number | null; pixelMatch: number | null }>
}

export const INBOX_REL = `${DESIGN_DIR}/import`
const STAMP_RE = /^\d{8}-\d{6}(?:-\d{1,3})?$/
const INBOX_PATH_RE = /^(?:export\.json|(?:media|renders)\/[A-Za-z0-9_-]{1,64}\.(?:png|jpg|gif|webp|bin))$/
export const EXPORT_MAX_BYTES = 260 * 1024 * 1024

// ---- the inbox ----
async function inboxDir(root: string, stamp: string): Promise<string> {
  if (!STAMP_RE.test(stamp)) throw new Error("Not an inbox folder")
  let dir = await realRootOf(root)
  for (const part of [...INBOX_REL.split("/"), stamp]) {
    dir = join(dir, part)
    const st = await lstat(dir).catch(() => null)
    if (!st || !st.isDirectory() || st.isSymbolicLink()) throw new Error("The inbox folder is not there")
  }
  return dir
}
/** One inbox file's bytes; the name is checked to a fixed shape and no symlink is followed. */
async function readInboxFile(root: string, stamp: string, rel: string, max = EXPORT_MAX_BYTES): Promise<Buffer | null> {
  if (!INBOX_PATH_RE.test(rel)) return null
  try {
    const p = join(await inboxDir(root, stamp), rel)
    const st = await lstat(p)
    if (!st.isFile() || st.isSymbolicLink() || st.size > max) return null
    const h = await open(p, "r")
    try { const buf = Buffer.alloc(st.size); await h.read(buf, 0, st.size, 0); return buf } finally { await h.close() }
  } catch { return null }
}

export interface InboxEntry { stamp: string; name: string; bytes: number; at: string }
/** The exports received so far, newest first. The name comes from the head of the file, which is not parsed. */
export async function listInbox(root: string): Promise<InboxEntry[]> {
  const base = join(await realRootOf(root), ...INBOX_REL.split("/"))
  const out: InboxEntry[] = []
  for (const stamp of (await readdir(base).catch(() => [] as string[])).filter((s) => STAMP_RE.test(s)).sort().reverse().slice(0, 30)) {
    const p = join(base, stamp, "export.json")
    const st = await lstat(p).catch(() => null)
    if (!st || !st.isFile() || st.isSymbolicLink()) continue
    let name = ""
    try {
      const h = await open(p, "r")
      try { const buf = Buffer.alloc(Math.min(st.size, 4096)); await h.read(buf, 0, buf.length, 0); name = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(buf.toString("utf8"))?.[1] ?? "" } finally { await h.close() }
      name = JSON.parse(`"${name}"`)
    } catch { /* an unreadable head is a nameless entry */ }
    const d = stamp.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/)!
    out.push({ stamp, name: name || "Figma", bytes: st.size, at: `${d[1]}-${d[2]}-${d[3]}T${d[4]}:${d[5]}:${d[6]}Z` })
  }
  return out
}

let cachedExport: { key: string; value: PluginExport; at: number } | null = null
const EXPORT_TTL_MS = 120_000
/** Drops the parsed export (it can be hundreds of MB of JSON): called when a job ends. */
export function clearCachedExport(): void { cachedExport = null }
export async function readInboxExport(root: string, stamp: string): Promise<PluginExport> {
  const key = `${root}\0${stamp}`
  if (cachedExport && cachedExport.key === key && Date.now() - cachedExport.at < EXPORT_TTL_MS) return cachedExport.value
  cachedExport = null
  const buf = await readInboxFile(root, stamp, "export.json")
  if (!buf) throw new Error("The export file is not there")
  const value = parsePluginExport(buf.toString("utf8"))
  cachedExport = { key, value, at: Date.now() }
  const timer = setTimeout(() => { if (cachedExport?.value === value) cachedExport = null }, EXPORT_TTL_MS)
  timer.unref?.()
  return value
}

export interface InboxOutline extends FileOutline { stamp: string; images: number; renders: number; variables: number; libraryComponents: number; warnings: string[]; fileKey: string | null }
export async function inboxOutline(root: string, stamp: string): Promise<InboxOutline> {
  return canvasRead("canvas.figmaOutline", () => outlineThroughCore(root, stamp), () => outlineHere(root, stamp))
}
async function outlineHere(root: string, stamp: string): Promise<InboxOutline> {
  const x = await readInboxExport(root, stamp)
  const o = outlineOf(x.file)
  const pages = o.pages.filter((p) => p.id !== LIBRARY_PAGE_ID)
  return { ...o, pages, frames: pages.reduce((a, p) => a + p.frames.length, 0), name: o.name || "Figma", stamp, images: Object.keys(x.images).length, renders: Object.keys(x.renders).length, variables: x.variables ? Object.keys(x.variables.variables).length : 0, libraryComponents: x.usedComponents, warnings: x.warnings, fileKey: x.fileKey }
}

// ---- the pipeline ----
const sniffExt = (b: Uint8Array): string | null => {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png"
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg"
  if (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "gif"
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return "webp"
  return null
}

export interface PipelineInput {
  root: string
  file: FigmaFileLike
  variables: FigmaVariablesMeta | null
  fileKey: string
  only?: string[]
  imageBytes: (ref: string) => Promise<Uint8Array | null>
  reference: (boardId: string) => Promise<Uint8Array | null>
  prepareReferences?: (ids: string[]) => Promise<void>
  options: ImportOptions
  fontEnv?: FontFetchEnv
  progress?: (p: ImportProgress) => void
  source: string
  warnings?: string[]
  measure?: (board: Board) => Promise<MeasuredBoard>
}

function topFrames(file: FigmaFileLike): Map<string, FNode> {
  const out = new Map<string, FNode>()
  const take = (n: FNode): void => { if (!n) return; if (n.type === "SECTION") { for (const c of n.children ?? []) take(c); return } out.set(String(n.id), n) }
  const pages = file.document.type === "CANVAS" ? [file.document] : file.document.children ?? []
  for (const p of pages) for (const n of p.children ?? []) take(n)
  return out
}

export async function runPipeline(input: PipelineInput): Promise<ImportSummary> {
  const progress = input.progress ?? (() => undefined)
  const warnings = [...(input.warnings ?? [])]
  const { doc, report } = importFigmaFile(input.file, { variables: input.variables, fileKey: input.fileKey, importedAt: new Date().toISOString(), ...(input.only?.length ? { only: input.only } : {}) })
  if (doc.boards.length === 0) throw new Error("The file has no frames to import")
  if (report.truncated.length) warnings.push(`the file is larger than the limits (${report.truncated.join(", ")}): the rest was not imported`)

  // images
  const refs = report.imageRefs.slice(0, 400)
  if (report.imageRefs.length > refs.length) warnings.push(`only ${refs.length} of ${report.imageRefs.length} images were taken`)
  const files: Record<string, string> = {}
  let missing = 0
  let imgDone = 0
  progress({ phase: "images", done: 0, total: refs.length })
  const queue = [...refs]
  const worker = async (): Promise<void> => {
    for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
      try {
        const bytes = await input.imageBytes(ref)
        const ext = bytes ? sniffExt(bytes) : null
        if (bytes && ext) files[ref] = await writeCanvasMedia(input.root, bytes, ext)
        else missing++
      } catch { missing++ }
      progress({ phase: "images", done: ++imgDone, total: refs.length })
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()])
  rewriteImageRefs(doc, files)
  if (missing) warnings.push(`${missing} image${missing === 1 ? "" : "s"} could not be read: a quiet placeholder is drawn there`)

  // fonts
  const fresh = doc.boards
  const uses = collectFontUsage(fresh)
  let fonts: ImportSummary["fonts"] = { found: [], missing: [], skipped: !input.options.fonts }
  if (input.options.fonts && uses.length) {
    progress({ phase: "fonts", done: 0, total: uses.length })
    const r = await downloadGoogleFonts(input.root, uses, input.fontEnv, (done, total) => progress({ phase: "fonts", done, total }))
    fonts = { found: r.found, missing: r.missing, skipped: false }
    if (r.missing.length) warnings.push(`fonts not found on Google Fonts, drawn in PT Sans: ${r.missing.join(", ")}`)
  }

  // the document: merged with what is on disk, the Gora layer put back
  progress({ phase: "write", done: 0, total: 1 })
  // read, merge and write in one turn with the agents' writes, so neither writes an older copy over the other
  const { merged, written } = await exclusive(input.root, () => withDesignLock(input.root, async () => {
    const loaded = await readCanvas(input.root)
    const v1 = new Set(loaded.files.filter((f) => f.v1).map((f) => f.id))
    const old = { ...loaded.doc, boards: loaded.doc.boards.filter((b) => !v1.has(b.header.id)), index: { ...loaded.doc.index, pages: loaded.doc.index.pages.filter((p) => p.id !== "v1") } }
    const merged = mergeImport(old.boards.length ? old : null, doc)
    return { merged, written: await writeCanvasDocument(input.root, merged.doc, { replace: false }) }
  }))
  if (merged.stats.lost.length) warnings.push(`${merged.stats.lost.length} Gora note${merged.stats.lost.length === 1 ? "" : "s"} or layer${merged.stats.lost.length === 1 ? "" : "s"} lost their place: the node is gone from Figma`)
  for (const s of written.skipped) warnings.push(`frame "${s.name}" was not saved: ${s.reason}`)
  progress({ phase: "write", done: 1, total: 1 })

  // fidelity
  let fidelity: FidelityReport | null = null
  if (input.options.fidelity) {
    const ids = fresh.map((b) => b.header.id).slice(0, 24)
    progress({ phase: "fidelity", done: 0, total: ids.length })
    try { await input.prepareReferences?.(ids) } catch { warnings.push("Figma's pictures could not be fetched: the report has boxes only") }
    const nodes = topFrames(input.file)
    const pf = await projectFonts(input.root)
    const media = await mediaOfBoards(input.root, fresh)
    fidelity = await runFidelity({
      root: input.root, doc: merged.doc, boards: fresh,
      reference: input.reference, figmaNode: (id) => nodes.get(id),
      media: (src) => media[src], fonts: pf.families, extraFontCss: pf.css, source: input.source,
      fontsMissing: fonts.missing, notes: warnings.slice(0, 20), measure: input.measure,
      progress: (done, total) => progress({ phase: "fidelity", done, total }),
    })
  }
  progress({ phase: "done", done: 1, total: 1 })
  return {
    boards: written.boards, nodes: report.nodes, images: Object.keys(files).length, imagesMissing: missing, fonts, merge: merged.stats,
    issues: report.issues.length, unsupported: report.unsupported.length, instances: report.instances, warnings,
    score: fidelity?.score ?? null, frames: (fidelity?.frames ?? []).map((f) => ({ id: f.id, name: f.name, score: f.score, pixelMatch: f.pixelMatch })),
  }
}

// ---- the two sources ----
interface Extra { progress?: (p: ImportProgress) => void; fontEnv?: FontFetchEnv; measure?: PipelineInput["measure"] }
export async function importFromInbox(root: string, stamp: string, frames: string[] | undefined, options: ImportOptions, extra: Extra = {}): Promise<ImportSummary> {
  const here = () => inboxHere(root, stamp, frames, options, extra)
  // a caller with its own way of measuring keeps the import in this process
  return extra.measure ? here() : canvasWrite("canvas.figmaImport", () => importThroughCore(root, { stamp, frames: frames ?? [] }, options, extra), here)
}

async function inboxHere(root: string, stamp: string, frames: string[] | undefined, options: ImportOptions, extra: Extra): Promise<ImportSummary> {
  extra.progress?.({ phase: "read", done: 0, total: 1 })
  const x = await readInboxExport(root, stamp)
  extra.progress?.({ phase: "read", done: 1, total: 1 })
  const bytesOf = async (meta: { file?: string; base64?: string } | undefined): Promise<Uint8Array | null> => {
    if (!meta) return null
    if (typeof meta.file === "string") return readInboxFile(root, stamp, meta.file, 120 * 1024 * 1024)
    if (typeof meta.base64 === "string" && meta.base64.length) return new Uint8Array(Buffer.from(meta.base64, "base64"))
    return null
  }
  return runPipeline({
    root, file: x.file, variables: x.variables, fileKey: x.fileKey ?? "", ...(frames?.length ? { only: frames } : {}),
    imageBytes: (ref) => bytesOf(x.images[ref]),
    reference: (id) => bytesOf(x.renders[id] ?? x.renders[renderKeyOf(id)]),
    options, fontEnv: extra.fontEnv, progress: extra.progress, source: "plugin", warnings: x.warnings, measure: extra.measure,
  })
}

export async function importFromRest(root: string, client: FigmaRestClient, ref: { fileKey: string; nodeIds: string[] }, options: ImportOptions, extra: Extra = {}): Promise<ImportSummary> {
  const here = () => restHere(root, client, ref, options, extra)
  return extra.measure ? here() : canvasWrite("canvas.figmaImport", () => importThroughCore(root, { client, ...ref }, options, extra), here)
}

async function restHere(root: string, client: FigmaRestClient, ref: { fileKey: string; nodeIds: string[] }, options: ImportOptions, extra: Extra): Promise<ImportSummary> {
  extra.progress?.({ phase: "fetch", done: 0, total: 1 })
  const file = (await client.getFile(ref)) as unknown as FigmaFileLike & { skipped?: string[] }
  const variables = await client.getVariables(ref.fileKey)
  const warnings: string[] = []
  if (file.skipped?.length) warnings.push(`${file.skipped.length} frame${file.skipped.length === 1 ? "" : "s"} could not be read from Figma (too large or missing): ${file.skipped.slice(0, 5).join(", ")}`)
  if (!variables) warnings.push("variables are not available on this Figma plan: colours are kept as values")
  let fills: Record<string, string> = {}
  try { fills = await client.getImageFills(ref.fileKey) } catch { warnings.push("image fills could not be listed") }
  const renders = new Map<string, Uint8Array | null>()
  return runPipeline({
    root, file, variables, fileKey: ref.fileKey, ...(ref.nodeIds.length ? { only: ref.nodeIds } : {}),
    imageBytes: async (r) => { const url = fills[r]; return url ? (await client.download(url))?.bytes ?? null : null },
    prepareReferences: async (ids) => {
      const urls = await client.getRenders(ref.fileKey, ids, 1)
      for (const id of ids) { const u = urls[id]; renders.set(id, u ? (await client.download(u))?.bytes ?? null : null) }
    },
    reference: async (id) => renders.get(id) ?? null,
    options, fontEnv: extra.fontEnv, progress: extra.progress, source: "rest", warnings, measure: extra.measure,
  })
}

export const IMPORT_LIMITS = { boards: CANVAS_LIMITS.boards }
