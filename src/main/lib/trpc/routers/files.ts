import { z } from "zod"
import { router, publicProcedure } from "../index"
import { readdir, stat, lstat, readFile, writeFile, mkdir, open as fsOpen, realpath, rename as fsRename, rm } from "node:fs/promises"
import { join, relative, basename, extname, dirname, resolve, isAbsolute } from "node:path"
import { getRuntime } from "../../../runtime"
import { watch, type FSWatcher } from "node:fs"
import { observable } from "@trpc/server/observable"
import { TRPCError } from "@trpc/server"
import { assertDevicePath } from "../../device-file-scope"
import { RUN_STATUS_CHANGED_CHANNEL } from "../../../../shared/run-status-events"
import { discardProjectUpload, PROJECT_UPLOAD_MAX_CHUNK_BYTES, writeProjectUploadChunk } from "../../project-upload"

/** A sub-chat id is joined into a session folder path: only plain id characters. */
const SUB_CHAT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

// Directories to ignore when scanning
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "release",
  ".next",
  ".nuxt",
  ".output",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  ".turbo",
  ".vercel",
  ".netlify",
  "out",
  ".svelte-kit",
  ".astro",
])

// Files to ignore
const IGNORED_FILES = new Set([
  ".DS_Store",
  "Thumbs.db",
  ".gitkeep",
])

// File extensions to ignore
const IGNORED_EXTENSIONS = new Set([
  ".log",
  ".lock", // We'll handle package-lock.json separately
  ".pyc",
  ".pyo",
  ".class",
  ".o",
  ".obj",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
])

// Dependency, repository and cache trees a live view does not watch on Linux: thousands of folders each.
const UNWATCHED_DIRS = new Set([".git", "node_modules", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", ".venv", "venv", "__pycache__"])

type FileChanged = (filename: string, eventType: string) => void

/**
 * Linux: Node's recursive fs.watch walks the whole tree synchronously and watches every file. This reads the tree
 * asynchronously and puts one watch on each folder, which reports the changes of the files in it.
 */
export function watchFolders(root: string, changed: FileChanged): () => void {
  const folders = new Map<string, FSWatcher>()
  let closed = false
  const absolute = (folder: string) => folder ? join(root, folder) : root
  const drop = (folder: string) => {
    for (const [path, watcher] of folders) {
      if (path !== folder && !path.startsWith(`${folder}/`)) continue
      watcher.close()
      folders.delete(path)
    }
  }
  const watchOne = (folder: string) => {
    const watcher = watch(absolute(folder), (eventType, name) => {
      if (closed || !name) return
      const path = folder ? `${folder}/${name}` : String(name)
      changed(path, eventType)
      if (eventType === "rename") void follow(path, String(name))
    })
    watcher.on("error", () => { watcher.close(); folders.delete(folder) })
    folders.set(folder, watcher)
  }
  /** Reads a watched folder and watches the ones below it; `announce` reports what appeared before its watch did. */
  const walk = async (folder: string, announce: boolean): Promise<void> => {
    const entries = await readdir(absolute(folder), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (closed) return
      const path = folder ? `${folder}/${entry.name}` : entry.name
      if (announce) changed(path, "rename")
      if (!entry.isDirectory() || UNWATCHED_DIRS.has(entry.name) || folders.has(path)) continue
      // Gone meanwhile, unreadable, or the system is out of watches.
      try { watchOne(path) } catch { continue }
      await walk(path, announce)
    }
  }
  /** Something was created, removed or moved: the watches follow the folders. */
  const follow = async (path: string, name: string) => {
    if (folders.has(path)) drop(path)
    if (UNWATCHED_DIRS.has(name)) return
    const info = await lstat(absolute(path)).catch(() => null)
    if (closed || !info?.isDirectory() || folders.has(path)) return
    try { watchOne(path) } catch { return }
    await walk(path, true)
  }
  watchOne("")
  void walk("", false)
  return () => {
    closed = true
    for (const watcher of folders.values()) watcher.close()
    folders.clear()
  }
}

/** macOS and Windows watch a tree natively. */
function watchTree(root: string, changed: FileChanged): () => void {
  const watcher = watch(root, { recursive: true }, (eventType, filename) => {
    if (filename) changed(String(filename), eventType)
  })
  watcher.on("error", (error) => console.warn(`[files] Watching ${root} failed: ${error.message}`))
  return () => watcher.close()
}

/** One watcher per project, however many views follow it. */
const projectWatchers = new Map<string, { listeners: Set<FileChanged>; close: () => void }>()

function watchProject(projectPath: string, listener: FileChanged): () => void {
  let shared = projectWatchers.get(projectPath)
  if (!shared) {
    const listeners = new Set<FileChanged>()
    const changed: FileChanged = (filename, eventType) => { for (const each of listeners) each(filename, eventType) }
    const close = process.platform === "linux" ? watchFolders(projectPath, changed) : watchTree(projectPath, changed)
    shared = { listeners, close }
    projectWatchers.set(projectPath, shared)
  }
  const { listeners, close } = shared
  listeners.add(listener)
  return () => {
    if (!listeners.delete(listener) || listeners.size) return
    close()
    projectWatchers.delete(projectPath)
  }
}

// Lock files to keep (not ignore)
const ALLOWED_LOCK_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
])

