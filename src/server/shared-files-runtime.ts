import Database from "better-sqlite3"
import { mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { createPathIgnore, createSharedFileIndex, isIgnoredIndexDirectory, isIgnoredIndexPath, pathIgnoreSignature, type SharedFileRecord, type SharedFileChange } from "./finder/shared-files"
import { registerMemoryProbe } from "./memory-probes"
import { getHeapStatistics } from "node:v8"
import type { NameCatalog, NameCatalogHit } from "./file-manager/core"
import { createPosixCommitter } from "./finder/posix-commit"
import { startCheckpointer } from "../main/lib/db/checkpointer"
import { applySharedFileUpdates, type MetadataUpdate } from "./finder/shared-files-metadata"

const recordSchema = z.object({
  id: z.string().uuid(), rootId: z.enum(["workspaces", "library"]), relativePath: z.string().min(1),
  state: z.enum(["present", "missing"]), identity: z.string(), size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/), version: z.string().regex(/^[0-9a-f]{64}$/), statToken: z.string().optional(),
}).strict()

/** Generated caches that are never user documents; skipped during indexing only. */
export const SHARED_FILES_IGNORED_DIRECTORIES = [
  ".git", "node_modules", ".toolchain", ".gradle",
  ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".angular", ".expo", ".dart_tool",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".venv", "DerivedData",
]

/**
 * Directories the index leaves out by path (the file manager still shows them): trees that are huge or only copies.
 * A browser source checkout was 1.1M of 3.75M records, and agent worktrees (a full copy of a project each) 700k; the
 * server held every record in memory, so a pass over them needed more heap than the process is allowed.
 * `GORA_SHARED_FILES_IGNORE_PATHS` (comma-separated, same syntax) adds to the list.
 */
export const SHARED_FILES_INDEX_IGNORED_PATHS = ["**/chromium-src", "**/.claude/worktrees", "**/.worktrees"]

/** Records of vanished files kept so that a file moved between two passes is recognised; the older ones are only weight. */
export const MISSING_RECORDS_KEPT = 20_000

/** Changes one transaction persists; a checkout or a rebuild changes tens of thousands of files in one pass. */
const PERSIST_BATCH = 1_000

export function sharedFilesIgnoredPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.GORA_SHARED_FILES_IGNORE_PATHS ?? "").split(",").map((part) => part.trim()).filter(Boolean)
  return [...SHARED_FILES_INDEX_IGNORED_PATHS, ...extra]
}

type IndexRow = {
  row_id: number
  id: string; root_id: string; relative_path: string; state: string; identity: string
  size: number; sha256: string; version: string; stat_token: string | null
}

/**
 * The index lives in its own SQLite file so a reconciliation pass persists
 * only the records that changed. (It was one JSON document rewritten and
 * fsynced in full on every change — 300 MB for ~560k files.) The legacy JSON
 * is imported once and left in place, untouched, for rollback.
 */
