/**
 * `fileManager.*`: the owner's file manager over the server's shared file
 * tree (`src/server/file-manager/core.ts`). Owner devices only — agent tokens
 * are refused, like `servers.*`. Bytes travel through `GET /files/raw|thumb`
 * (Range, thumbnails) and the resumable `POST /uploads` API; `importUpload`
 * publishes a committed upload into a folder and drops the staged asset.
 *
 * Background work (zip archives, folder sizes) lives in `file-manager/jobs.ts`,
 * content search in `file-manager/content-search.ts`, starred/recent marks in
 * the profile database (`file-manager/marks.ts`). Folder zips stream through
 * `GET|POST /files/zip`.
 *
 * `upload`, `uploadProgress`, `pickUploads` and `download` are split
 * procedures: their desktop halves (server-connection/split/file-manager.ts)
 * read Mac paths and talk to the server; the halves here refuse, because a
 * Mac path must never reach the server.
 */
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { constants, createReadStream, createWriteStream, existsSync } from "node:fs"
import { copyFile, realpath, rm, stat, statfs, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { pipeline } from "node:stream/promises"
import { basename, join } from "node:path"
import { FILE_CATEGORIES, FileManagerError, MAX_TEXT_BYTES, numberedName, type FileEntry, type FileManager } from "../../../../server/file-manager/core"
import { createContentSearch, type ContentSearch } from "../../../../server/file-manager/content-search"
import { createFileJobs, type FileJob, type FileJobAccess, type FileJobs } from "../../../../server/file-manager/jobs"
import { createFileMarks } from "../../../../server/file-manager/marks"
import { SHARED_FILES_IGNORED_DIRECTORIES } from "../../../../server/shared-files-runtime"
import { getSqlite, isDatabaseOpen } from "../../db"
import { demoDiskUsage, isDemoMode } from "../../demo"
import type Database from "better-sqlite3"
import { getRuntime } from "../../../runtime"
import { ASSET_ID_PATTERN } from "../../assets/confine"
import { FILE_UPLOAD_KIND } from "../../assets/ids"
import { getAssetStore, MAX_UPLOAD_BYTES } from "../../assets/service"
import { publicProcedure, router, type Context } from "../index"
import { isPathHiddenFrom, viewerOf } from "../../project-visibility"
import { filesRootPath } from "../../project-roots"
import { getFileManager } from "./runtime-services"
import { tm } from "../../i18n"
import { trpcErrorWithData } from "../error-data"
import { FILE_PATH_UNAVAILABLE, FILE_PERMISSION_DENIED } from "../../../../shared/file-error-causes"
import { assertDeviceDrivePath, deviceScopeOf, isPathInScope } from "../../device-file-scope"

/** The owner's devices and window only: agent and lock-screen tokens never reach the drive. */
const ownerProcedure = publicProcedure.use(({ ctx, next }) => {
  const kind = ctx.identity.kind
  if (kind !== "device" && kind !== "local-renderer" && kind !== "internal") throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.fileManager.ownerOnly") })
  return next()
})

const path = z.string().max(4096)
const paths = z.array(path).min(1).max(1000)
const conflict = z.enum(["error", "replace", "keepBoth", "skip"])
const sha256 = z.string().regex(/^[0-9a-f]{64}$/)

/** Starred/recent marks in the profile database (only once it is open; never opened from here). */
let marksDatabase: Database.Database | null = null
/** Tests: a migrated in-memory database instead of the profile one. */
export function configureFileMarksDatabase(db: Database.Database | null): void { marksDatabase = db }
export const fileMarks = createFileMarks(() => {
  if (marksDatabase) return marksDatabase
  if (!isDatabaseOpen()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.fileManager.marksUnavailable") })
  return getSqlite()
})
const safely = <T>(operation: () => T, fallback: T): T => { try { return operation() } catch { return fallback } }

/**
 * Role file scope (src/main/lib/device-file-scope.ts): every drive path a
 * restricted device names must lie inside its scope. A no-op for the owner,
 * the local window and internal callers.
 */
function checkDrive(ctx: Context, write: boolean, items: Array<string | readonly string[] | undefined>): void {
  const one = (item: string): void => {
    if (write && !gitAllowed && hasGitSegment(item)) throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.fileManager.gitProtected") })
    assertDeviceDrivePath(ctx, item, { write })
  }
  for (const item of items) {
    if (item === undefined) continue
    if (typeof item === "string") one(item)
    else for (const entry of item) one(entry)
  }
}
/** A drive path through a repository's `.git` folder: its internals are Git's, never written from the file manager. */
const hasGitSegment = (path: string): boolean => path.split("/").some((part) => part === ".git")
/** Moving a whole `.git` folder to the trash is allowed (it is a recoverable delete of one item). */
let gitAllowed = false
/** Paths the call reads. */
const drive = (ctx: Context, ...items: Array<string | readonly string[] | undefined>): void => checkDrive(ctx, false, items)
/** Paths the call writes, renames, deletes, moves, chmods or extracts into (agent/tool config needs `settings` in full). */
const driveWrite = (ctx: Context, ...items: Array<string | readonly string[] | undefined>): void => checkDrive(ctx, true, items)
/** The drive folder holding `path` (`library/a/b.txt` → `library/a`). */
const parentOf = (path: string): string => path.replace(/\/+$/, "").split("/").slice(0, -1).join("/")
/** Where `paths` land when moved or copied into `to` (each keeps its name). */
const landing = (paths: readonly string[], to: string): string[] =>
  paths.map((item) => under(to, item.replace(/\/+$/, "").split("/").pop() ?? "")!)
/** `child` under the drive folder `parent` (for relative inputs such as `mkdirp.path`). */
const under = (parent: string, child: string | undefined): string | undefined =>
  child === undefined ? undefined : `${parent.replace(/\/+$/, "")}/${child.replace(/^\/+/, "")}`
/** Whether a restricted device may see `path` (lists that span every root: search, starred, recent, trash). */
function reachable(ctx: Context, options: { write?: boolean } = {}): ((path: string) => boolean) | null {
  if (!deviceScopeOf(ctx)) return null
  return (path) => { try { assertDeviceDrivePath(ctx, path, options); return true } catch { return false } }
}
/**
 * A restricted device's scope for a background job: what an archive may take
 * in (compress) and where unpacked entries may land (extract), judged on real
 * paths entry by entry. Empty for the owner, the local window and internal callers.
 */
function jobAccessOf(ctx: Context): FileJobAccess {
  const scope = deviceScopeOf(ctx)
  const permissions = ctx.devicePermissions
  if (!scope || !permissions) return {}
  return {
    mayRead: (abs) => isPathInScope(abs, scope, permissions),
    mayWrite: (abs) => isPathInScope(abs, scope, permissions, { write: true }),
  }
}
/** A background job is a restricted device's only when every path it reads or writes is in its scope. */
const jobVisible = (ctx: Context, job: FileJob): boolean => {
  const allowed = reachable(ctx)
  return !allowed || [...job.sources, job.target].every((path) => allowed(path))
}
const keep = <T>(ctx: Context, items: T[], pathOf: (item: T) => string): T[] => {
  const allowed = reachable(ctx)
  return allowed ? items.filter((item) => allowed(pathOf(item))) : items
}
/** Trash ids a restricted device may restore or purge: those whose original place it can reach. */
async function reachableTrashIds(ctx: Context, ids: string[] | undefined): Promise<string[] | undefined> {
  // Restore writes back to the original place; purge deletes: both are writes there.
  const allowed = reachable(ctx, { write: true })
  if (!allowed) return ids
  const entries = await getFileManager().trashList()
  const open = new Set(entries.filter((entry) => allowed(entry.originalPath)).map((entry) => entry.id))
  if (!ids) return [...open]
  for (const id of ids) if (!open.has(id)) assertDeviceDrivePath(ctx, entries.find((entry) => entry.id === id)?.originalPath ?? "\0", { write: true })
  return ids
}

// Jobs and content search belong to one file manager instance (tests swap it).
const jobsByManager = new WeakMap<FileManager, FileJobs>()
const searchByManager = new WeakMap<FileManager, ContentSearch>()
const jobs = () => { const fm = getFileManager(); let value = jobsByManager.get(fm); if (!value) jobsByManager.set(fm, value = createFileJobs(fm)); return value }
const contentSearch = () => { const fm = getFileManager(); let value = searchByManager.get(fm); if (!value) searchByManager.set(fm, value = createContentSearch(fm, { ignoredDirectoryNames: SHARED_FILES_IGNORED_DIRECTORIES })); return value }

/** Entries with `starred` set from the marks table. */
function withStars<T extends FileEntry>(entries: T[]): Array<T & { starred: boolean }> {
  const stars = safely(() => fileMarks.starredSet(), new Set<string>())
  return entries.map((entry) => ({ ...entry, starred: stars.has(entry.path) }))
}

/** Marked paths that still exist, as entries (missing ones are dropped from the marks). */
async function existing<T extends { path: string }>(marks: T[], forget: (paths: string[]) => void): Promise<Array<FileEntry & Omit<T, "path">>> {
  const fm = getFileManager()
  const gone: string[] = []
  const out: Array<FileEntry & Omit<T, "path">> = []
  for (const mark of marks) {
    try {
      const { path: _path, ...rest } = mark
      const { permissions: _p, uid: _u, gid: _g, owner: _o, group: _gr, createdMs: _c, changedMs: _ch, itemCount: _i, category: _cat, ...entry } = await fm.stat(mark.path)
      out.push({ ...entry, ...rest })
    } catch (error) {
      if (error instanceof FileManagerError && (error.code === "NOT_FOUND" || error.code === "OUTSIDE_ROOT")) gone.push(mark.path)
    }
  }
  if (gone.length) safely(() => forget(gone), undefined)
  return out
}

async function run<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof FileManagerError) {
      // A refusal of one path is never FORBIDDEN: the phone reads FORBIDDEN as «this device lost its access» (D-01/D-02/D-08).
      // The reason is `data.cause`, the Russian text is the message.
      if (error.code === "OUTSIDE_ROOT") throw trpcErrorWithData("BAD_REQUEST", error.message, { cause: FILE_PATH_UNAVAILABLE })
      const code = error.code === "NOT_FOUND" ? "NOT_FOUND"
        : error.code === "EXISTS" || error.code === "CONFLICT" ? "CONFLICT"
          : "BAD_REQUEST"
      throw new TRPCError({ code, message: error.message, cause: error })
    }
    const errno = (error as NodeJS.ErrnoException).code
    // The server user has no access to this file (an OS permission), not a role refusal and not a session problem.
    if (errno === "EACCES" || errno === "EPERM") throw trpcErrorWithData("BAD_REQUEST", tm("srvConnection.fileManager.noPermission"), { cause: FILE_PERMISSION_DENIED })
    if (errno === "ENOSPC") throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: tm("srvConnection.fileManager.noSpace") })
    throw error
  }
}