// Entry type for files and folders
interface FileEntry {
  path: string
  type: "file" | "folder"
}

// Generated / output trees that the recursive search scan skips. Agents write thousands of files into
// them (a project of 435k files had 236k under audits/); they stay visible in the lazy folder listing
// (`files.listDir`) and reachable by typing a path.
const SCAN_SKIPPED_DIRS = new Set(["audits", "output", "outputs", "tmp", "temp"])

/** The scan stops here and says so (`truncated`): a flat list of more names is of no use to a picker. */
export const MAX_SCAN_ENTRIES = 20_000
/** One folder of the lazy listing. */
const MAX_DIR_ENTRIES = 5_000

// Cache for file and folder listings (bounded LRU)
const MAX_CACHE_ENTRIES = 20
interface ScanResult {
  entries: FileEntry[]
  truncated: boolean
  timestamp: number
}
const fileListCache = new Map<string, ScanResult>()
/** One scan per project path at a time: concurrent callers share it. */
/** Bumped by invalidateFileList(): a scan that started before a bump is returned to its callers but not cached. */
let scanGeneration = 0
const pathGeneration = new Map<string, number>()
const scansInFlight = new Map<string, Promise<ScanResult>>()
/** Agents and the watcher invalidate; between those a scan stays valid for a minute. */
const CACHE_TTL = 60_000

/**
 * Validate that a path doesn't contain path traversal attacks.
 * Checks for null bytes and ensures the resolved path stays within the expected parent.
 */
function validatePathSafe(targetPath: string, allowedParent?: string): void {
  if (targetPath.includes("\0")) {
    throw new Error("Path contains invalid characters")
  }
  if (!isAbsolute(targetPath)) {
    throw new Error("Path must be absolute")
  }
  const resolved = resolve(targetPath)
  if (allowedParent) {
    const resolvedParent = resolve(allowedParent)
    if (!resolved.startsWith(resolvedParent + "/") && resolved !== resolvedParent) {
      throw new Error("Path escapes allowed directory")
    }
  }
}

/** Shared by files.createFile / files.createFolder. */
async function createProjectEntry(ctx: Parameters<typeof assertDevicePath>[0], parentDir: string, name: string, kind: "file" | "folder"): Promise<{ success: true; path: string }> {
  validatePathSafe(parentDir)
  validateFileName(name)
  if (name === ".git" || parentDir.split("/").includes(".git")) throw new TRPCError({ code: "FORBIDDEN", message: "Git's own folder is not changed from here" })
  const newPath = join(parentDir, name)
  validatePathSafe(newPath, parentDir)
  assertDevicePath(ctx, parentDir, { write: true })
  assertDevicePath(ctx, newPath, { write: true })
  // The folder must be a real directory, and what is made lands in it (no link in the way).
  const realParent = await realpath(parentDir).catch(() => null)
  if (!realParent || !(await stat(realParent)).isDirectory()) throw new TRPCError({ code: "NOT_FOUND", message: "Folder not found" })
  const target = join(realParent, name)
  try {
    if (kind === "folder") await mkdir(target)
    else await (await fsOpen(target, "wx", 0o644)).close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new TRPCError({ code: "CONFLICT", message: "Name already taken" })
    throw error
  }
  return { success: true, path: join(parentDir, name) }
}

