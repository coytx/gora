import { createHash, randomUUID } from "node:crypto"
import { constants, lstatSync, realpathSync, watch, type FSWatcher } from "node:fs"
import { lstat, open, readdir, realpath, rename, stat, unlink } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { SharedReplacement, SharedReplacementResult } from "./posix-commit"

export interface SharedRoot { id: string; path: string; writable: boolean }
export interface SharedFileRecord {
  id: string; rootId: string; relativePath: string; state: "present" | "missing"
  identity: string; size: number; sha256: string; version: string; statToken?: string
}
export interface SharedFileChange { before: SharedFileRecord | null; after: SharedFileRecord; kind: "added" | "changed" | "renamed" | "missing" }
export class SharedFileError extends Error {
  constructor(readonly code: "PATH_OUTSIDE_ROOT" | "FILE_CONFLICT" | "SOURCE_MISSING" | "READ_ONLY" | "UNSTABLE_SOURCE" | "FILE_TOO_LARGE", message: string) { super(message); this.name = "SharedFileError" }
}
// Both API and the Samba veto rules reserve these names. No secret/runtime
// directory may be introduced into the ordinary file tree later.
export function isOrdinarySharedPath(path: string): boolean {
  return path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !part.includes("\\") && !part.includes("\0") &&
    !/^(?:vault(?:-staging)?|backups?|secrets?|profile|data|runtime|\.ssh|\.gnupg|\.gora|\.env(?:\..*)?|\.gora-write-.*)$/i.test(part) &&
    !/\.(?:db(?:-(?:wal|shm|journal))?|sqlite(?:3)?(?:-(?:wal|shm|journal))?|sock|key|pem|p12|pfx)$/i.test(part))
}
/** True when `path` is the name a save keeps the old inode of the document at `of` under (`posix-commit.py`). */
function isRetainedCopy(path: string, of: string): boolean {
  if (!path.includes("Gora-conflict-")) return false
  const folder = of.lastIndexOf("/") + 1
  const kept = /^Gora-conflict-[0-9a-f]{32}--([^/]*)$/i.exec(path.slice(folder))
  if (!kept || path.slice(0, folder) !== of.slice(0, folder)) return false
  const name = Buffer.from(of.slice(folder))
  let end = Math.min(name.length, 120)
  while (end < name.length && (name[end]! & 0xc0) === 0x80) end--
  return kept[1] === name.toString("utf8", 0, end)
}
function inside(root: string, path: string): boolean { const rel = relative(root, path); return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) }
function conflict(): never { throw new SharedFileError("FILE_CONFLICT", "The file changed since it was read; reload and retain both edits") }
const absent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
// Files the server account may not read (e.g. root-owned 0700 artifacts that
// an agent left in a workspace) are skipped, never fatal for reconciliation.
const denied = (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
type Fingerprint = { identity: string; size: number; version: string; sha256: string; statToken: string }
async function fingerprint(path: string, cached?: SharedFileRecord): Promise<Fingerprint> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n) throw new SharedFileError("PATH_OUTSIDE_ROOT", "Only unlinked regular shared files are available")
    const statToken = `${before.dev}:${before.ino}:${before.ctimeNs}:${before.mtimeNs}:${before.size}`
    if (cached?.statToken === statToken) return { identity: `${before.dev}:${before.ino}:${before.birthtimeNs}`, size: Number(before.size), sha256: cached.sha256, version: cached.version, statToken }
    const hash = createHash("sha256")
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
    const after = await handle.stat({ bigint: true })
    if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size) throw new SharedFileError("UNSTABLE_SOURCE", "The source changed while being read")
    const sha256 = hash.digest("hex")
    return { identity: `${before.dev}:${before.ino}:${before.birthtimeNs}`, size: Number(before.size), sha256,
      version: createHash("sha256").update(`${statToken}:${sha256}`).digest("hex"), statToken }
  } finally { await handle.close() }
}

/** Two-level map (root id, then a string the records already own), so a pass builds no concatenated keys. */
class Keyed<V> {
  private readonly roots = new Map<string, Map<string, V>>()
  get(rootId: string, key: string): V | undefined { return this.roots.get(rootId)?.get(key) }
  set(rootId: string, key: string, value: V): void {
    let inner = this.roots.get(rootId)
    if (!inner) this.roots.set(rootId, inner = new Map())
    inner.set(key, value)
  }
  delete(rootId: string, key: string): void { this.roots.get(rootId)?.delete(key) }
}
type RecordBucket = SharedFileRecord | SharedFileRecord[]
const bucketSize = (bucket: RecordBucket | undefined): number => bucket === undefined ? 0 : Array.isArray(bucket) ? bucket.length : 1
function bucketAdd(map: Keyed<RecordBucket>, rootId: string, key: string, record: SharedFileRecord): void {
  const bucket = map.get(rootId, key)
  if (bucket === undefined) map.set(rootId, key, record)
  else if (Array.isArray(bucket)) bucket.push(record)
  else map.set(rootId, key, [bucket, record])
}
function bucketRemove(map: Keyed<RecordBucket>, rootId: string, key: string, record: SharedFileRecord): void {
  const bucket = map.get(rootId, key)
  if (bucket === undefined) return
  if (!Array.isArray(bucket)) { if (bucket === record) map.delete(rootId, key); return }
  const at = bucket.indexOf(record)
  if (at < 0) return
  bucket.splice(at, 1)
  if (bucket.length === 1) map.set(rootId, key, bucket[0]!)
  else if (bucket.length === 0) map.delete(rootId, key)
}

