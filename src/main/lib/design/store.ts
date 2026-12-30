/**
 * The design layer's file storage: `.gora/design/` inside a working copy (docs/design-contract.md, section 1).
 *
 * Reading never throws for a bad file: an invalid, oversized, unexpected or symlinked file is collected as a gap (with the line
 * where it can be found) and the rest of the model still loads. Writing goes only through `serializeDesignFile` (the canonical
 * form) to a path the layout names, with no symlink on the way and an atomic rename. Pure node (no electron, no database).
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { randomBytes } from "node:crypto"
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  DESIGN_DIR, DESIGN_LIMITS, designFileOfPath, parseDesignFile,
  type DesignBrand, type DesignBrandOption, type DesignComponent, type DesignFileKind, type DesignIssue, type DesignJourney, type DesignManifest, type DesignScreen,
} from "../../../shared/design"
import { forgetReadings, remember, sharedReading } from "./read-cache"
import { folderGate } from "./canvas-turn"

export interface DesignGap { path: string; message: string; line?: number }
export interface DesignFileText { path: string; content: string }

export interface LoadedDesign {
  /** `.gora/design/` exists in the working copy. */
  exists: boolean
  manifest: DesignManifest | null
  brand: DesignBrand | null
  /** The brand history: replaced brands kept in `brand.options/` (at most `DESIGN_LIMITS.brandHistory`), plus files of the earlier format. */
  brandOptions: DesignBrandOption[]
  components: DesignComponent[]
  screens: DesignScreen[]
  journeys: DesignJourney[]
  /** Every layout file that was read, valid or not, as it lies on disk (the input of the approval hash). Paths are relative to `.gora/design/`. */
  files: DesignFileText[]
  /** Files that could not be used: invalid, too big, over the limit, outside the layout, symlinks. They never break the model. */
  gaps: DesignGap[]
}

export class DesignStoreError extends Error {
  constructor(readonly code: "ROOT" | "UNSAFE" | "LIMIT" | "INVALID", message: string) {
    super(message)
  }
}

/** Collection limits by file kind (a layout file beyond them is a gap, not read). */
const KIND_LIMITS: Partial<Record<DesignFileKind, number>> = {
  screen: DESIGN_LIMITS.screens, component: DESIGN_LIMITS.components, journey: DESIGN_LIMITS.journeys, brandOption: DESIGN_LIMITS.brandHistory,
}
/** Never list more entries than this in one scan, whatever the layout says. */
const SCAN_CAP = 2000
const GAP_CAP = 60
const ISSUES_PER_FILE = 5
/** What a file too large to read stands for in the approval hash: its change in size still changes the hash. */
const unreadMarker = (size: number) => `\u0000unread:${size}`

const emptyLoaded = (): LoadedDesign => ({ exists: false, manifest: null, brand: null, brandOptions: [], components: [], screens: [], journeys: [], files: [], gaps: [] })

// ---- locking: one writer per working copy at a time ----
const locks = new Map<string, Promise<unknown>>()
/** What the running call holds. A step of a call that takes the lock again (the brand written into the canvas, a font) goes on inside it: waiting for itself, it would never end. */
const holding = new AsyncLocalStorage<{ root: string; open: boolean; outer: unknown }>()
type Hold = { root: string; open: boolean; outer: unknown }
function held(root: string): boolean {
  for (let h = holding.getStore() as Hold | undefined; h; h = h.outer as Hold | undefined) if (h.open && h.root === root) return true
  return false
}
/** A read-change-write step at `.gora/design`: one at a time here, and in turn with `gora-core` when it writes too. */
export function withDesignLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  return withNodeLock(root, () => folderGate.step(root, fn))
}
/** The line of this process alone, for a step whose write `gora-core` does itself. */
export function withNodeLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  if (held(root)) return fn()
  const hold: Hold = { root, open: true, outer: holding.getStore() }
  const turn = (): Promise<T> => holding.run(hold, async () => { try { return await fn() } finally { hold.open = false } })
  const prev = locks.get(root) ?? Promise.resolve()
  const next = prev.then(turn, turn)
  const tail = next.catch(() => undefined)
  locks.set(root, tail)
  void tail.then(() => { if (locks.get(root) === tail) locks.delete(root) })
  return next
}