/** Mac-side procedures: only the owner's own window on the local target; a server refuses (its desktop half does the work). */
function localOnly<T>(ctx: Context, what: string, operation: () => Promise<T>): Promise<T> {
  if (ctx.identity.kind !== "local-renderer") throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.fileManager.macOnly", { what }) })
  return operation()
}
const localProgress = new Map<string, UploadProgressMap[string]>()
type UploadProgressMap = Record<string, { received: number; size: number; state: "uploading" | "publishing" | "done" | "failed"; error?: string }>

export const fileManagerRouter = router({
  roots: ownerProcedure.query(({ ctx }) => run(async () => keep(ctx, getFileManager().roots(), (root) => root.id))),
  list: ownerProcedure
    .input(z.object({
      path, sort: z.enum(["name", "mtime", "size", "kind"]).optional(), direction: z.enum(["asc", "desc"]).optional(), showHidden: z.boolean().optional(),
      links: z.boolean().optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(5000).optional(),
    }))
    .query(({ ctx, input }) => run(async () => { drive(ctx, input.path); const page = await getFileManager().list(input); const viewer = viewerOf(ctx)
      // A restricted device must not see the NAME of a private project's folder next to the others.
      const entries = viewer.owner ? page.entries : page.entries.filter((entry) => !isPathHiddenFrom(viewer, join(filesRootPath(), entry.path)))
      return { ...page, entries: withStars(entries) } })),
  stat: ownerProcedure.input(z.object({ path })).query(({ ctx, input }) => run(async () => {
    drive(ctx, input.path)
    const details = await getFileManager().stat(input.path)
    return { ...details, starred: safely(() => fileMarks.starredSet().has(details.path), false) }
  })),
  mkdir: ownerProcedure.input(z.object({ parent: path, name: z.string().max(1024) })).mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.parent, under(input.parent, input.name)); return getFileManager().mkdir(input) })),
  /** `a/b/c` under `parent`; existing folders are reused. */
  mkdirp: ownerProcedure.input(z.object({ parent: path, path: z.string().min(1).max(4096) })).mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.parent, under(input.parent, input.path)); return getFileManager().mkdirp(input) })),
  rename: ownerProcedure.input(z.object({ path, name: z.string().max(1024) })).mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.path, under(parentOf(input.path), input.name)); return getFileManager().rename(input) })),
  move: ownerProcedure.input(z.object({ paths, to: path, onConflict: conflict.optional() })).mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.paths, input.to, landing(input.paths, input.to)); return getFileManager().move(input) })),
  copy: ownerProcedure.input(z.object({ paths, to: path, onConflict: conflict.optional() })).mutation(({ ctx, input }) => run(async () => { drive(ctx, input.paths); driveWrite(ctx, input.to, landing(input.paths, input.to)); return getFileManager().copy(input) })),
  trash: ownerProcedure.input(z.object({ paths })).mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.paths); return getFileManager().trash(input) })),
  /**
   * The drive path of a project folder or chat worktree given by its real path on this machine (the file manager
   * embedded in a project's dock is rooted there), or null when the folder is not on the shared drive (it then
   * keeps the plain tree). Resolved on real paths, so a symlink cannot lead out; a `.git` folder is never a root.
   */
  projectRoot: ownerProcedure.input(z.object({ absolutePath: path })).query(({ ctx, input }) => run(async () => {
    if (!input.absolutePath.startsWith("/") || input.absolutePath.includes("\0")) return { path: null }
    let real: string
    try { real = await realpath(input.absolutePath) } catch { return { path: null } }
    const drivePath = await getFileManager().drivePathOf(real)
    // The drive's own roots («library», «workspaces») are not projects.
    if (!drivePath || !drivePath.includes("/") || hasGitSegment(drivePath)) return { path: null }
    drive(ctx, drivePath)
    return { path: drivePath }
  })),
  trashList: ownerProcedure.query(({ ctx }) => run(async () => keep(ctx, await getFileManager().trashList(), (entry) => entry.originalPath))),
  restore: ownerProcedure.input(z.object({ ids: z.array(z.string().uuid()).min(1).max(1000) })).mutation(({ ctx, input }) => run(async () => { await reachableTrashIds(ctx, input.ids); return getFileManager().restore(input) })),
  purge: ownerProcedure.input(z.object({ ids: z.array(z.string().uuid()).max(1000).optional() })).mutation(({ ctx, input }) => run(async () => getFileManager().purge({ ...input, ids: await reachableTrashIds(ctx, input.ids) }))),
  search: ownerProcedure
    .input(z.object({
      query: z.string().max(200), path: path.optional(), limit: z.number().int().min(1).max(500).optional(),
      kind: z.enum(["file", "dir"]).optional(), categories: z.array(z.enum(FILE_CATEGORIES as [string, ...string[]])).max(12).optional(),
      minSize: z.number().int().min(0).optional(), maxSize: z.number().int().min(0).optional(),
      modifiedAfter: z.number().int().optional(), modifiedBefore: z.number().int().optional(), showHidden: z.boolean().optional(),
    }))
    .query(({ ctx, input }) => run(async () => { drive(ctx, input.path); return keep(ctx, withStars(await getFileManager().search(input as Parameters<FileManager["search"]>[0])), (entry) => entry.path) })),
  /** Text inside files (fixed string, case-insensitive by default), at most 5 lines per file. */
  searchContent: ownerProcedure
    .input(z.object({ query: z.string().min(1).max(200), path: path.optional(), limit: z.number().int().min(1).max(500).optional(), caseSensitive: z.boolean().optional(), showHidden: z.boolean().optional() }))
    .query(({ ctx, input }) => run(async () => { drive(ctx, input.path); const result = await contentSearch()(input); return { ...result, files: keep(ctx, result.files, (hit) => hit.path) } })),
  readText: ownerProcedure
    .input(z.object({ path, maxBytes: z.number().int().min(1).max(MAX_TEXT_BYTES).optional() }))
    .query(({ ctx, input }) => run(async () => {
      drive(ctx, input.path)
      const text = await getFileManager().readText(input)
      safely(() => fileMarks.recordRecent(text.path), undefined)
      return text
    })),
  /** Save any text file (≤ 4 MiB) only if it still has `baseRevision` (from readText); the replaced bytes become a version. */
  writeText: ownerProcedure
    .input(z.object({ path, text: z.string().max(MAX_TEXT_BYTES), baseRevision: sha256 }))
    .mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.path); return getFileManager().writeText(input) })),
  /** «Новый файл»: any name, empty or with text; numbered on conflict. */
  createFile: ownerProcedure
    .input(z.object({ dir: path, name: z.string().min(1).max(1024), text: z.string().max(MAX_TEXT_BYTES).optional() }))
    .mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.dir, under(input.dir, input.name)); return getFileManager().createFile(input) })),
  versions: ownerProcedure.input(z.object({ path })).query(({ ctx, input }) => run(async () => { drive(ctx, input.path); return getFileManager().versions(input.path) })),
  readVersion: ownerProcedure.input(z.object({ path, id: z.string().max(100) })).query(({ ctx, input }) => run(async () => { drive(ctx, input.path); return getFileManager().readVersion(input) })),
  restoreVersion: ownerProcedure.input(z.object({ path, id: z.string().max(100) })).mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.path); return getFileManager().restoreVersion(input) })),
  /** Permission bits 0–0o777 (as a number); `recursive` sets folders to `mode` and files inside to `filesMode` (default `mode`). */
  chmod: ownerProcedure
    .input(z.object({ paths, mode: z.number().int().min(0).max(0o777), recursive: z.boolean().optional(), filesMode: z.number().int().min(0).max(0o777).optional() }))
    .mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.paths); return getFileManager().chmod(input) })),
  /** A folder's size, counted in the background: poll until `state` is "done". */
  du: ownerProcedure.input(z.object({ path, refresh: z.boolean().optional() })).query(({ ctx, input }) => run(async () => { drive(ctx, input.path); return jobs().du(input) })),
  /** Disk space of the drive and indexed totals per root. */
  usage: ownerProcedure.query(({ ctx }) => run(async () => {
    const fm = getFileManager()
    // Demo mode: a fixed fake drive, never this Mac's disk numbers.
    if (isDemoMode()) return demoDiskUsage(keep(ctx, fm.roots(), (root) => root.id))
    const disk = await statfs(fm.filesRoot)
    const total = Number(disk.blocks) * Number(disk.bsize), free = Number(disk.bavail) * Number(disk.bsize)
    const totals = safely(() => fm.catalog?.totals?.() ?? null, null)
    return {
      total, free, used: total - Number(disk.bfree) * Number(disk.bsize),
      roots: keep(ctx, fm.roots(), (root) => root.id).map((root) => { const row = totals?.find((t) => t.rootId === root.id); return { ...root, files: row?.files ?? null, bytes: row?.bytes ?? null } }),
    }
  })),
  limits: ownerProcedure.query(() => ({ maxUploadBytes: MAX_UPLOAD_BYTES, maxTextBytes: MAX_TEXT_BYTES, maxZipPaths: 1000, trashDays: 30 })),
  star: ownerProcedure.input(z.object({ paths })).mutation(({ ctx, input }) => run(async () => {
    drive(ctx, input.paths)
    const fm = getFileManager()
    for (const item of input.paths) await fm.stat(item)
    fileMarks.star(input.paths.map((item) => item.replace(/^\/+|\/+$/g, "")))
    return { ok: true as const }
  })),
  unstar: ownerProcedure.input(z.object({ paths })).mutation(({ ctx, input }) => { drive(ctx, input.paths); fileMarks.unstar(input.paths); return { ok: true as const } }),
  starred: ownerProcedure.query(({ ctx }) => run(async () => keep(ctx, await existing(fileMarks.starred(), (gone) => fileMarks.unstar(gone)), (entry) => entry.path).map((entry) => ({ ...entry, starred: true })))),
  recent: ownerProcedure.input(z.object({ limit: z.number().int().min(1).max(200).optional() }).optional())
    .query(({ ctx, input }) => run(async () => keep(ctx, withStars(await existing(fileMarks.recent(input?.limit ?? 50), (gone) => fileMarks.forgetRecent(gone))), (entry) => entry.path))),
  /** The client opened a file outside `raw`/`readText` (e.g. from its own cache). */
  markRecent: ownerProcedure.input(z.object({ path })).mutation(({ ctx, input }) => run(async () => {
    drive(ctx, input.path)
    const entry = await getFileManager().stat(input.path)
    if (entry.kind === "file") fileMarks.recordRecent(entry.path)
    return { ok: true as const }
  })),
  /** Zip `paths` into `dir` (default: the folder of the first item) as a background job. */
  compress: ownerProcedure.input(z.object({ paths, dir: path.optional(), name: z.string().max(255).optional() }))
    .mutation(({ ctx, input }) => run(async () => { drive(ctx, input.paths); driveWrite(ctx, input.dir ?? parentOf(input.paths[0]!)); return jobs().compress(input, jobAccessOf(ctx)) })),
  /** Unpack a .zip into `dir` (default: next to it) as a background job. */
  extract: ownerProcedure.input(z.object({ path, dir: path.optional() })).mutation(({ ctx, input }) => run(async () => { drive(ctx, input.path); driveWrite(ctx, input.dir ?? parentOf(input.path)); return jobs().extract(input, jobAccessOf(ctx)) })),
  jobs: ownerProcedure.query(({ ctx }) => run(async () => jobs().list().filter((job) => jobVisible(ctx, job)))),
  job: ownerProcedure.input(z.object({ id: z.string().uuid() })).query(({ ctx, input }) => run(async () => {
    const job = jobs().get(input.id)
    if (!job || !jobVisible(ctx, job)) throw new TRPCError({ code: "NOT_FOUND", message: tm("srvConnection.fileManager.jobNotFound") })
    return job
  })),
  cancelJob: ownerProcedure.input(z.object({ id: z.string().uuid() })).mutation(({ ctx, input }) => {
    const job = jobs().get(input.id)
    if (job && !jobVisible(ctx, job)) return { cancelled: false }
    return { cancelled: jobs().cancel(input.id) }
  }),
  /** Notes: the whole markdown text with its revision (sha256 of the bytes). */
  readNote: ownerProcedure.input(z.object({ path })).query(({ ctx, input }) => run(async () => {
    drive(ctx, input.path)
    const note = await getFileManager().readNote(input.path)
    safely(() => fileMarks.recordRecent(note.path), undefined)
    return note
  })),
  /** Save only if the file still has `baseRevision`; CONFLICT «Файл изменён в другом месте» otherwise. */
  writeNote: ownerProcedure
    .input(z.object({ path, text: z.string().max(4 * 1024 * 1024), baseRevision: z.string().regex(/^[0-9a-f]{64}$/) }))
    .mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.path); return getFileManager().writeNote(input) })),
  /** «Новая заметка»: `<title>.md` in `dir`, numbered on conflict. */
  createNote: ownerProcedure
    .input(z.object({ dir: path, title: z.string().max(500).optional(), text: z.string().max(4 * 1024 * 1024).optional() }))
    .mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.dir); return getFileManager().createNote(input) })),
  /** A pasted/dropped image (≤ 20 MiB) saved next to a note; numbered on conflict. */
  uploadImage: ownerProcedure
    .input(z.object({ dir: path, name: z.string().min(1).max(255), base64: z.string().max(28 * 1024 * 1024).regex(/^[A-Za-z0-9+/]*={0,2}$/) }))
    .mutation(({ ctx, input }) => run(async () => { driveWrite(ctx, input.dir, under(input.dir, input.name)); return getFileManager().writeNewFile({ dir: input.dir, name: input.name, data: Buffer.from(input.base64, "base64") }) })),
  absolutePath: ownerProcedure.input(z.object({ path })).query(({ ctx, input }) => run(async () => { drive(ctx, input.path); return { path: await getFileManager().absolutePath(input.path) } })),
  /**
   * Publish a committed `file-upload` asset into `dir` (folder uploads:
   * `relativeDir` = the file's folder inside the dropped folder, created as
   * needed) and drop the staged copy. `onConflict`: keepBoth (default,
   * numbered) · replace (the old file goes to the trash) · skip (`skipped: true`).
   */
  importUpload: ownerProcedure
    .input(z.object({ uploadId: z.string().regex(ASSET_ID_PATTERN), dir: path, name: z.string().min(1).max(1024), relativeDir: z.string().max(4096).optional(), onConflict: z.enum(["keepBoth", "replace", "skip"]).optional() }))
    .mutation(({ ctx, input }) => run(async () => {
      driveWrite(ctx, input.dir, under(input.dir, input.relativeDir), under(input.relativeDir ? under(input.dir, input.relativeDir)! : input.dir, input.name))
      const store = getAssetStore()
      const file = store.resolveFile(input.uploadId)
      if (!file || file.external || file.record.kind !== FILE_UPLOAD_KIND)
        throw new TRPCError({ code: "NOT_FOUND", message: tm("srvConnection.fileManager.uploadMissing") })
      const entry = await getFileManager().importFile({ sourcePath: file.path, dir: input.dir, name: input.name, relativeDir: input.relativeDir, onConflict: input.onConflict, consume: true })
      store.remove(input.uploadId)
      return entry
    })),
  /**
   * Replace a file's bytes with a committed `file-upload` asset (a file
   * opened on the Mac and saved there; no `uploadId`: the file was emptied)
   * if it still has version `base` (`fileVersion`): CONFLICT when it
   * changed, NOT_FOUND when it is gone or no longer a file, PRECONDITION_FAILED
   * when the upload went missing (send it again). A procedure of its own, so
   * an older server refuses it instead of publishing a numbered copy. The
   * staged upload is dropped.
   */
  replaceUpload: ownerProcedure
    .input(z.object({ uploadId: z.string().regex(ASSET_ID_PATTERN).optional(), path: path.min(1), base: z.string().min(1).max(100) }))
    .mutation(({ ctx, input }) => run(async () => {
      driveWrite(ctx, input.path)
      const store = getAssetStore()
      let sourcePath: string, consume = true, empty: string | null = null
      if (input.uploadId) {
        const file = store.resolveFile(input.uploadId)
        if (!file || file.external || file.record.kind !== FILE_UPLOAD_KIND)
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.fileManager.uploadLost") })
        sourcePath = file.path
      } else {
        empty = join(tmpdir(), `gora-empty-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
        await writeFile(empty, "", { flag: "wx", mode: 0o600 })
        sourcePath = empty
        consume = false
      }
      try {
        return await getFileManager().replaceFile({ sourcePath, path: input.path, base: input.base, consume })
      } catch (error) {
        if (error instanceof FileManagerError && error.code === "NOT_A_FILE") throw new FileManagerError("NOT_FOUND", tm("srvConnection.fileManager.fileGone"))
        throw error
      } finally {
        if (input.uploadId) store.remove(input.uploadId)
        if (empty) await rm(empty, { force: true })
      }
    })),

  // Desktop halves (split): Mac paths stay on the Mac. On the local target
  // (no server; GORA_LOCAL_FILES_ROOT) the owner's own window may use them directly.
  pickUploads: ownerProcedure.meta({ runsOn: "split" }).mutation(({ ctx }) => localOnly(ctx, tm("srvConnection.fileManager.what.pick"), async () =>
    ({ paths: (await getRuntime().native.pickFiles({ multiple: true, title: tm("srvConnection.fileManager.pickTitle"), windowId: ctx.getWindow?.()?.id ?? null })) ?? [] }))),
  upload: ownerProcedure.meta({ runsOn: "split" }).input(z.object({ dir: path, localPath: z.string(), key: z.string().max(200) })).mutation(({ ctx, input }) =>
    localOnly(ctx, tm("srvConnection.fileManager.what.upload"), () => run(async () => {
      driveWrite(ctx, input.dir)
      // Copy with byte progress into a temp file, then publish it like a server upload.
      const size = (await stat(input.localPath)).size
      const temp = join(tmpdir(), `gora-upload-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      localProgress.set(input.key, { received: 0, size, state: "uploading" })
      try {
        let received = 0
        const source = createReadStream(input.localPath)
        source.on("data", (chunk) => { received += chunk.length; localProgress.set(input.key, { received, size, state: "uploading" }) })
        await pipeline(source, createWriteStream(temp))
        localProgress.set(input.key, { received: size, size, state: "publishing" })
        const entry = await getFileManager().importFile({ sourcePath: temp, dir: input.dir, name: basename(input.localPath), consume: true })
        localProgress.set(input.key, { received: size, size, state: "done" })
        return entry
      } catch (error) {
        localProgress.set(input.key, { received: 0, size, state: "failed", error: error instanceof Error ? error.message : String(error) })
        throw error
      } finally { await rm(temp, { force: true }) }
    }))),
  uploadProgress: ownerProcedure.meta({ runsOn: "split" }).input(z.object({ keys: z.array(z.string().max(200)).max(200) })).query(({ ctx, input }) =>
    localOnly<UploadProgressMap>(ctx, tm("srvConnection.fileManager.what.upload"), async () =>
      Object.fromEntries(input.keys.flatMap((key) => (localProgress.has(key) ? [[key, localProgress.get(key)!]] : []))))),
  download: ownerProcedure.meta({ runsOn: "split" }).input(z.object({ paths, reveal: z.boolean().optional() })).mutation(({ ctx, input }) =>
    localOnly(ctx, tm("srvConnection.fileManager.what.download"), () => run(async () => {
      drive(ctx, input.paths)
      const target = join(homedir(), "Downloads")
      const saved: string[] = []
      for (const item of input.paths) {
        const file = await getFileManager().openForRead(item)
        let name = file.name
        for (let n = 2; existsSync(join(target, name)); n++) name = numberedName(file.name, n)
        await copyFile(file.abs, join(target, name), constants.COPYFILE_EXCL)
        saved.push(join(target, name))
      }
      if (input.reveal !== false && saved.length) await getRuntime().native.showItemInFolder(saved[saved.length - 1]!)
      return { saved }
    }))),
})