/**
 * Path-based ignore rules of the index. `"rootId/dir/sub"` is that directory (and everything under it);
 * `"**\/name/sub"` matches any directory whose path (relative to its root) is, or ends with, `name/sub`.
 */
export function createPathIgnore(patterns: readonly string[]) {
  const exact = new Set<string>(), suffixes: string[] = []
  for (const raw of patterns) {
    const pattern = raw.trim().replace(/\/+$/g, "")
    if (!pattern) continue
    if (pattern.startsWith("**/")) { const rest = pattern.slice(3); if (rest) suffixes.push(rest) }
    else exact.add(pattern)
  }
  const directory = (rootId: string, relativePath: string): boolean => {
    if (exact.size && exact.has(`${rootId}/${relativePath}`)) return true
    for (const suffix of suffixes) if (relativePath === suffix || relativePath.endsWith(`/${suffix}`)) return true
    return false
  }
  return {
    active: exact.size + suffixes.length > 0,
    /** This directory itself is ignored. */
    directory,
    /** Some directory above this file (or the file's own path as a directory) is ignored. */
    file(rootId: string, relativePath: string): boolean {
      for (let end = relativePath.lastIndexOf("/"); end > 0; end = relativePath.lastIndexOf("/", end - 1)) {
        if (directory(rootId, relativePath.slice(0, end))) return true
      }
      return false
    },
  }
}
/** A stable text for a rule set (the store re-purges its rows when it changes). */
export const pathIgnoreSignature = (names: readonly string[], patterns: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify([[...names].sort(), [...patterns].sort()])).digest("hex")

/** True when a file path lies below an ignored directory (by name or by path). */
export function isIgnoredIndexPath(rootId: string, relativePath: string, names: ReadonlySet<string>, ignore: ReturnType<typeof createPathIgnore>): boolean {
  if (names.size) {
    let start = 0
    for (let slash = relativePath.indexOf("/"); slash >= 0; slash = relativePath.indexOf("/", start)) {
      if (names.has(relativePath.slice(start, slash))) return true
      start = slash + 1
    }
  }
  return ignore.active && ignore.file(rootId, relativePath)
}
/** True when this directory, or one above it, is ignored. */
export function isIgnoredIndexDirectory(rootId: string, relativePath: string, names: ReadonlySet<string>, ignore: ReturnType<typeof createPathIgnore>): boolean {
  return isIgnoredIndexPath(rootId, `${relativePath}/x`, names, ignore)
}