async function openIndexStore(directory: string, ignore: { names: readonly string[]; paths: readonly string[] }, purgeDelayMs: number | null = null) {
  const legacyPath = join(directory, "shared-files-index.json")
  const db = new Database(join(directory, "shared-files-index.db"))
  db.pragma("journal_mode = WAL")
  // NORMAL: no disk sync per commit on the server's only JS thread. WAL keeps the file consistent; a pass re-reads what a power cut lost.
  db.pragma("synchronous = NORMAL")
  // Copying the WAL into this file syncs the disk: on the server's only JS thread that was up to 9 s while the disk was busy.
  const checkpointer = startCheckpointer(db, { minPages: 10_000 })
  db.exec(`CREATE TABLE IF NOT EXISTS shared_files (
      id TEXT PRIMARY KEY, root_id TEXT NOT NULL, relative_path TEXT NOT NULL, state TEXT NOT NULL,
      identity TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, version TEXT NOT NULL, stat_token TEXT);
    CREATE TABLE IF NOT EXISTS shared_files_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
  // Before any statement on shared_files is prepared: its triggers name these tables.
  const names = openNameCatalog(db)
  const upsert = db.prepare(`INSERT INTO shared_files (id, root_id, relative_path, state, identity, size, sha256, version, stat_token)
    VALUES (@id, @rootId, @relativePath, @state, @identity, @size, @sha256, @version, @statToken)
    ON CONFLICT(id) DO UPDATE SET root_id = excluded.root_id, relative_path = excluded.relative_path, state = excluded.state,
      identity = excluded.identity, size = excluded.size, sha256 = excluded.sha256, version = excluded.version, stat_token = excluded.stat_token`)
  const write = db.transaction((records: SharedFileRecord[]) => {
    for (const record of records) upsert.run({ ...record, statToken: record.statToken ?? null })
  })
  const imported = db.prepare("SELECT value FROM shared_files_meta WHERE key = 'legacy_json_imported'").get()
  if (!imported) {
    let legacy: SharedFileRecord[] = []
    try { legacy = z.array(recordSchema).parse(JSON.parse(await readFile(legacyPath, "utf8"))) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { db.close(); throw new Error("Shared file index is invalid; preserve it before recovery") } }
    db.transaction(() => {
      write(legacy)
      db.prepare("INSERT INTO shared_files_meta (key, value) VALUES ('legacy_json_imported', ?)").run(
        JSON.stringify({ at: new Date().toISOString(), records: legacy.length}))
    })()
  }
  // Rows are streamed into the one array the index keeps: no intermediate array of row objects, and rows below an
  // ignored directory are not loaded (they are deleted from the file in the background, see `startPurge`).
  const matcher = createPathIgnore(ignore.paths)
  const nameSet = new Set(ignore.names)
  const records: SharedFileRecord[] = []
  let ignoredRows = 0, forgottenRows = 0
  let gone: Array<{ rowId: number; record: SharedFileRecord }> = []
  for (const row of db.prepare("SELECT rowid AS row_id, * FROM shared_files ORDER BY rowid").iterate() as IterableIterator<IndexRow>) {
    if (isIgnoredIndexPath(row.root_id, row.relative_path, nameSet, matcher)) { ignoredRows++; continue }
    const record: SharedFileRecord = {
      id: row.id, rootId: row.root_id, relativePath: row.relative_path, state: row.state as SharedFileRecord["state"],
      identity: row.identity, size: row.size, sha256: row.sha256, version: row.version,
      ...(row.stat_token === null ? {} : { statToken: row.stat_token }),
    }
    if (record.state === "present") { records.push(record); continue }
    gone.push({ rowId: row.row_id, record })
    if (gone.length >= MISSING_RECORDS_KEPT * 2) { forgottenRows += gone.length - MISSING_RECORDS_KEPT; gone = gone.slice(-MISSING_RECORDS_KEPT) }
  }
  if (gone.length > MISSING_RECORDS_KEPT) { forgottenRows += gone.length - MISSING_RECORDS_KEPT; gone = gone.slice(-MISSING_RECORDS_KEPT) }
  const forgetBelow = forgottenRows > 0 ? gone[0]!.rowId : 0
  for (const { record } of gone) records.push(record)
  names.start()
  const signature = pathIgnoreSignature(ignore.names, ignore.paths)
  // The purge is off unless asked for: even one delete ends in a commit that rewrites the name index, and on a slow disk that
  // commit alone held the server's only thread for 3-5 s. The rows are not loaded either way; the file just stays larger.
  const purge = purgeDelayMs === null ? { stop: () => {} } : startPurge(db, signature, purgeDelayMs,
    (rootId, relativePath) => isIgnoredIndexPath(rootId, relativePath, nameSet, matcher),
    (rootId, directory) => isIgnoredIndexDirectory(rootId, directory, nameSet, matcher), forgetBelow)
  return {
    records, ignoredRows, forgottenRows, catalog: names.catalog,
    write: (changed: SharedFileRecord[]) => { write(changed); names.noteDirectories(changed) },
    noteDirectory: names.noteDirectory,
    close: () => { purge.stop(); names.stop(); const stopped = checkpointer.stop(); db.close(); return stopped },
  }
}

/**
 * Deletes, in small transactions between turns of the event loop, the rows of files and folders that now lie below an
 * ignored directory (and old `missing` rows of such files). Each batch is its own commit and the position is kept in
 * the meta table, so a restart resumes; when the rules change (`signature`) it runs again from the start. The records
 * are never loaded (see the streaming load above), so this only shrinks the file.
 */
function startPurge(db: Database.Database, signature: string, delayMs: number, ignoredFile: (rootId: string, relativePath: string) => boolean, ignoredDirectory: (rootId: string, relativePath: string) => boolean, forgetBelow = 0) {
  const readMeta = db.prepare("SELECT value FROM shared_files_meta WHERE key = 'ignore_purge'")
  const writeMeta = db.prepare("INSERT INTO shared_files_meta (key, value) VALUES ('ignore_purge', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
  type Meta = { signature: string; files: number; dirs: number; done: boolean; deleted: number }
  let meta: Meta = (() => {
    try { const row = readMeta.get() as { value: string } | undefined; if (row) { const parsed = JSON.parse(row.value) as Meta; if (parsed.signature === signature && !(parsed.done && forgetBelow > 0)) return parsed } } catch { /* start over */ }
    return { signature, files: 0, dirs: 0, done: false, deleted: 0 }
  })()
  // A step is synchronous on the server's only JS thread, and a delete also updates the name index (trigram tables): on a
  // slow disk 400 of them took six seconds. So a step ends by the clock, and the pause after it grows with what the step
  // took: the purge never has more than about 2% of the thread. The rows are not loaded, so nothing waits for it to end.
  const BATCH = 500
  const MAX_DELETES = 400
  const STEP_MS = 15
  const PAUSE_MS = 250
  const PAUSE_FACTOR = 50
  const filesBatch = db.prepare("SELECT rowid, root_id, relative_path, state FROM shared_files WHERE rowid > ? ORDER BY rowid LIMIT ?")
  const dirsBatch = db.prepare("SELECT id AS rowid, root_id, relative_path FROM shared_dirs WHERE id > ? ORDER BY id LIMIT ?")
  const deleteFile = db.prepare("DELETE FROM shared_files WHERE rowid = ?")
  const deleteDir = db.prepare("DELETE FROM shared_dirs WHERE id = ?")
  /** Deletes up to MAX_DELETES matching rows; returns how many, and the last rowid it looked at. */
  const sweep = db.transaction((rows: Array<{ rowid: number; root_id: string; relative_path: string; state?: string }>, table: "files" | "dirs") => {
    const until = performance.now() + STEP_MS
    let removed = 0, last = rows[rows.length - 1]!.rowid
    for (const row of rows) {
      const hit = table === "files" ? (row.state === "missing" && row.rowid < forgetBelow) || ignoredFile(row.root_id, row.relative_path) : ignoredDirectory(row.root_id, row.relative_path)
      if (!hit) continue
      ;(table === "files" ? deleteFile : deleteDir).run(row.rowid)
      if (++removed >= MAX_DELETES || performance.now() > until) { last = row.rowid; break }
    }
    return { removed, last }
  })
  let stopped = false, timer: ReturnType<typeof setTimeout> | null = null
  const step = () => {
    timer = null
    if (stopped || meta.done) return
    const began = performance.now()
    try {
      const table = meta.files >= 0 ? "files" : "dirs"
      const rows = (table === "files" ? filesBatch : dirsBatch).all(table === "files" ? meta.files : meta.dirs, BATCH) as Array<{ rowid: number; root_id: string; relative_path: string; state?: string }>
      if (rows.length) {
        const { removed, last } = sweep(rows, table)
        meta = { ...meta, deleted: meta.deleted + removed, [table === "files" ? "files" : "dirs"]: last }
      } else if (table === "files") meta = { ...meta, files: -1 }
      else meta = { ...meta, done: true }
      writeMeta.run(JSON.stringify(meta))
      if (meta.done && meta.deleted > 0) console.warn(`[shared-files] dropped ${meta.deleted} index rows of ignored directories and long-gone files`)
    } catch (error) {
      console.warn(`[shared-files] ignored-directory purge paused: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!meta.done) { timer = setTimeout(step, Math.max(PAUSE_MS, (performance.now() - began) * PAUSE_FACTOR)); timer.unref?.() }
  }
  timer = setTimeout(step, delayMs)
  timer.unref?.()
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer) } }
}