// ---- safe paths ----
export async function realRootOf(root: string): Promise<string> {
  let real: string
  try {
    real = await realpath(root)
    if (!(await lstat(real)).isDirectory()) throw new Error("not a directory")
  } catch {
    throw new DesignStoreError("ROOT", "The working copy folder is missing or not a folder")
  }
  return real
}

/** lstat that tells "not there" (null) from "there"; a symlink anywhere on the design path is refused. */
export async function plainEntry(path: string): Promise<{ isDir: boolean; isFile: boolean } | null> {
  let st
  try {
    st = await lstat(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return null
    throw e
  }
  if (st.isSymbolicLink()) throw new DesignStoreError("UNSAFE", "A symbolic link on the design path is refused")
  return { isDir: st.isDirectory(), isFile: st.isFile() }
}

/** The path relative to `.gora/design/` a layout file may have; anything else (traversal, absolute, off-layout) is refused. */
export function assertLayoutPath(rel: string): { path: string; kind: DesignFileKind; key: string | null } {
  const norm = rel.replace(/\\/g, "/")
  if (norm.startsWith("/") || /^[a-zA-Z]:/.test(norm) || norm.split("/").some((s) => s === ".." || s === "." || s === "")) {
    throw new DesignStoreError("UNSAFE", `The path "${rel}" leaves the design folder`)
  }
  const f = designFileOfPath(norm)
  if (!f) throw new DesignStoreError("UNSAFE", `The path "${rel}" is not part of the design layout`)
  return { path: norm, ...f }
}

/** Create `.gora/design` and the file's folder, one level at a time, refusing a symlink or a file in the way. */
export async function ensureDirs(realRoot: string, rel: string): Promise<string> {
  const parts = [...DESIGN_DIR.split("/"), ...rel.split("/").slice(0, -1)]
  let cur = realRoot
  for (const part of parts) {
    cur = join(cur, part)
    const e = await plainEntry(cur)
    if (!e) await mkdir(cur)
    else if (!e.isDir) throw new DesignStoreError("UNSAFE", "A file is in the way of the design folder")
  }
  return cur
}

// ---- read ----
interface Candidate { rel: string; kind: DesignFileKind }

/** Walk the layout and list its files; whatever does not belong becomes a gap. */
async function scanLayout(dir: string, gaps: DesignGap[]): Promise<Candidate[]> {
  const out: Candidate[] = []
  let scanned = 0
  const gap = (path: string, message: string) => { if (gaps.length < GAP_CAP) gaps.push({ path, message }) }
  const list = async (rel: string) => {
    try {
      return await readdir(join(dir, rel), { withFileTypes: true })
    } catch {
      return []
    }
  }
  const consider = (rel: string, kind: DesignFileKind, e: { isFile(): boolean; isSymbolicLink(): boolean; isDirectory(): boolean }) => {
    if (++scanned > SCAN_CAP) return
    if (e.isSymbolicLink()) return gap(rel, "a symbolic link is not read")
    if (!e.isFile()) return gap(rel, "not a file")
    if (!rel.endsWith(".json")) return gap(rel, "not a .json file, not part of the design layout")
    if (!designFileOfPath(rel)) return gap(rel, "the file name does not fit the layout (lowercase letters, digits, hyphens; screens may use dots)")
    out.push({ rel, kind })
  }
  for (const e of await list("")) {
    if (e.name === "design.json") consider("design.json", "manifest", e)
    else if (e.name === "brand.json") consider("brand.json", "brand", e)
    else if (["brand.options", "components", "journeys", "screens"].includes(e.name)) {
      if (!e.isDirectory()) { gap(e.name, "expected a folder"); continue }
      if (e.name === "screens") {
        for (const app of await list("screens")) {
          if (!app.isDirectory()) { gap(`screens/${app.name}`, "expected an app folder"); continue }
          for (const f of await list(`screens/${app.name}`)) consider(`screens/${app.name}/${f.name}`, "screen", f)
        }
      } else {
        const kind: DesignFileKind = e.name === "components" ? "component" : e.name === "journeys" ? "journey" : "brandOption"
        for (const f of await list(e.name)) consider(`${e.name}/${f.name}`, kind, f)
      }
    } else if (e.name === "canvas" || e.name === "refs" || e.name === "provider.json") continue // the frames of the screen canvas (canvas-store.ts) and the design plugin's generations and attachment (design/provider): outside this model
    else gap(e.name, "not part of the design layout")
  }
  if (scanned > SCAN_CAP) gap("", `more than ${SCAN_CAP} entries in the design folder; the rest is not read`)
  return out
}

const issueGaps = (rel: string, issues: DesignIssue[]): DesignGap[] =>
  issues.slice(0, ISSUES_PER_FILE).map((i) => ({ path: rel, message: i.path ? `${i.path}: ${i.message}` : i.message, ...(i.line ? { line: i.line } : {}) }))

/**
 * Read the whole model of a working copy. Throws only when the folder itself is missing or `.gora/design` is a symlink;
 * a bad file is a gap.
 */
export async function readDesignModel(root: string): Promise<LoadedDesign> {
  const realRoot = await realRootOf(root)
  let dir = realRoot
  for (const part of DESIGN_DIR.split("/")) {
    dir = join(dir, part)
    const e = await plainEntry(dir)
    if (!e) return emptyLoaded()
    if (!e.isDir) throw new DesignStoreError("UNSAFE", "A file is in the way of the design folder")
  }
  const loaded: LoadedDesign = { ...emptyLoaded(), exists: true }
  const candidates = await scanLayout(dir, loaded.gaps)
  const perKind = new Map<DesignFileKind, number>()
  const overLimit = new Map<DesignFileKind, number>()
  const toRead: Candidate[] = []
  candidates.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  for (const c of candidates) {
    const n = (perKind.get(c.kind) ?? 0) + 1
    perKind.set(c.kind, n)
    if (n > (KIND_LIMITS[c.kind] ?? Infinity)) {
      overLimit.set(c.kind, (overLimit.get(c.kind) ?? 0) + 1)
      if (loaded.gaps.length < GAP_CAP) loaded.gaps.push({ path: c.rel, message: `over the limit of ${KIND_LIMITS[c.kind]} files of this kind; not read` })
      continue
    }
    toRead.push(c)
  }
  const results: { c: Candidate; content?: string; size?: number }[] = []
  for (let i = 0; i < toRead.length; i += 16) {
    results.push(...(await Promise.all(toRead.slice(i, i + 16).map(async (c) => {
      const abs = join(dir, c.rel)
      try {
        const st = await lstat(abs)
        if (st.isSymbolicLink() || !st.isFile()) return { c }
        if (st.size > DESIGN_LIMITS.fileBytes) return { c, size: st.size }
        return { c, content: await readFile(abs, "utf8") }
      } catch {
        return { c }
      }
    }))))
  }
  for (const r of results) {
    if (r.content === undefined) {
      if (r.size !== undefined) {
        loaded.files.push({ path: r.c.rel, content: unreadMarker(r.size) })
        if (loaded.gaps.length < GAP_CAP) loaded.gaps.push({ path: r.c.rel, message: `file is larger than ${DESIGN_LIMITS.fileBytes} bytes; not read` })
      } else if (loaded.gaps.length < GAP_CAP) loaded.gaps.push({ path: r.c.rel, message: "the file cannot be read" })
      continue
    }
    loaded.files.push({ path: r.c.rel, content: r.content })
    const parsed = parseDesignFile(r.c.kind, r.content, r.c.rel)
    if (!parsed.ok) {
      for (const g of issueGaps(r.c.rel, parsed.issues)) if (loaded.gaps.length < GAP_CAP) loaded.gaps.push(g)
      continue
    }
    switch (r.c.kind) {
      case "manifest": loaded.manifest = parsed.value as DesignManifest; break
      case "brand": loaded.brand = parsed.value as DesignBrand; break
      case "brandOption": loaded.brandOptions.push(parsed.value as DesignBrandOption); break
      case "component": loaded.components.push(parsed.value as DesignComponent); break
      case "screen": loaded.screens.push(parsed.value as DesignScreen); break
      case "journey": loaded.journeys.push(parsed.value as DesignJourney); break
    }
  }
  return loaded
}

const models = new Map<string, { stamp: string; loaded: LoadedDesign }>()

/** What a reading of the model depends on: the layout's entries and their stats. No file is opened. */
async function designStamp(root: string): Promise<string> {
  let dir = await realRootOf(root)
  const real = dir
  for (const part of DESIGN_DIR.split("/")) {
    dir = join(dir, part)
    const e = await plainEntry(dir)
    if (!e) return `${real}|none`
    if (!e.isDir) return `${real}|file`
  }
  const gaps: DesignGap[] = []
  const candidates = await scanLayout(dir, gaps)
  const stats: string[] = []
  for (let i = 0; i < candidates.length; i += 16) {
    stats.push(...(await Promise.all(candidates.slice(i, i + 16).map(async ({ rel }) => {
      const st = await lstat(join(dir, rel)).catch(() => null)
      return st ? `${rel}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}` : `${rel}:-`
    }))))
  }
  return `${real}|${JSON.stringify(gaps)}|${stats.sort().join("|")}`
}

/** `readDesignModel` for the polled reads: read again only when a file changed. The model is shared, do not modify it. */
export const readDesignModelShared = sharedReading(async (root: string): Promise<LoadedDesign> => {
  const stamp = await designStamp(root)
  const hit = models.get(root)
  if (hit?.stamp === stamp) return remember(models, root, hit, 8).loaded
  const loaded = await readDesignModel(root)
  remember(models, root, { stamp, loaded }, 8)
  return loaded
})

// ---- write ----
/** The number of layout files of a kind already on disk (valid or not), for the limit check before a new file is written. */
export function fileCountOfKind(loaded: LoadedDesign, kind: DesignFileKind): number {
  return loaded.files.filter((f) => designFileOfPath(f.path)?.kind === kind).length
}

/**
 * Write one layout file (already canonical text from `serializeDesignFile`): atomic (temporary file in the same folder, then
 * rename), refusing a path outside the layout, a symlink on the way, a new file over the collection limit and text over 64 KB.
 */
export async function writeDesignFile(root: string, rel: string, text: string, loaded?: LoadedDesign): Promise<void> {
  const { path, kind } = assertLayoutPath(rel)
  if (new TextEncoder().encode(text).length > DESIGN_LIMITS.fileBytes) throw new DesignStoreError("LIMIT", `The file would be larger than ${DESIGN_LIMITS.fileBytes} bytes`)
  const limit = KIND_LIMITS[kind]
  if (limit !== undefined && loaded && !loaded.files.some((f) => f.path === path) && fileCountOfKind(loaded, kind) >= limit) {
    throw new DesignStoreError("LIMIT", `The limit of ${limit} files of this kind is reached`)
  }
  await writeDesignAtomic(root, path, text, DESIGN_LIMITS.fileBytes)
}

/**
 * The atomic writer both the layout files and the canvas frames go through: a path relative to `.gora/design/` (already vetted by the
 * caller), folders made one level at a time with no symlink on the way, a temporary file in the same folder, then a rename.
 */
export async function writeDesignAtomic(root: string, path: string, data: string | Uint8Array, maxBytes: number): Promise<void> {
  const size = typeof data === "string" ? new TextEncoder().encode(data).length : data.length
  if (size > maxBytes) throw new DesignStoreError("LIMIT", `The file would be larger than ${maxBytes} bytes`)
  const realRoot = await realRootOf(root)
  const folder = await ensureDirs(realRoot, path)
  const target = join(realRoot, DESIGN_DIR, path)
  const existing = await plainEntry(target)
  if (existing && !existing.isFile) throw new DesignStoreError("UNSAFE", "A folder is in the way of the file")
  const tmp = join(folder, `.${randomBytes(6).toString("hex")}.tmp`)
  try {
    await writeFile(tmp, data, typeof data === "string" ? { encoding: "utf8", flag: "wx", mode: 0o644 } : { flag: "wx", mode: 0o644 })
    await rename(tmp, target)
    forgetReadings(root)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw e
  }
}

/** Delete one layout file; true when it was there. A symlink or a path outside the layout is refused. */
export async function deleteDesignFile(root: string, rel: string): Promise<boolean> {
  const { path } = assertLayoutPath(rel)
  const realRoot = await realRootOf(root)
  let cur = realRoot
  for (const part of [...DESIGN_DIR.split("/"), ...path.split("/").slice(0, -1)]) {
    cur = join(cur, part)
    const e = await plainEntry(cur)
    if (!e) return false
    if (!e.isDir) throw new DesignStoreError("UNSAFE", "A file is in the way of the design folder")
  }
  const target = join(realRoot, DESIGN_DIR, path)
  const e = await plainEntry(target)
  if (!e) return false
  if (!e.isFile) throw new DesignStoreError("UNSAFE", "A folder is in the way of the file")
  await rm(target)
  forgetReadings(root)
  return true
}