export function createSharedFileIndex(options: {
  roots: SharedRoot[]; forbiddenRoots?: string[]; initialRecords?: SharedFileRecord[]
  onChange?: (changes: SharedFileChange[], records: SharedFileRecord[]) => void | Promise<void>
  /** Required for production Samba writes: fcntl locks cooperating with Samba.
   * Omit only for portable isolated tests or read-only/API-only roots. */
  commitReplacement?: (input: SharedReplacement) => Promise<void | SharedReplacementResult>
  maxReadBytes?: number
  /** Skip owned dependency/toolchain metadata during indexing; Finder still exposes the ordinary tree. */
  ignoredDirectoryNames?: string[]
  /** A file or directory the server cannot read was skipped; its previous record is kept unchanged. */
  onUnreadable?: (path: string, error: unknown) => void
  /** Concurrent stat/fingerprint operations per directory during a scan. */
  scanConcurrency?: number
  /** A scan listed this real directory (relative to its root), empty or not: the file manager's folder-name index. */
  onDirectory?: (rootId: string, relativePath: string) => void
  /**
   * Whole directories left out of the index (unlike `ignoredDirectoryNames`, matched by path, and meant for trees that
   * are huge or duplicated, e.g. a browser source checkout or agent worktrees). `"rootId/some/dir"` is that one
   * directory; `"**\/.claude/worktrees"` is any directory whose path ends so. Records already held under them are
   * dropped by the caller (the store), never turned into `missing` ones.
   */
  ignoredPaths?: string[]
  /** A directory with more entries than this is not listed (its records stay as they are). Default 100 000. */
  maxDirectoryEntries?: number
  /** Directories deeper than this are not entered. Default 64. */
  maxDepth?: number
  /**
   * Files one pass may observe. Past it the rest of the pass is skipped like an unreadable folder: records already
   * held stay unchanged, new files are not added until the budget allows. Default 2 500 000.
   */
  maxScannedFiles?: number
  /**
   * Records of vanished files held in memory, so that a later pass recognises a move. After a full pass the oldest
   * beyond this leave memory (their stored rows are not touched). Default: all of them.
   */
  maxMissingRecords?: number
  /** A bound above stopped a scan from looking at a path (called once per path per pass). */
  onLimit?: (info: { kind: "directory-entries" | "depth" | "scanned-files"; path: string }) => void
  /** The initial records array is handed over (not copied): the caller will not touch it again. */
  ownInitialRecords?: boolean
}) {
  const canonical = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  const roots = options.roots.map((root) => {
    if (!isAbsolute(root.path) || lstatSync(root.path).isSymbolicLink()) throw new SharedFileError("PATH_OUTSIDE_ROOT", "Shared roots must be real absolute directories")
    return { ...root, path: canonical(root.path) }
  })
  if (new Set(roots.map((root) => root.id)).size !== roots.length) throw new Error("Duplicate shared root id")
  for (const root of roots) {
    if (!isAbsolute(root.path) || !/^[a-z][a-z0-9-]{0,63}$/.test(root.id)) throw new Error("Invalid shared root")
    for (const forbidden of options.forbiddenRoots ?? []) if (inside(root.path, canonical(forbidden)) || inside(canonical(forbidden), root.path)) throw new Error("Shared root overlaps private storage")
    for (const other of roots) if (other !== root && (inside(root.path, other.path) || inside(other.path, root.path))) throw new Error("Shared roots overlap")
  }
  const ignoredDirectories = options.ignoredDirectoryNames ?? []
  const ignoreMatcher = createPathIgnore(options.ignoredPaths ?? [])
  const maxDirectoryEntries = Math.max(1, options.maxDirectoryEntries ?? 100_000)
  const maxDepth = Math.max(1, options.maxDepth ?? 64)
  const maxScannedFiles = Math.max(1, options.maxScannedFiles ?? 2_500_000)
  let records: SharedFileRecord[] = options.ownInitialRecords && options.initialRecords ? options.initialRecords : (options.initialRecords ?? []).map((record) => ({ ...record }))
  const maxMissingRecords = options.maxMissingRecords ?? Infinity
  // `chain` is held by whatever changes `records`: one-file reads and saves, scoped refreshes and the last step of a
  // full pass. Full passes queue among themselves, so a read or a save does not wait for a walk of the whole tree.
  let chain: Promise<unknown> = Promise.resolve()
  /** While a full pass walks: the ids and paths reads and saves changed meanwhile, newer than what the pass saw. */
  let touched: { ids: Set<string>; paths: Set<string> } | null = null
  const note = (record: SharedFileRecord) => { if (touched) { touched.ids.add(record.id); touched.paths.add(`${record.rootId}\0${record.relativePath}`) } }
  const serial = <T>(operation: () => Promise<T>): Promise<T> => { const next = chain.then(operation, operation); chain = next.catch(() => {}); return next }
  async function confined(root: SharedRoot, rel: string): Promise<string> {
    if (!isOrdinarySharedPath(rel)) throw new SharedFileError("PATH_OUTSIDE_ROOT", "Path is reserved or outside the ordinary share")
    const physicalRoot = await realpath(root.path)
    if (physicalRoot !== root.path) throw new SharedFileError("PATH_OUTSIDE_ROOT", "Shared roots cannot be symlinks")
    const candidate = join(root.path, rel)
    let parent = root.path
    for (const component of rel.split("/")) {
      parent = join(parent, component)
      if ((await lstat(parent)).isSymbolicLink()) throw new SharedFileError("PATH_OUTSIDE_ROOT", "Shared paths cannot be symlinks")
    }
    if (!inside(root.path, await realpath(candidate))) throw new SharedFileError("PATH_OUTSIDE_ROOT", "Path escapes the shared root")
    return candidate
  }
  /**
   * One reconciliation pass. With `scopes`, only those paths (a file, or a
   * folder and everything under it) are observed and only records under them
   * can become missing; identity matching still sees every record, so a move
   * between a scoped and an unscoped path stays a rename.
   *
   * Memory: a pass keeps the index tables below, each keyed by strings the
   * records already hold (no per-record key strings, no per-entry objects), and
   * reuses the record object of every file that did not change. Nothing is
   * copied per record, so the extra heap of a pass is a few pointers per record.
   */
  async function reconcileImpl(scopes?: ReadonlyArray<{ rootId: string; prefix: string }>): Promise<void> {
    // What this pass compares the disk with; `records` may move on while a full pass walks.
    const base = records
    const key = (rootId: string, value: string) => `${rootId}\0${value}`
    const yieldToLoop = () => new Promise<void>((done) => setImmediate(done))
    let work = 0
    // Scope test per record: a quick reject on the first path segment, then the ancestors.
    const scopePrefixes = new Map<string, Set<string>>(), scopeHeads = new Map<string, Set<string>>()
    for (const scope of scopes ?? []) {
      if (!scopePrefixes.has(scope.rootId)) { scopePrefixes.set(scope.rootId, new Set()); scopeHeads.set(scope.rootId, new Set()) }
      scopePrefixes.get(scope.rootId)!.add(scope.prefix)
      scopeHeads.get(scope.rootId)!.add(scope.prefix.split("/")[0]!)
    }
    const inScope = (record: SharedFileRecord): boolean => {
      if (!scopes) return true
      const prefixes = scopePrefixes.get(record.rootId)
      if (!prefixes) return false
      if (prefixes.has("")) return true
      const path = record.relativePath, slash = path.indexOf("/")
      if (!scopeHeads.get(record.rootId)!.has(slash < 0 ? path : path.slice(0, slash))) return false
      for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
        if (prefixes.has(path.slice(0, end))) return true
        if (end <= 0) break
      }
      return false
    }
    // Present records by path: what the scan compares a file with (an unchanged one costs a single lstat). A scoped
    // pass only observes paths inside its scope, so only those records are tabled.
    const presentByPath = new Keyed<SharedFileRecord>()
    const morePresentAtPath = new Keyed<SharedFileRecord[]>()
    for (const record of base) {
      if (++work % 512 === 0) await yieldToLoop()
      if (record.state !== "present" || (scopes && !inScope(record))) continue
      const first = presentByPath.get(record.rootId, record.relativePath)
      if (!first) presentByPath.set(record.rootId, record.relativePath, record)
      else {
        const more = morePresentAtPath.get(record.rootId, record.relativePath)
        if (more) more.push(record); else morePresentAtPath.set(record.rootId, record.relativePath, [record])
      }
    }
    type Scanned = Omit<SharedFileRecord, "id" | "state">
    // An unchanged file is scanned as its own previous record object (nothing allocated for it).
    const scanned: Array<Scanned | SharedFileRecord> = []
    // Paths that exist but could not be observed this pass (unreadable or
    // changing while read): their previous records are kept as they are.
    const skippedFiles = new Set<string>()
    const skippedDirectories = { keys: new Set<string>(), push({ rootId, prefix }: { rootId: string; prefix: string }) { this.keys.add(`${rootId}\0${prefix}`) } }
    const concurrency = Math.max(1, options.scanConcurrency ?? 32)
    let nextYield = work + 512
    let budgetReported = false
    for (const root of roots) {
      const rootScopes = scopes ? scopes.filter((scope) => scope.rootId === root.id) : null
      if (rootScopes && !rootScopes.length) continue
      if (await realpath(root.path) !== root.path) throw new SharedFileError("PATH_OUTSIDE_ROOT", "Shared roots cannot be symlinks")
      // The scan walks only real directories listed by readdir (symlinks are
      // skipped and each directory is re-checked before it is listed) and
      // opens files with O_NOFOLLOW, so no per-file realpath/lstat chain is
      // needed. An unchanged file costs one lstat; only changed files are hashed.
      async function observe(child: string): Promise<Scanned | SharedFileRecord | null> {
        const path = join(root.path, child), cached = presentByPath.get(root.id, child)
        try {
          if (cached?.statToken) {
            const current = await lstat(path, { bigint: true })
            if (current.nlink === 1n && `${current.dev}:${current.ino}:${current.ctimeNs}:${current.mtimeNs}:${current.size}` === cached.statToken) return cached
          }
          return { rootId: root.id, relativePath: child, ...await fingerprint(path, cached) }
        } catch (error) {
          if (absent(error) || (error as NodeJS.ErrnoException).code === "ELOOP") return null
          if (error instanceof SharedFileError && error.code === "PATH_OUTSIDE_ROOT") return null
          if (error instanceof SharedFileError && error.code === "UNSTABLE_SOURCE") { skippedFiles.add(key(root.id, child)); return null }
          if (denied(error)) { skippedFiles.add(key(root.id, child)); options.onUnreadable?.(path, error); return null }
          throw error
        }
      }
      const limited = (kind: "directory-entries" | "depth" | "scanned-files", path: string) => {
        if (kind === "scanned-files") { if (budgetReported) return; budgetReported = true }
        try { options.onLimit?.({ kind, path }) } catch { /* advisory */ }
      }
      async function scan(rel = "", depth = 0): Promise<void> {
        const directory = rel ? join(root.path, rel) : root.path
        if (depth > maxDepth) { skippedDirectories.push({ rootId: root.id, prefix: rel }); limited("depth", directory); return }
        if (scanned.length >= maxScannedFiles) { skippedDirectories.push({ rootId: root.id, prefix: rel }); limited("scanned-files", directory); return }
        let entries: import("node:fs").Dirent[]
        try {
          if (rel && !(await lstat(directory)).isDirectory()) return
          entries = await readdir(directory, { withFileTypes: true })
          if (rel) { try { options.onDirectory?.(root.id, rel) } catch { /* advisory */ } }
        } catch (error) {
          if (absent(error)) return
          if (denied(error)) { skippedDirectories.push({ rootId: root.id, prefix: rel }); options.onUnreadable?.(directory, error); return }
          throw error
        }
        if (entries.length > maxDirectoryEntries) { skippedDirectories.push({ rootId: root.id, prefix: rel }); limited("directory-entries", directory); return }
        // Files are observed in bounded concurrent batches; results keep readdir order.
        let batch: string[] = []
        const flush = async () => {
          for (let start = 0; start < batch.length; start += concurrency) {
            const slice = batch.slice(start, start + concurrency)
            for (const result of await Promise.all(slice.map(observe))) if (result) scanned.push(result)
            if ((work += slice.length) >= nextYield) { nextYield = work + 512; await yieldToLoop() }
          }
          batch = []
        }
        for (const entry of entries) {
          if (++work % 512 === 0) await yieldToLoop()
          const child = rel ? `${rel}/${entry.name}` : entry.name
          if (!isOrdinarySharedPath(child) || entry.isSymbolicLink() || (entry.isDirectory() && (ignoredDirectories.includes(entry.name) || ignoreMatcher.directory(root.id, child)))) continue
          if (entry.isFile()) {
            if (scanned.length + batch.length >= maxScannedFiles) { skippedFiles.add(key(root.id, child)); limited("scanned-files", directory); continue }
            batch.push(child)
          }
          else if (entry.isDirectory()) { await flush(); await scan(child, depth + 1) }
        }
        await flush()
      }
      /** A scoped path: every component a real directory (no symlink), the last one a file or a folder. */
      async function scanScope(prefix: string): Promise<void> {
        const parts = prefix.split("/")
        if (!isOrdinarySharedPath(prefix) || parts.some((part) => ignoredDirectories.includes(part))) return
        let current = root.path
        for (let i = 0; i < parts.length; i++) {
          current = join(current, parts[i]!)
          if (ignoreMatcher.directory(root.id, parts.slice(0, i + 1).join("/"))) return
          let info: import("node:fs").Stats
          try { info = await lstat(current) } catch (error) {
            if (absent(error)) return
            if (denied(error)) { skippedDirectories.push({ rootId: root.id, prefix }); options.onUnreadable?.(current, error); return }
            throw error
          }
          if (info.isSymbolicLink()) return
          if (i < parts.length - 1) { if (!info.isDirectory()) return; continue }
          if (info.isFile()) { const result = await observe(prefix); if (result) scanned.push(result) }
          else if (info.isDirectory()) await scan(prefix, parts.length)
        }
      }
      if (!rootScopes || rootScopes.some((scope) => scope.prefix === "")) await scan()
      else for (const scope of rootScopes) await scanScope(scope.prefix)
    }
    // A record is skipped when its file, or any directory above it (or the root), could not be observed.
    const skipped = (record: SharedFileRecord) => {
      if (skippedFiles.has(key(record.rootId, record.relativePath))) return true
      if (skippedDirectories.keys.size === 0) return false
      if (skippedDirectories.keys.has(key(record.rootId, ""))) return true
      for (let end = record.relativePath.lastIndexOf("/"); end > 0; end = record.relativePath.lastIndexOf("/", end - 1)) {
        if (skippedDirectories.keys.has(key(record.rootId, record.relativePath.slice(0, end)))) return true
      }
      return false
    }
    // Identity -> the one path it was seen at this pass (null: several paths).
    const scannedIdentities = new Keyed<string | null>()
    for (const file of scanned) {
      if (++work % 512 === 0) await yieldToLoop()
      const found = scannedIdentities.get(file.rootId, file.identity)
      if (found === undefined) scannedIdentities.set(file.rootId, file.identity, file.relativePath)
      else if (found !== null && found !== file.relativePath) scannedIdentities.set(file.rootId, file.identity, null)
    }
    // Identity -> records, only for identities this pass saw (a file is only ever looked up by its own identity).
    // A retained-handle replacement may have rebound an established ID to a new inode, so this is rebuilt every pass.
    const identities = new Keyed<RecordBucket>()
    for (const record of base) {
      if (++work % 512 === 0) await yieldToLoop()
      if (scannedIdentities.get(record.rootId, record.identity) !== undefined) bucketAdd(identities, record.rootId, record.identity, record)
    }
    // A replacement at the old path must not steal the ID of an inode
    // that was renamed elsewhere, even if that path is processed later.
    const eligibleAtPath = (record: SharedFileRecord, used: Set<string>): boolean => {
      if (record.state !== "present" || used.has(record.id)) return false
      const seenAt = scannedIdentities.get(record.rootId, record.identity)
      return !(seenAt !== undefined && (seenAt === null || (seenAt !== record.relativePath && !isRetainedCopy(seenAt, record.relativePath))))
    }
    const firstCandidateAtPath = (rootId: string, path: string, used: Set<string>): SharedFileRecord | undefined => {
      const first = presentByPath.get(rootId, path)
      if (!first) return undefined
      if (eligibleAtPath(first, used)) return first
      for (const record of morePresentAtPath.get(rootId, path) ?? []) if (eligibleAtPath(record, used)) return record
      return undefined
    }
    const used = new Set<string>(), next: SharedFileRecord[] = [], changes: SharedFileChange[] = []
    // Match established inode identities first, then same-path atomic replacements.
    for (const file of scanned) {
      if (++work % 512 === 0) await yieldToLoop()
      const identityMatches = identities.get(file.rootId, file.identity)
      let previous: SharedFileRecord | undefined
      if (bucketSize(identityMatches) === 1) previous = Array.isArray(identityMatches) ? identityMatches[0] : identityMatches
      // The old inode a save kept is not the document moved: its id stays at its path, also when the process died
      // before the index learnt of the new inode there.
      if (previous && isRetainedCopy(file.relativePath, previous.relativePath)) previous = undefined
      previous ??= firstCandidateAtPath(file.rootId, file.relativePath, used)
      if (previous) {
        used.add(previous.id)
        bucketRemove(identities, previous.rootId, previous.identity, previous)
      }
      // The file is its own previous record: nothing changed, nothing is allocated.
      if (previous === file) { next.push(previous); continue }
      const after: SharedFileRecord = { ...file, id: previous?.id ?? randomUUID(), state: "present" }
      next.push(after)
      if (!previous || previous.state === "missing" || previous.version !== after.version || previous.relativePath !== after.relativePath) changes.push({ before: previous ?? null, after, kind: !previous ? "added" : previous.relativePath !== after.relativePath ? "renamed" : "changed" })
    }
    // Newly vanished files go last: the missing records stay ordered oldest first.
    const vanished: SharedFileRecord[] = []
    for (const record of base) {
      if (++work % 512 === 0) await yieldToLoop()
      if (used.has(record.id)) continue
      if (!inScope(record)) { next.push(record); continue }
      if (record.state === "present" && skipped(record)) { next.push(record); continue }
      if (record.state === "missing") { next.push(record); continue }
      const after = { ...record, state: "missing" as const }; vanished.push(after); changes.push({ before: record, after, kind: "missing" })
    }
    for (const record of vanished) next.push(record)
    const apply = async () => {
      let result = next, applied = changes
      // Reads and saves ran while a full pass walked: keep what they recorded and add only what else the pass found.
      if (!scopes && touched?.ids.size) {
        const { ids, paths } = touched
        const newer = (record: SharedFileRecord) => ids.has(record.id) || paths.has(key(record.rootId, record.relativePath))
        applied = changes.filter((change) => !newer(change.after) && !(change.before && newer(change.before)))
        const found = new Map(applied.map((change) => [change.after.id, change.after] as const))
        const gone: SharedFileRecord[] = []
        result = []
        for (const record of records) {
          if (++work % 512 === 0) await yieldToLoop()
          const after = found.get(record.id)
          if (!after) { result.push(record); continue }
          found.delete(record.id)
          ;(after.state === "missing" ? gone : result).push(after)
        }
        for (const record of found.values()) result.push(record)
        for (const record of gone) result.push(record)
      }
      if (applied.length) await options.onChange?.(applied, result)
      if (scopes) for (const change of applied) { if (change.before) note(change.before); note(change.after) }
      records = scopes ? result : withoutOldMissing(result)
    }
    // A scoped pass already runs inside the chain.
    if (scopes) await apply()
    else await serial(apply)
  }
  function withoutOldMissing(list: SharedFileRecord[]): SharedFileRecord[] {
    let excess = -maxMissingRecords
    for (const record of list) if (record.state === "missing") excess++
    return excess > 0 ? list.filter((record) => record.state !== "missing" || excess-- <= 0) : list
  }
  let passes: Promise<unknown> = Promise.resolve()
  let queuedPass: Promise<void> | null = null
  /** A full pass that starts after this call; callers that arrive before it starts share it. */
  function fullPass(): Promise<void> {
    if (queuedPass) return queuedPass
    const run = async () => {
      queuedPass = null
      touched = { ids: new Set(), paths: new Set() }
      try { await reconcileImpl() } finally { touched = null }
    }
    const next = passes.then(run, run)
    passes = next.catch(() => {})
    return (queuedPass = next)
  }
  const copy = (list: SharedFileRecord[]) => list.map((record) => ({ ...record }))
  /** Bring one record up to date without walking the whole tree. False when the
   * record's path no longer holds its inode (an external rename or replacement):
   * only a full reconciliation keeps identity tracking exact then. */
  async function refreshOne(id: string): Promise<boolean> {
    const position = records.findIndex((record) => record.id === id && record.state === "present")
    const record = records[position], root = roots.find((root) => root.id === record?.rootId)
    if (!record || !root) return false
    let observed: Fingerprint
    try { observed = await fingerprint(await confined(root, record.relativePath), record) }
    catch { return false }
    if (observed.identity !== record.identity) return false
    if (observed.version === record.version) return true
    const after: SharedFileRecord = { ...record, ...observed }
    // Replaced in place (a copy of the whole array per file read is megabytes on a big index); undone if the save fails.
    records[position] = after
    note(after)
    try { await options.onChange?.([{ before: record, after, kind: "changed" }], records) }
    catch (error) { if (records[position] === after) records[position] = record; throw error }
    return true
  }
  const matchesPresent = (rootId: string, relativePath: string) => (record: SharedFileRecord) =>
    record.state === "present" && record.rootId === rootId && record.relativePath === relativePath
  async function source(id: string) {
    const record = records.find((record) => record.id === id)
    const root = roots.find((root) => root.id === record?.rootId)
    if (!record || !root || record.state !== "present") throw new SharedFileError("SOURCE_MISSING", "The source file is missing; its document and history remain available")
    try { return { record, root, path: await confined(root, record.relativePath) } } catch (error) { if (absent(error)) throw new SharedFileError("SOURCE_MISSING", "The shared source no longer exists"); throw error }
  }
  return {
    snapshot: () => records.map((record) => ({ ...record })),
    /** One record by id (a copy), without copying the index. */
    get: (id: string): SharedFileRecord | undefined => { const found = records.find((record) => record.id === id); return found ? { ...found } : undefined },
    /** The present record of a path (a copy), without copying the index. */
    getByPath: (rootId: string, relativePath: string): SharedFileRecord | undefined => { const found = records.find(matchesPresent(rootId, relativePath)); return found ? { ...found } : undefined },
    /** Records held (all states). */
    size: () => records.length,
    /** Up to `limit` records for which `accept` holds (copies), in index order; only those are copied. */
    page: (input: { limit: number; offset?: number; accept?: (record: SharedFileRecord) => boolean }): { records: SharedFileRecord[]; total: number; truncated: boolean } => {
      const out: SharedFileRecord[] = []
      let matched = 0
      for (const record of records) {
        if (input.accept && !input.accept(record)) continue
        if (matched++ >= (input.offset ?? 0) && out.length < input.limit) out.push({ ...record })
      }
      return { records: out, total: matched, truncated: matched > (input.offset ?? 0) + out.length }
    },
    /** Done when no pass, read or save is running or queued. */
    settled: async (): Promise<void> => { let seen: unknown[]; do { seen = [passes, chain]; await passes; await chain } while (seen[0] !== passes || seen[1] !== chain) },
    /** A full pass that returns nothing (no copy of the index). */
    reconcileQuiet: (): Promise<void> => fullPass(),
    /** Counts for the memory watchdog. */
    stats: () => ({ records: records.length }),
    reconcile: async () => { await fullPass(); return copy(records) },
    /**
     * Bring only these paths up to date (each a file, or a folder with
     * everything under it): what the file manager just changed. An empty
     * relative path means the whole root.
     */
    refresh: (paths: ReadonlyArray<{ rootId: string; relativePath: string }>) => serial(async () => {
      const wanted = [...new Map(paths.filter((path) => roots.some((root) => root.id === path.rootId))
        .map((path) => ({ rootId: path.rootId, prefix: path.relativePath.replace(/^\/+|\/+$/g, "") }))
        .map((scope) => [`${scope.rootId}\0${scope.prefix}`, scope] as const)).values()]
      // A path under another scoped folder is covered by it.
      const scopes = wanted.filter((scope) => !wanted.some((other) => other !== scope && other.rootId === scope.rootId &&
        (other.prefix === "" ? scope.prefix !== "" : scope.prefix.startsWith(`${other.prefix}/`))))
      if (scopes.length) await reconcileImpl(scopes)
    }),
    readVersion: async (id: string) => {
      const read = async () => {
        const current = await source(id); const before = await fingerprint(current.path)
        if (before.size > (options.maxReadBytes ?? 20 * 1024 * 1024)) throw new SharedFileError("FILE_TOO_LARGE", "Use the streaming asset endpoint for large shared files")
        const data = await import("node:fs/promises").then((fs) => fs.readFile(current.path))
        if (createHash("sha256").update(data).digest("hex") !== before.sha256 || (await fingerprint(current.path)).version !== before.version) conflict()
        return { record: { ...current.record }, version: before.version, data }
      }
      const quick = await serial(async () => await refreshOne(id) ? read() : null)
      if (quick) return quick
      // Waited for outside the chain: reads and saves of other files do not queue behind this pass.
      await fullPass()
      return serial(read)
    },
    writeIfVersion: (id: string, expectedVersion: string, content: Uint8Array | AsyncIterable<Uint8Array>) => serial(async () => {
      const current = await source(id)
      if (!current.root.writable) throw new SharedFileError("READ_ONLY", "Managed attachments are read-only through Finder")
      if ((await fingerprint(current.path)).version !== expectedVersion) conflict()
      const stage = join(dirname(current.path), `.gora-write-${randomUUID()}`)
      let handle: Awaited<ReturnType<typeof open>> | null = null
      try {
        handle = await open(stage, "wx", (await stat(current.path)).mode & 0o777)
        if (Symbol.asyncIterator in content) { for await (const chunk of content) await handle.writeFile(chunk) } else await handle.writeFile(content)
        await handle.sync(); await handle.close(); handle = null
        // Finder is an independent writer. Check again after every await in staging.
        await confined(current.root, current.record.relativePath)
        if ((await fingerprint(current.path)).version !== expectedVersion) conflict()
        const replacement = options.commitReplacement
          ? await options.commitReplacement({ root: current.root.path, relativePath: current.record.relativePath, stageName: basename(stage), expectedVersion })
          : await rename(stage, current.path)
        if (replacement?.retainedName) {
          // The document stays at its requested path/new inode. The retained
          // old inode is a distinct conflict source, not a document rename.
          const published = await fingerprint(current.path)
          records = records.map(record => { if (record.id !== id) return record; const rebound = { ...record, identity: published.identity }; note(rebound); return rebound })
        }
        // Only the document and its retained copy (same folder) changed: no full pass per save.
        const relativePath = current.record.relativePath
        const folder = relativePath.includes("/") ? relativePath.slice(0, relativePath.lastIndexOf("/")) : ""
        await reconcileImpl([
          { rootId: current.root.id, prefix: relativePath },
          ...(replacement?.retainedName ? [{ rootId: current.root.id, prefix: folder ? `${folder}/${replacement.retainedName}` : replacement.retainedName }] : []),
        ])
        return { ...records.find((record) => record.id === id)! }
      } finally { await handle?.close(); await unlink(stage).catch((error) => { if (!absent(error)) throw error }) }
    }),
    /**
     * Advisory root watches plus periodic full reconciliation. A pass over a
     * large tree is not free, so the next periodic pass waits at least
     * `idleFactor` times as long as the previous one took (bounded by
     * `maxIntervalMs`), and watcher bursts are debounced into one pass.
     */
    startWatching(options: { intervalMs?: number; maxIntervalMs?: number; idleFactor?: number; debounceMs?: number; initialReconcile?: boolean; onError: (error: unknown) => void
      /** Asked before every pass after the first; true postpones it by `deferMs` (memory pressure). */
      shouldDefer?: () => boolean; deferMs?: number }) {
      const intervalMs = options.intervalMs ?? 60_000, maxIntervalMs = Math.max(intervalMs, options.maxIntervalMs ?? 15 * 60_000)
      const idleFactor = options.idleFactor ?? 10, debounceMs = options.debounceMs ?? 2_000
      let stopped = false, running = false, lastDurationMs = 0, lastFinishedAt = 0
      let periodic: ReturnType<typeof setTimeout> | null = null, pending: ReturnType<typeof setTimeout> | null = null
      const cooldown = () => Math.min(maxIntervalMs, lastDurationMs * idleFactor)
      const schedulePeriodic = () => {
        if (stopped) return
        if (periodic) clearTimeout(periodic)
        periodic = setTimeout(() => { periodic = null; void rescan() }, Math.max(intervalMs, cooldown())); periodic.unref?.()
      }
      const rescan = async () => {
        if (stopped || running) return
        // Under memory pressure a pass waits: it is the biggest allocation the index makes.
        try {
          if (lastFinishedAt > 0 && options.shouldDefer?.()) {
            if (periodic) clearTimeout(periodic)
            periodic = setTimeout(() => { periodic = null; void rescan() }, options.deferMs ?? 5 * 60_000); periodic.unref?.()
            return
          }
        } catch { /* advisory */ }
        running = true; const started = Date.now()
        // A full pass: never hand the previous operation's result over as scopes.
        try { await fullPass() } catch (error) { options.onError(error) }
        finally { running = false; lastFinishedAt = Date.now(); lastDurationMs = lastFinishedAt - started; schedulePeriodic() }
      }
      // A watcher event triggers a pass after the debounce, but never sooner
      // than the cooldown after the previous pass (the periodic pass catches up).
      const requestRescan = () => {
        if (stopped || pending) return
        const wait = Math.max(debounceMs, lastFinishedAt + Math.min(cooldown(), intervalMs) - Date.now())
        pending = setTimeout(() => { pending = null; void rescan() }, wait); pending.unref?.()
      }
      const watchers: FSWatcher[] = []
      // Recursive fs.watch traverses dependency/toolchain trees before our
      // callback can filter them. Root watches are advisory; the periodic
      // reconciliation below still discovers every missed nested change.
      for (const root of roots) { try { const watcher = watch(root.path, { recursive: false }, (_event, filename) => { if (filename && String(filename).split(/[\\/]/).some(part => ignoredDirectories.includes(part))) return; requestRescan() }); watcher.on("error", options.onError); watchers.push(watcher) } catch (error) { options.onError(error) } }
      if (options.initialReconcile !== false) void rescan()
      else schedulePeriodic()
      return () => { stopped = true; if (periodic) clearTimeout(periodic); if (pending) clearTimeout(pending); watchers.forEach((watcher) => watcher.close()) }
    },
  }
}
export type SharedFileIndex = ReturnType<typeof createSharedFileIndex>