/** SQL for the last path segment of `column` (rtrim drops everything after the last "/"). */
const basenameSql = (column: string) => `substr(${column}, length(rtrim(${column}, replace(${column}, '/', ''))) + 1)`

/**
 * The file manager's name search over the index (same SQLite file):
 * trigram FTS5 tables over the names of present files (kept by triggers on
 * `shared_files`, keyed by its rowid) and of the folders that hold them
 * (`shared_dirs`, filled as files are recorded and as scans list folders, so
 * empty folders are found too; a folder that disappeared is dropped when a
 * search finds it gone). Contentless tables: only the index is
 * stored, not the names again. An existing index is filled in the
 * background, in batches, after an upgrade; until then `ready()` is false and
 * the file manager walks the folders instead.
 */
function openNameCatalog(db: Database.Database) {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS shared_file_names USING fts5(name, content='', contentless_delete=1, tokenize='trigram');
    CREATE TABLE IF NOT EXISTS shared_dirs (id INTEGER PRIMARY KEY, root_id TEXT NOT NULL, relative_path TEXT NOT NULL, UNIQUE(root_id, relative_path));
    CREATE VIRTUAL TABLE IF NOT EXISTS shared_dir_names USING fts5(name, content='', contentless_delete=1, tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS shared_files_names_ai AFTER INSERT ON shared_files WHEN new.state = 'present' BEGIN
      INSERT OR REPLACE INTO shared_file_names(rowid, name) VALUES (new.rowid, ${basenameSql("new.relative_path")});
    END;
    CREATE TRIGGER IF NOT EXISTS shared_files_names_au AFTER UPDATE ON shared_files
      WHEN old.relative_path IS NOT new.relative_path OR old.state IS NOT new.state BEGIN
      DELETE FROM shared_file_names WHERE rowid = old.rowid;
      INSERT OR REPLACE INTO shared_file_names(rowid, name) SELECT new.rowid, ${basenameSql("new.relative_path")} WHERE new.state = 'present';
    END;
    CREATE TRIGGER IF NOT EXISTS shared_files_names_ad AFTER DELETE ON shared_files BEGIN
      DELETE FROM shared_file_names WHERE rowid = old.rowid;
    END;
    CREATE TRIGGER IF NOT EXISTS shared_dirs_names_ai AFTER INSERT ON shared_dirs BEGIN
      INSERT OR REPLACE INTO shared_dir_names(rowid, name) VALUES (new.id, ${basenameSql("new.relative_path")});
    END;
    CREATE TRIGGER IF NOT EXISTS shared_dirs_names_ad AFTER DELETE ON shared_dirs BEGIN
      DELETE FROM shared_dir_names WHERE rowid = old.id;
    END;`)
  const insertDir = db.prepare("INSERT OR IGNORE INTO shared_dirs (root_id, relative_path) VALUES (?, ?)")
  const deleteDir = db.prepare("DELETE FROM shared_dirs WHERE root_id = ? AND relative_path = ?")
  const fileName = db.prepare(`INSERT OR REPLACE INTO shared_file_names(rowid, name) VALUES (@rowid, ${basenameSql("@path")})`)
  const readMeta = db.prepare("SELECT value FROM shared_files_meta WHERE key = 'names_index'")
  const writeMeta = db.prepare("INSERT INTO shared_files_meta (key, value) VALUES ('names_index', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
  const filesQuery = db.prepare(`SELECT f.root_id AS rootId, f.relative_path AS relativePath FROM shared_file_names n JOIN shared_files f ON f.rowid = n.rowid
    WHERE shared_file_names MATCH @match AND f.state = 'present'
      AND (@rootId IS NULL OR f.root_id = @rootId)
      AND (@prefix IS NULL OR substr(f.relative_path, 1, @prefixLength) = @prefix)
      AND (@minSize IS NULL OR f.size >= @minSize) AND (@maxSize IS NULL OR f.size <= @maxSize)
    LIMIT @limit`)
  const dirsQuery = db.prepare(`SELECT d.root_id AS rootId, d.relative_path AS relativePath FROM shared_dir_names n JOIN shared_dirs d ON d.id = n.rowid
    WHERE shared_dir_names MATCH @match
      AND (@rootId IS NULL OR d.root_id = @rootId)
      AND (@prefix IS NULL OR substr(d.relative_path, 1, @prefixLength) = @prefix)
    LIMIT @limit`)
  const totalsQuery = db.prepare("SELECT root_id AS rootId, count(*) AS files, coalesce(sum(size), 0) AS bytes FROM shared_files WHERE state = 'present' GROUP BY root_id")

  const addAncestors = (rootId: string, relativePath: string, seen: Set<string>) => {
    for (let end = relativePath.lastIndexOf("/"); end > 0; end = relativePath.lastIndexOf("/", end - 1)) {
      const dir = relativePath.slice(0, end), key = `${rootId}\0${dir}`
      if (seen.has(key)) break
      seen.add(key)
      insertDir.run(rootId, dir)
    }
  }
  const noteDirectories = db.transaction((records: SharedFileRecord[]) => {
    const seen = new Set<string>()
    for (const record of records) if (record.state === "present") addAncestors(record.rootId, record.relativePath, seen)
  })

  let meta: { version: number; done: boolean; lastRowid: number } = (() => {
    try { const row = readMeta.get() as { value: string } | undefined; if (row) return JSON.parse(row.value) } catch { /* rebuild */ }
    return { version: 1, done: false, lastRowid: 0 }
  })()
  let stopped = false
  const batch = db.prepare("SELECT rowid, root_id, relative_path FROM shared_files WHERE rowid > ? AND state = 'present' ORDER BY rowid LIMIT 5000")
  const fill = db.transaction((rows: Array<{ rowid: number; root_id: string; relative_path: string }>) => {
    const seen = new Set<string>()
    for (const row of rows) { fileName.run({ rowid: row.rowid, path: row.relative_path }); addAncestors(row.root_id, row.relative_path, seen) }
  })
  const step = () => {
    if (stopped || meta.done) return
    try {
      const rows = batch.all(meta.lastRowid) as Array<{ rowid: number; root_id: string; relative_path: string }>
      if (rows.length) fill(rows)
      meta = rows.length ? { ...meta, lastRowid: rows[rows.length - 1]!.rowid } : { ...meta, done: true }
      writeMeta.run(JSON.stringify(meta))
    } catch (error) {
      console.warn(`[shared-files] name index build paused: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!meta.done) setImmediate(step)
  }

  let totals: { at: number; value: Array<{ rootId: string; files: number; bytes: number }> } | null = null
  const catalog: NameCatalog = {
    ready: () => meta.done,
    searchNames(input) {
      const match = `"${input.needle.replace(/"/g, "\"\"")}"`
      const prefix = input.prefix ? `${input.prefix.replace(/^\/+|\/+$/g, "")}/` : null
      const params = {
        match, rootId: input.rootId ?? null, prefix, prefixLength: prefix ? [...prefix].length : 0,
        minSize: input.minSize ?? null, maxSize: input.maxSize ?? null, limit: input.limit,
      }
      const hits: NameCatalogHit[] = []
      if (input.kind !== "file" && input.minSize === undefined && input.maxSize === undefined) {
        for (const row of dirsQuery.all({ match, rootId: params.rootId, prefix, prefixLength: params.prefixLength, limit: input.limit }) as Array<{ rootId: string; relativePath: string }>)
          hits.push({ ...row, kind: "dir" })
      }
      if (input.kind !== "dir") {
        for (const row of filesQuery.all(params) as Array<{ rootId: string; relativePath: string }>) hits.push({ ...row, kind: "file" })
      }
      return hits
    },
    forgetDirectory(rootId, relativePath) { try { deleteDir.run(rootId, relativePath) } catch { /* advisory */ } },
    totals() {
      if (!totals || Date.now() - totals.at > 5 * 60_000) totals = { at: Date.now(), value: totalsQuery.all() as Array<{ rootId: string; files: number; bytes: number }> }
      return totals.value.map((row) => ({ ...row }))
    },
  }
  // Folders listed by a scan arrive one by one; they are written in batches.
  let pendingDirs: Array<[string, string]> = []
  let flushScheduled = false
  const insertDirs = db.transaction((rows: Array<[string, string]>) => { for (const [rootId, dir] of rows) insertDir.run(rootId, dir) })
  const flushDirs = () => {
    flushScheduled = false
    const rows = pendingDirs
    pendingDirs = []
    if (!rows.length || stopped) return
    try { insertDirs(rows) } catch { /* advisory */ }
  }
  return {
    catalog,
    noteDirectories: (records: SharedFileRecord[]) => { try { noteDirectories(records) } catch { /* advisory */ } },
    noteDirectory: (rootId: string, relativePath: string) => {
      if (!relativePath) return
      pendingDirs.push([rootId, relativePath])
      if (pendingDirs.length >= 2000) flushDirs()
      else if (!flushScheduled) { flushScheduled = true; setImmediate(flushDirs) }
    },
    /** Write folders still waiting (tests, shutdown). */
    flushDirectories: flushDirs,
    /** Start (or resume) the background build once the store is fully open. */
    start: () => { if (!meta.done) setImmediate(step) },
    stop: () => { flushDirs(); stopped = true },
  }
}