function validateFileName(name: string): void {
  if (name.includes("/") || name.includes("\\")) {
    throw new Error("File name cannot contain path separators")
  }
  if (name.includes("\0")) {
    throw new Error("File name contains invalid characters")
  }
  if (name === "." || name === "..") {
    throw new Error("Invalid file name")
  }
}

const warnedUnreadable = new Set<string>()

/** An unreadable folder is skipped; one without access (or gone) silently, anything else is logged once per path, no stack. */
function noteUnreadable(path: string, error: unknown): void {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === "EACCES" || code === "ENOENT" || code === "EPERM" || code === "ENOTDIR") return
  if (warnedUnreadable.has(path) || warnedUnreadable.size > 500) return
  warnedUnreadable.add(path)
  console.warn(`[files] Could not read directory: ${path} (${code ?? (error instanceof Error ? error.message : "error")})`)
}

/** Hidden folders (`.github` and `.vscode` are not): dimmed in the listing, skipped by the scan. */
function isHiddenFolder(name: string): boolean {
  return name.startsWith(".") && !name.startsWith(".github") && !name.startsWith(".vscode")
}

/** Noise by name or extension (binaries, logs, caches): dimmed in the listing, never hidden. */
function isIgnoredFile(name: string): boolean {
  if (IGNORED_FILES.has(name)) return true
  const ext = name.includes(".") ? "." + name.split(".").pop()?.toLowerCase() : ""
  return IGNORED_EXTENSIONS.has(ext) && !ALLOWED_LOCK_FILES.has(name)
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

interface FolderChild {
  name: string
  type: "file" | "folder"
  /** A formerly ignored entry (build output, hidden folder, binary, log): shown, but dimmed. */
  muted?: true
  /** A symbolic link: its `type` is the type of its target (a broken link counts as a file). */
  link?: true
}

/**
 * The entries of one folder, folders first then files, each group by name. Nothing is dropped by name or
 * extension: only `.git` (repository internals) is left out. Symbolic links are listed with the type of
 * their target. `scan` (the recursive search) additionally skips ignored and hidden folders for speed.
 */
async function readFolder(path: string, options: { scan?: boolean } = {}): Promise<FolderChild[]> {
  const dirEntries = await readdir(path, { withFileTypes: true })
  const resolved = await Promise.all(
    dirEntries.map(async (entry): Promise<FolderChild | null> => {
      let isFolder = entry.isDirectory()
      let link = false
      if (entry.isSymbolicLink()) {
        link = true
        isFolder = await stat(join(path, entry.name)).then((info) => info.isDirectory(), () => false)
      }
      if (isFolder) {
        if (entry.name === ".git") return null
        const ignored = IGNORED_DIRS.has(entry.name) || isHiddenFolder(entry.name)
        if (ignored && options.scan) return null
        return { name: entry.name, type: "folder", ...(ignored ? { muted: true as const } : {}), ...(link ? { link: true as const } : {}) }
      }
      return { name: entry.name, type: "file", ...(!options.scan && isIgnoredFile(entry.name) ? { muted: true as const } : {}), ...(link ? { link: true as const } : {}) }
    }),
  )
  const children = resolved.filter((child): child is FolderChild => child !== null)
  return [...children.filter((c) => c.type === "folder").sort(byName), ...children.filter((c) => c.type === "file").sort(byName)]
}

/**
 * Scan a project breadth first (shallow files first) up to `maxEntries`, skipping
 * ignored and generated folders (never files by extension; linked folders are listed, not walked). Unreadable folders are skipped.
 */
export async function scanDirectory(
  rootPath: string,
  options: { maxDepth?: number; maxEntries?: number } = {},
): Promise<{ entries: FileEntry[]; truncated: boolean }> {
  const maxDepth = options.maxDepth ?? 15
  const maxEntries = options.maxEntries ?? MAX_SCAN_ENTRIES
  const entries: FileEntry[] = []
  let truncated = false
  let level: Array<{ abs: string; rel: string }> = [{ abs: rootPath, rel: "" }]
  for (let depth = 0; level.length > 0 && depth <= maxDepth && !truncated; depth++) {
    const next: Array<{ abs: string; rel: string }> = []
    for (const dir of level) {
      let children: FolderChild[]
      try {
        children = await readFolder(dir.abs, { scan: true })
      } catch (error) {
        noteUnreadable(dir.abs, error)
        continue
      }
      for (const child of children) {
        if (child.type === "folder" && SCAN_SKIPPED_DIRS.has(child.name)) continue
        if (entries.length >= maxEntries) {
          truncated = true
          break
        }
        const rel = dir.rel ? `${dir.rel}/${child.name}` : child.name
        entries.push({ path: rel, type: child.type })
        if (child.type === "folder" && !child.link) next.push({ abs: join(dir.abs, child.name), rel })
      }
      if (truncated) break
    }
    level = next
  }
  return { entries, truncated }
}

/** Forget cached scans: one project path (or a file inside it), or all of them. */
export function invalidateFileList(changedPath?: string): void {
  if (!changedPath) {
    fileListCache.clear()
    scanGeneration += 1
    return
  }
  const hit = (key: string) => changedPath === key || changedPath.startsWith(key.endsWith("/") ? key : key + "/")
  for (const key of [...fileListCache.keys()]) if (hit(key)) fileListCache.delete(key)
  // A scan already running for that project started before the change: its result must not be cached.
  for (const key of scansInFlight.keys()) if (hit(key)) pathGeneration.set(key, (pathGeneration.get(key) ?? 0) + 1)
}

let invalidationHooked = false
/** An agent's Write/Edit and the end of any run drop the cached scans (first search installs this once). */
function hookInvalidation(): void {
  if (invalidationHooked) return
  invalidationHooked = true
  try {
    getRuntime().events.subscribe((event) => {
      if (event.channel === "file-changed") {
        const filePath = (event.payload as { filePath?: unknown } | null)?.filePath
        invalidateFileList(typeof filePath === "string" ? filePath : undefined)
      } else if (event.channel === RUN_STATUS_CHANGED_CHANNEL) {
        const status = (event.payload as { status?: string } | null)?.status
        if (status && status !== "accepted" && status !== "running") invalidateFileList()
      }
    })
  } catch {
    // No runtime (a unit test): the TTL alone bounds staleness.
    invalidationHooked = false
  }
}

/** Cached scan of a project: one scan at a time per path, valid for CACHE_TTL. */
export async function getEntryList(projectPath: string): Promise<ScanResult> {
  const cached = fileListCache.get(projectPath)
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached
  const running = scansInFlight.get(projectPath)
  if (running) return running
  const startedAt = { all: scanGeneration, path: pathGeneration.get(projectPath) ?? 0 }
  const scan = (async () => {
    const { entries, truncated } = await scanDirectory(projectPath)
    const result: ScanResult = { entries, truncated, timestamp: Date.now() }
    // Invalidated while scanning (an agent wrote a file): this result may miss it, so do not keep it.
    if (startedAt.all !== scanGeneration || startedAt.path !== (pathGeneration.get(projectPath) ?? 0)) return result
    // Evict the oldest entry when the cache is full
    if (fileListCache.size >= MAX_CACHE_ENTRIES && !fileListCache.has(projectPath)) {
      let oldest: string | null = null
      let oldestTime = Infinity
      for (const [key, val] of fileListCache) {
        if (val.timestamp < oldestTime) {
          oldestTime = val.timestamp
          oldest = key
        }
      }
      if (oldest) fileListCache.delete(oldest)
    }
    fileListCache.set(projectPath, result)
    return result
  })().finally(() => {
    scansInFlight.delete(projectPath)
    pathGeneration.delete(projectPath)
  })
  scansInFlight.set(projectPath, scan)
  return scan
}

type SearchResult = { id: string; label: string; path: string; repository: string; type: "file" | "folder" }

function toResult(entry: FileEntry): SearchResult {
  return {
    id: `${entry.type}:local:${entry.path}`,
    label: basename(entry.path),
    path: entry.path,
    repository: "local",
    type: entry.type,
  }
}

/**
 * Filter and rank entries (files and folders) by query. An empty query keeps the scan order
 * (shallow first) and sorts nothing; a query sorts only what matched.
 */
export function filterEntries(
  entries: FileEntry[],
  query: string,
  limit: number,
  typeFilter?: "file" | "folder",
): SearchResult[] {
  const cap = Math.min(limit, 5000)
  if (!query) {
    const out: SearchResult[] = []
    for (const entry of entries) {
      if (typeFilter && entry.type !== typeFilter) continue
      out.push(toResult(entry))
      if (out.length >= cap) break
    }
    return out
  }
  const queryLower = query.toLowerCase()
  const matched: Array<{ entry: FileEntry; name: string }> = []
  for (const entry of entries) {
    if (typeFilter && entry.type !== typeFilter) continue
    const name = basename(entry.path).toLowerCase()
    if (name.includes(queryLower) || entry.path.toLowerCase().includes(queryLower)) matched.push({ entry, name })
  }
  // Exact name > name starts with query (shorter first) > name contains query > alphabetical
  const rank = (name: string) => (name === queryLower ? 0 : name.startsWith(queryLower) ? 1 : name.includes(queryLower) ? 2 : 3)
  matched.sort((a, b) => {
    const ra = rank(a.name)
    const rb = rank(b.name)
    if (ra !== rb) return ra - rb
    if (ra === 1 && a.name.length !== b.name.length) return a.name.length - b.name.length
    return a.name.localeCompare(b.name)
  })
  return matched.slice(0, cap).map(({ entry }) => toResult(entry))
}

export const filesRouter = router({
  /**
   * Search files and folders in a local project directory
   */
  search: publicProcedure
    .input(
      z.object({
        projectPath: z.string(),
        query: z.string().default(""),
        limit: z.number().min(1).max(5000).default(50),
        typeFilter: z.enum(["file", "folder"]).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { projectPath, query, limit, typeFilter } = input

      if (!projectPath) {
        return []
      }
      assertDevicePath(ctx, projectPath)

      try {
        // Verify the path exists and is a directory
        const pathStat = await stat(projectPath)
        if (!pathStat.isDirectory()) {
          console.warn(`[files] Not a directory: ${projectPath}`)
          return []
        }

        hookInvalidation()
        // Cached scan (shared by concurrent callers), then filter and rank by query
        const { entries } = await getEntryList(projectPath)
        return filterEntries(entries, query, limit, typeFilter)
      } catch (error) {
        console.error(`[files] Error searching files:`, error)
        return []
      }
    }),

  /**
   * What the last search scan of a project saw, without scanning: `truncated` when
   * the project has more than MAX_SCAN_ENTRIES entries, so search results are partial.
   */
  scanInfo: publicProcedure
    .input(z.object({ projectPath: z.string() }))
    .query(({ ctx, input }) => {
      assertDevicePath(ctx, input.projectPath)
      const cached = fileListCache.get(input.projectPath)
      return cached
        ? { scanned: true as const, count: cached.entries.length, truncated: cached.truncated, at: cached.timestamp }
        : { scanned: false as const, count: 0, truncated: false, at: 0 }
    }),

  /**
   * One level of a project folder for the Files tab, folders first: a light readdir
   * (no recursion, no cache) so a project of hundreds of thousands of files lists
   * every top-level folder. `dir` is relative to `projectPath` ("" = the root).
   */
  listDir: publicProcedure
    .input(z.object({ projectPath: z.string().min(1), dir: z.string().default("") }))
    .query(async ({ ctx, input }) => {
      const { projectPath, dir } = input
      if (dir.includes("\0") || isAbsolute(dir) || dir.split("/").includes("..")) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid directory" })
      }
      assertDevicePath(ctx, projectPath)
      const target = dir ? join(projectPath, dir) : projectPath
      try {
        const children = await readFolder(target)
        const entries = children.slice(0, MAX_DIR_ENTRIES).map((child) => ({
          name: child.name,
          path: dir ? `${dir}/${child.name}` : child.name,
          type: child.type,
          ...(child.muted ? { muted: true as const } : {}),
          ...(child.link ? { link: true as const } : {}),
        }))
        return { entries, truncated: children.length > MAX_DIR_ENTRIES }
      } catch (error) {
        noteUnreadable(target, error)
        return { entries: [], truncated: false }
      }
    }),

  /**
   * Clear the file cache for a project (useful when files change)
   */
  clearCache: publicProcedure
    .input(z.object({ projectPath: z.string() }))
    .mutation(({ input }) => {
      fileListCache.delete(input.projectPath)
      return { success: true }
    }),

  /**
   * Read file contents from filesystem
   */
  readFile: publicProcedure
    .input(z.object({ filePath: z.string() }))
    .query(async ({ ctx, input }) => {
      const { filePath } = input
      assertDevicePath(ctx, filePath)

      try {
        const content = await readFile(filePath, "utf-8")
        return content
      } catch (error) {
        console.error(`[files] Error reading file ${filePath}:`, error)
        throw new Error(`Failed to read file: ${error instanceof Error ? error.message : "Unknown error"}`)
      }
    }),

  /**
   * Read a text file with size/binary validation
   * Returns structured result with error reasons
   */
  readTextFile: publicProcedure
    .input(z.object({ filePath: z.string() }))
    .query(async ({ ctx, input }) => {
      const { filePath } = input
      assertDevicePath(ctx, filePath)
      const MAX_SIZE = 2 * 1024 * 1024 // 2 MB

      try {
        const fileStat = await stat(filePath)

        if (fileStat.size > MAX_SIZE) {
          return { ok: false as const, reason: "too-large" as const, byteLength: fileStat.size }
        }

        const buffer = await readFile(filePath)

        // Check if binary by looking for null bytes in first 8KB
        const sample = buffer.subarray(0, 8192)
        if (sample.includes(0)) {
          return { ok: false as const, reason: "binary" as const, byteLength: fileStat.size }
        }

        const content = buffer.toString("utf-8")
        return { ok: true as const, content, byteLength: fileStat.size }
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Unknown error"
        if (msg.includes("ENOENT") || msg.includes("no such file")) {
          return { ok: false as const, reason: "not-found" as const, byteLength: 0 }
        }
        throw new Error(`Failed to read file: ${msg}`)
      }
    }),

  /**
   * Read a binary file as base64 (for images)
   */
  readBinaryFile: publicProcedure
    .input(z.object({ filePath: z.string() }))
    .query(async ({ ctx, input }) => {
      const { filePath } = input
      assertDevicePath(ctx, filePath)
      const MAX_SIZE = 20 * 1024 * 1024 // 20 MB

      try {
        const fileStat = await stat(filePath)

        if (fileStat.size > MAX_SIZE) {
          return { ok: false as const, reason: "too-large" as const, byteLength: fileStat.size }
        }

        const buffer = await readFile(filePath)
        const ext = extname(filePath).toLowerCase()

        // Determine MIME type
        const mimeMap: Record<string, string> = {
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".gif": "image/gif",
          ".svg": "image/svg+xml",
          ".webp": "image/webp",
          ".ico": "image/x-icon",
          ".bmp": "image/bmp",
        }
        const mimeType = mimeMap[ext] || "application/octet-stream"

        return {
          ok: true as const,
          data: buffer.toString("base64"),
          mimeType,
          byteLength: fileStat.size,
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Unknown error"
        if (msg.includes("ENOENT") || msg.includes("no such file")) {
          return { ok: false as const, reason: "not-found" as const, byteLength: 0 }
        }
        throw new Error(`Failed to read binary file: ${msg}`)
      }
    }),

  /**
   * Watch for file changes in a project directory
   * Emits events when files are modified
   */
  watchChanges: publicProcedure
    .input(z.object({ projectPath: z.string() }))
    .subscription(({ ctx, input }) => {
      assertDevicePath(ctx, input.projectPath)
      return observable<{ filename: string; eventType: string }>((emit) =>
        watchProject(input.projectPath, (filename, eventType) => emit.next({ filename, eventType })),
      )
    }),

  /**
   * Write pasted text to a file in the session's pasted directory
   * Used for large text pastes that shouldn't be embedded inline
   */
  writePastedText: publicProcedure
    .input(
      z.object({
        subChatId: z.string(),
        text: z.string(),
        filename: z.string().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const { subChatId, text, filename } = input
      if (!SUB_CHAT_ID_PATTERN.test(subChatId)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid subChatId" })
      }

      // Create pasted directory in session folder
      const sessionDir = join(getRuntime().host.paths.claudeSessions, subChatId)
      const pastedDir = join(sessionDir, "pasted")
      await mkdir(pastedDir, { recursive: true })

      // Generate filename with timestamp
      const finalFilename = filename || `pasted_${Date.now()}.txt`

      // Validate filename doesn't contain path separators or null bytes
      validateFileName(finalFilename)

      const filePath = join(pastedDir, finalFilename)

      // Ensure the resolved path stays within the pasted directory
      validatePathSafe(filePath, pastedDir)

      // Write file
      await writeFile(filePath, text, "utf-8")

      console.log(`[files] Wrote pasted text to ${filePath} (${text.length} bytes)`)

      return {
        filePath,
        filename: finalFilename,
        size: text.length,
      }
    }),

  /**
   * One chunk of a file sent from the owner's device into a project folder (Files tab: drop or «Загрузить»).
   * Chunks of one file share `uploadId` and arrive in order; the last one publishes the file (project-upload.ts).
   */
  uploadChunk: publicProcedure
    .input(
      z.object({
        projectPath: z.string().min(1),
        dir: z.string().max(4096).default(""),
        relativeDir: z.string().max(4096).optional(),
        name: z.string().min(1).max(255),
        uploadId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
        offset: z.number().int().min(0),
        size: z.number().int().min(0),
        base64: z.string().max(Math.ceil(PROJECT_UPLOAD_MAX_CHUNK_BYTES / 3) * 4 + 8).regex(/^[A-Za-z0-9+/]*={0,2}$/),
        onConflict: z.enum(["keepBoth", "replace", "skip"]).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertDevicePath(ctx, input.projectPath, { write: true })
      const { base64, ...rest } = input
      return writeProjectUploadChunk({ ...rest, data: Buffer.from(base64, "base64") })
    }),

  /** A partial upload that will not be finished (cancelled, failed): drop its temporary file. */
  uploadDiscard: publicProcedure
    .input(z.object({ projectPath: z.string().min(1), dir: z.string().max(4096).default(""), relativeDir: z.string().max(4096).optional(), uploadId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) }))
    .mutation(async ({ ctx, input }) => {
      assertDevicePath(ctx, input.projectPath, { write: true })
      await discardProjectUpload(input)
      return { success: true }
    }),

  /**
   * «Новый файл»: an empty file in a project folder. Fails when the name is taken. Same fences as upload and
   * rename: a plain name (no separators, no `.git`), the folder is real, and the new path stays inside it.
   */
  createFile: publicProcedure
    .input(z.object({ parentDir: z.string().min(1), name: z.string().min(1).max(255) }))
    .mutation(async ({ ctx, input }) => createProjectEntry(ctx, input.parentDir, input.name, "file")),

  /** «Новая папка»: a folder in a project folder (one level; fails when the name is taken). */
  createFolder: publicProcedure
    .input(z.object({ parentDir: z.string().min(1), name: z.string().min(1).max(255) }))
    .mutation(async ({ ctx, input }) => createProjectEntry(ctx, input.parentDir, input.name, "folder")),

  /**
   * Rename a file or folder
   */
  renameFile: publicProcedure
    .input(z.object({
      absolutePath: z.string(),
      newName: z.string().min(1),
    }))
    .mutation(async ({ ctx, input }) => {
      const { absolutePath, newName } = input

      validatePathSafe(absolutePath)
      validateFileName(newName)

      const dir = dirname(absolutePath)
      const newPath = join(dir, newName)

      // Ensure the new path stays in the same directory
      validatePathSafe(newPath, dir)
      assertDevicePath(ctx, absolutePath, { write: true })
      assertDevicePath(ctx, newPath, { write: true })

      await fsRename(absolutePath, newPath)
      return { success: true, newPath }
    }),

  /**
   * Delete a file or folder (move to trash)
   */
  deleteFile: publicProcedure
    .input(z.object({
      absolutePath: z.string(),
    }))
    .mutation(async ({ ctx, input }) => {
      validatePathSafe(input.absolutePath)
      assertDevicePath(ctx, input.absolutePath, { write: true })
      await getRuntime().native.trash(input.absolutePath)
      return { success: true }
    }),
})