/** Server-local metadata only. A removed source retains its original asset and
 * document identity; a rename updates the source path without rewriting notes. */
export async function startServerSharedFiles(options: {
  profileRoot: string; filesRoot: string; sqlite: Database.Database
  helperPath: string; watch?: boolean; onError?(error: unknown): void
  /** Wait before the background purge of rows below ignored directories starts. Default: no purge (GORA_SHARED_FILES_PURGE=1 turns it on, 30 s after start). */
  purgeDelayMs?: number
  log?: (message: string) => void
}) {
  const log = options.log ?? ((message: string) => console.warn(message))
  const roots = ["workspaces", "library"].map(id => ({ id, path: join(options.filesRoot, id), writable: true }))
  for (const root of roots) await mkdir(root.path, { recursive: true, mode: 0o770 })
  const directory = join(options.profileRoot, "data")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const ignoredNames = SHARED_FILES_IGNORED_DIRECTORIES, ignoredPaths = sharedFilesIgnoredPaths()
  const store = await openIndexStore(directory, { names: ignoredNames, paths: ignoredPaths }, options.purgeDelayMs ?? (process.env.GORA_SHARED_FILES_PURGE === "1" ? 30_000 : null))
  if (store.ignoredRows > 0) log(`[shared-files] ${store.ignoredRows} stored rows lie below ignored directories; not loaded, being dropped from the index file`)
  if (store.forgottenRows > 0) log(`[shared-files] ${store.forgottenRows} records of long-gone files are not loaded and are being dropped from the index file`)
  function persistBatch(changes: SharedFileChange[]) {
    const updates: MetadataUpdate[] = []
    for (const change of changes) {
      if (!change.before) continue
      const root = roots.find(root => root.id === change.before!.rootId)!
      const previous = join(root.path, change.before.relativePath)
      const next = join(root.path, change.after.relativePath)
      if (change.kind === "renamed") updates.push({ update: "rename", from: previous, to: next })
      if (change.kind === "changed" || change.kind === "missing") updates.push({ update: "status", path: next, status: change.kind === "missing" ? "missing" : "pending" })
    }
    applySharedFileUpdates(options.sqlite, updates)
    store.write(changes.map(change => change.after))
  }
  // In batches with the event loop in between. What a restart cuts off, the next pass finds again.
  async function persist(changes: SharedFileChange[]) {
    for (let start = 0; start < changes.length; start += PERSIST_BATCH) {
      if (start) await new Promise<void>(done => setImmediate(done))
      persistBatch(changes.slice(start, start + PERSIST_BATCH))
    }
  }
  // One warning per unreadable path per process; agents may leave root-owned
  // files (e.g. 0700 audit scripts) that the server account cannot open.
  const reported = new Set<string>()
  const limitReported = new Set<string>()
  const index = createSharedFileIndex({
    roots, initialRecords: store.records, ownInitialRecords: true,
    ignoredPaths,
    maxMissingRecords: MISSING_RECORDS_KEPT,
    maxScannedFiles: Number(process.env.GORA_SHARED_FILES_MAX_FILES) > 0 ? Number(process.env.GORA_SHARED_FILES_MAX_FILES) : undefined,
    maxDirectoryEntries: Number(process.env.GORA_SHARED_FILES_MAX_DIR_ENTRIES) > 0 ? Number(process.env.GORA_SHARED_FILES_MAX_DIR_ENTRIES) : undefined,
    onLimit: ({ kind, path }) => {
      if (limitReported.has(path) || limitReported.size >= 50) return
      limitReported.add(path)
      log(`[shared-files] ${path} not indexed this pass (${kind} bound); its records are kept unchanged. Add it to GORA_SHARED_FILES_IGNORE_PATHS if it should never be indexed`)
    },
    forbiddenRoots: [options.profileRoot, join(options.filesRoot, "vault"), join(options.filesRoot, "vault-staging")],
    ignoredDirectoryNames: SHARED_FILES_IGNORED_DIRECTORIES,
    commitReplacement: createPosixCommitter({ helperPath: options.helperPath }),
    onChange: persist,
    onDirectory: store.noteDirectory,
    onUnreadable: (path, error) => {
      if (reported.has(path) || reported.size >= 1000) return
      reported.add(path)
      log(`[shared-files] skipped unreadable ${path} (${(error as NodeJS.ErrnoException).code ?? "error"}); its index entry is kept unchanged`)
    },
  })
  const onError = options.onError ?? (() => {})
  let stop: () => void
  if (options.watch === false) {
    await index.reconcileQuiet()
    stop = () => {}
  } else {
    // The first pass over a large tree runs in the background: startup (and a
    // restart while clients wait) does not block on walking every file.
    // A periodic pass waits while the heap is above 55% of its limit: it is the biggest allocation the index makes.
    stop = index.startWatching({ initialReconcile: true, onError, shouldDefer: () => { const heap = getHeapStatistics(); return heap.used_heap_size > heap.heap_size_limit * 0.55 } })
  }
  const dropProbe = registerMemoryProbe("shared-files index records", () => index.size())
  return {
    index, catalog: store.catalog,
    stop: () => { dropProbe(); stop(); void store.close() },
    /** No watcher and no periodic pass any more; `index.settled()` says when the running one is done. */
    stopWatching: () => stop(),
  }
}
