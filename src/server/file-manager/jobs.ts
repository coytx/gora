/**
 * Background work of the file manager: zip archives (compress / extract) with
 * progress and cancel, and folder sizes (`du`).
 *
 * Extraction is zip-slip safe: every entry name goes through `safeEntryPath`
 * and `validateName` (no absolute paths, no `..`, no reserved names), entries
 * are written only into a fresh `.gora-extract-*` folder that this code
 * creates (it never creates symbolic links, so nothing can point a later
 * entry elsewhere), and the folder is published into place at the end. It is
 * zip-bomb safe: the declared total and the entry count are capped before
 * anything is written, the ratio of unpacked to packed size is checked, and
 * each entry stream stops as soon as it produces more than it declared.
 *
 * Jobs live in memory: a restart forgets them (a half-written archive or
 * folder is a `.gora-*` staging name that listings never show).
 *
 * A restricted device's jobs carry its path scope (`mayRead` / `mayWrite`,
 * src/main/lib/device-file-scope.ts): compress leaves out every entry the
 * device may not read (`.git` internals, keys, `.env`, databases, …), extract
 * drops every entry it may not write at its final place, and refuses the
 * archive when the folder it would publish is itself closed.
 */
import { randomUUID } from "node:crypto"
import { createReadStream, createWriteStream, type Dirent } from "node:fs"
import { constants } from "node:fs"
import { access, lstat, mkdir, readdir, rename, rm, statfs, utimes } from "node:fs/promises"
import { basename, extname, join } from "node:path"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { FileManagerError, validateName, type FileEntry, type FileManager } from "./core"
import { createZipWriter, openZipEntry, readZipDirectory, safeEntryPath, ZipFormatError } from "./zip"
import { tm } from "../../main/lib/i18n"
import { jobsCall, jobsOn } from "../../main/lib/native/jobs"

export type FileJobKind = "compress" | "extract"
export type FileJobState = "running" | "done" | "failed" | "cancelled"

export interface FileJob {
  id: string
  kind: FileJobKind
  state: FileJobState
  /** What the job works on, for the jobs panel («Архив.zip», «Фото.zip»). */
  title: string
  /** Bytes processed / expected. */
  done: number
  total: number
  /** Files written (extract) or added (compress). */
  files: number
  /** Entries left out: unsafe names, links, encrypted or unsupported entries. */
  skipped: number
  result: FileEntry | null
  error: string | null
  /** Drive paths the job reads (the items to zip, the archive to unpack). */
  sources: string[]
  /** Drive folder the job writes into. */
  target: string
  startedAt: number
  finishedAt: number | null
}

export interface FolderSize {
  path: string
  state: "running" | "done" | "failed"
  size: number
  files: number
  dirs: number
  startedAt: number
  finishedAt: number | null
  error: string | null
}

export interface FileJobsOptions {
  /** Most bytes one extraction may write (default 50 GiB; also never more than the free space minus 1 GiB). */
  maxExtractBytes?: number
  /** Most entries in an archive (default 100 000). */
  maxEntries?: number
  /** Unpacked/packed above this (with more than `bombMinBytes` unpacked) is refused as a zip bomb (default 200). */
  maxRatio?: number
  bombMinBytes?: number
  /** Free bytes on the drive (tests). */
  freeBytes?: (abs: string) => Promise<number>
}

/** A restricted caller's path scope for a job; absent = the caller is not confined. */
export interface FileJobAccess {
  /** True when the caller may read the real path `abs` (compress). */
  mayRead?: (abs: string) => boolean
  /** True when the caller may write at the real path `abs` (extract, judged at the entry's final place). */
  mayWrite?: (abs: string) => boolean
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve))
const message = (error: unknown) =>
  error instanceof FileManagerError || error instanceof ZipFormatError ? error.message
    : (error as NodeJS.ErrnoException).code === "ENOSPC" ? tm("srvFiles.jobs.noSpace")
      : (error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "EPERM" ? tm("srvFiles.jobs.noPermission")
        : tm("srvFiles.jobs.operationFailed")

async function freeSpace(abs: string): Promise<number> {
  const info = await statfs(abs)
  return Number(info.bavail) * Number(info.bsize)
}

export function createFileJobs(fm: FileManager, options: FileJobsOptions = {}) {
  const jobs = new Map<string, FileJob & { abort: AbortController }>()
  const maxEntries = options.maxEntries ?? 100_000
  const maxRatio = options.maxRatio ?? 200
  const bombMinBytes = options.bombMinBytes ?? 1024 * 1024 * 1024
  const free = options.freeBytes ?? freeSpace

  const view = (job: FileJob & { abort: AbortController }): FileJob => {
    const { abort: _abort, ...rest } = job
    return { ...rest, sources: [...rest.sources], result: rest.result ? { ...rest.result } : null }
  }
  function start(kind: FileJobKind, title: string, where: { sources: string[]; target: string }, run: (job: FileJob, signal: AbortSignal) => Promise<FileEntry>): FileJob {
    const job: FileJob & { abort: AbortController } = { id: randomUUID(), kind, state: "running", title, done: 0, total: 0, files: 0, skipped: 0, result: null, error: null, sources: [...where.sources], target: where.target, startedAt: Date.now(), finishedAt: null, abort: new AbortController() }
    jobs.set(job.id, job)
    // Finished jobs are kept for the panel; only the latest 50.
    const finished = [...jobs.values()].filter((j) => j.state !== "running")
    for (const old of finished.slice(0, Math.max(0, finished.length - 50))) jobs.delete(old.id)
    void (async () => {
      try {
        job.result = await run(job, job.abort.signal)
        job.state = "done"
      } catch (error) {
        job.state = job.abort.signal.aborted ? "cancelled" : "failed"
        job.error = job.abort.signal.aborted ? null : message(error)
      } finally { job.finishedAt = Date.now() }
    })()
    return view(job)
  }

  const counter = (job: FileJob, signal: AbortSignal) => new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (signal.aborted) { done(new Error("cancelled")); return }
      job.done += chunk.length
      done(null, chunk)
    },
  })

  // -------------------------------------------------------------- compress

  async function collect(job: FileJob, paths: string[], mayRead?: (abs: string) => boolean) {
    const items: Array<{ abs: string; name: string; kind: "dir" | "file"; size: number; mtimeMs: number; mode: number }> = []
    const tops = new Set<string>()
    let total = 0
    for (const path of paths) {
      const located = await fm.locate(path)
      let top = basename(located.abs)
      // Two selected items with the same name (from different folders) get numbered.
      for (let n = 2; tops.has(top); n++) top = `${basename(located.abs, extname(located.abs))} (${n})${extname(located.abs)}`
      tops.add(top)
      const walk = async (abs: string, name: string): Promise<void> => {
        if (items.length >= maxEntries) throw new FileManagerError("TOO_LARGE", tm("srvFiles.jobs.tooManyForArchive"))
        const info = await lstat(abs)
        if (info.isSymbolicLink()) return
        // Outside a restricted caller's scope (or sensitive there): left out, folder and all.
        if (mayRead && !mayRead(abs)) { job.skipped++; return }
        if (info.isFile()) {
          // An unreadable file is left out (counted) rather than breaking the archive halfway.
          if (!(await access(abs, constants.R_OK).then(() => true, () => false))) { job.skipped++; return }
          items.push({ abs, name, kind: "file", size: info.size, mtimeMs: info.mtimeMs, mode: info.mode & 0o777 }); total += info.size; return
        }
        if (!info.isDirectory()) return
        items.push({ abs, name, kind: "dir", size: 0, mtimeMs: info.mtimeMs, mode: info.mode & 0o777 })
        const dirents = await readdir(abs, { withFileTypes: true }).catch(() => [] as Dirent[])
        if (items.length % 500 === 0) await yieldToLoop()
        for (const dirent of dirents) {
          // Staging names and reserved names (secrets, databases, keys) never go into an archive.
          if (dirent.isSymbolicLink() || !fm.isVisibleName(dirent.name, true)) continue
          await walk(join(abs, dirent.name), `${name}/${dirent.name}`)
        }
      }
      await walk(located.abs, top)
    }
    return { items, total }
  }

  // -------------------------------------------------------------- extract

  async function extractInto(job: FileJob, signal: AbortSignal, archiveAbs: string, stage: string): Promise<void> {
    const entries = await readZipDirectory(archiveAbs, { maxEntries })
    const archiveSize = (await lstat(archiveAbs)).size
    const declared = entries.reduce((sum, entry) => sum + (entry.directory ? 0 : entry.size), 0)
    const limit = Math.min(options.maxExtractBytes ?? 50 * 1024 ** 3, (await free(stage)) - 1024 ** 3)
    if (declared > limit) throw new FileManagerError("TOO_LARGE", tm("srvFiles.jobs.wontFit"))
    if (declared > bombMinBytes && declared / Math.max(1, archiveSize) > maxRatio) throw new FileManagerError("TOO_LARGE", tm("srvFiles.jobs.suspiciousRatio"))
    job.total = declared
    const made = new Set<string>([""])
    const ensureDir = async (parts: string[]) => {
      let rel = ""
      for (const part of parts) {
        rel = rel ? `${rel}/${part}` : part
        if (made.has(rel)) continue
        // Only folders this job created exist under the stage: no link can redirect the path.
        await mkdir(join(stage, rel), { mode: 0o755 }).catch((error) => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error })
        if (!(await lstat(join(stage, rel))).isDirectory()) throw new Error("not a directory")
        made.add(rel)
      }
    }
    let processed = 0
    for (const entry of entries) {
      signal.throwIfAborted()
      if (++processed % 200 === 0) await yieldToLoop()
      const parts = safeEntryPath(entry.name)
      let names: string[] | null = null
      if (parts) { try { names = parts.map(validateName) } catch { names = null } }
      if (!names || entry.symlink || (!entry.directory && (entry.encrypted || (entry.method !== 0 && entry.method !== 8)))) { job.skipped++; continue }
      try {
        if (entry.directory) { await ensureDir(names); continue }
        await ensureDir(names.slice(0, -1))
        const rel = names.join("/")
        if (made.has(rel)) { job.skipped++; continue }
        const target = join(stage, rel)
        const mode = entry.mode !== null && entry.mode & 0o100 ? 0o755 : 0o644
        // "wx": a second entry with the same name never overwrites the first.
        await pipeline(await openZipEntry(archiveAbs, entry), counter(job, signal), createWriteStream(target, { flags: "wx", mode }), { signal })
        await utimes(target, new Date(), new Date(entry.mtimeMs)).catch(() => {})
        made.add(rel)
        job.files++
      } catch (error) {
        if (signal.aborted) throw error
        if (error instanceof ZipFormatError) throw error
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOSPC") throw error
        job.skipped++
      }
    }
  }

  /** Files under a staged entry (1 for a file), for the counters when it is dropped. */
  async function countStaged(abs: string): Promise<number> {
    const info = await lstat(abs).catch(() => null)
    if (!info?.isDirectory()) return 1
    let files = 0
    for (const dirent of await readdir(abs, { withFileTypes: true }).catch(() => [] as Dirent[])) {
      files += dirent.isDirectory() ? await countStaged(join(abs, dirent.name)) : 1
    }
    return files
  }

  /**
   * Removes from the staged folder `stageDir` every entry whose final path
   * (under `finalDir`) the caller may not write, counting it as skipped.
   */
  async function pruneStaged(job: FileJob, stageDir: string, finalDir: string, mayWrite: (abs: string) => boolean): Promise<void> {
    for (const dirent of await readdir(stageDir, { withFileTypes: true })) {
      const staged = join(stageDir, dirent.name)
      const final = join(finalDir, dirent.name)
      if (!mayWrite(final)) {
        const files = await countStaged(staged)
        await rm(staged, { recursive: true, force: true })
        job.files = Math.max(0, job.files - files)
        job.skipped += Math.max(1, files)
        continue
      }
      if (dirent.isDirectory()) await pruneStaged(job, staged, final, mayWrite)
    }
  }

  // -------------------------------------------------------------- the same in gora-core

  /**
   * Compress or extract as one step of the sidecar; null when TypeScript has to do it. It publishes by itself, so the
   * drive is told here. A refusal comes back as the same message TypeScript would give.
   */
  async function native(method: "jobs.compress" | "jobs.extract", job: FileJob, signal: AbortSignal, input: Record<string, unknown>): Promise<FileEntry | null> {
    if (!jobsOn(method)) return null
    const counted = (event: unknown) => {
      const { done, total, files, skipped } = event as Pick<FileJob, "done" | "total" | "files" | "skipped">
      Object.assign(job, { done, total, files, skipped })
    }
    try {
      const reply = await jobsCall<Pick<FileJob, "done" | "total" | "files" | "skipped"> & { entry: FileEntry }>(method,
        { filesRoot: fm.filesRoot, archiveName: tm("srvFiles.archiveName"), maxEntries, ...input },
        { signal, onProgress: counted })
      counted(reply.value)
      fm.notifyChanged(reply.value.entry.path)
      return reply.value.entry
    } catch (error) {
      const failed = error as { code?: string; message: string }
      // never started: no binary, or a sidecar without the method
      if (failed.code === "UNAVAILABLE" || failed.code === "NO_METHOD") return null
      let refusal: { key: string; params: Record<string, string> } | null = null
      try { refusal = JSON.parse(failed.message) } catch { /* not a refusal */ }
      if (refusal?.key) throw new FileManagerError("CONFLICT", tm(refusal.key as Parameters<typeof tm>[0], refusal.params))
      throw error
    }
  }

  async function measureNative(record: FolderSize, abs: string): Promise<boolean> {
    if (!jobsOn("jobs.du")) return false
    try {
      const reply = await jobsCall<Pick<FolderSize, "size" | "files" | "dirs">>("jobs.du", { path: abs },
        { onProgress: (event) => { const { size, files, dirs } = event as unknown as FolderSize; Object.assign(record, { size, files, dirs }) } })
      Object.assign(record, { size: reply.value.size, files: reply.value.files, dirs: reply.value.dirs, state: "done", finishedAt: Date.now() })
      return true
    } catch {
      Object.assign(record, { size: 0, files: 0, dirs: 0 })
      return false
    }
  }

  // -------------------------------------------------------------- du

  const sizes = new Map<string, FolderSize>()
  async function measure(record: FolderSize, abs: string) {
    let count = 0
    const walk = async (dir: string): Promise<void> => {
      for (const dirent of await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[])) {
        if (++count % 1000 === 0) await yieldToLoop()
        if (dirent.isSymbolicLink()) continue
        const child = join(dir, dirent.name)
        if (dirent.isDirectory()) { record.dirs++; await walk(child) }
        else if (dirent.isFile()) { record.files++; record.size += (await lstat(child).catch(() => null))?.size ?? 0 }
      }
    }
    try { await walk(abs); record.state = "done" } catch { record.state = "failed"; record.error = tm("srvFiles.jobs.sizeFailed") }
    finally { record.finishedAt = Date.now() }
  }

  return {
    /** Zip `paths` into `dir` (default: the folder of the first item) as `name` (default «<имя>.zip» or «Архив.zip»), numbered on conflict. */
    async compress(input: { paths: string[]; dir?: string; name?: string }, access: FileJobAccess = {}): Promise<FileJob> {
      if (!input.paths.length) throw new FileManagerError("NOT_FOUND", tm("srvFiles.jobs.nothingToArchive"))
      const first = await fm.locate(input.paths[0]!)
      const dir = input.dir ?? first.path.split("/").slice(0, -1).join("/")
      if (!dir.includes("/") && !dir) throw new FileManagerError("OUTSIDE_ROOT", tm("srvFiles.jobs.pickArchiveFolder"))
      const fallback = input.paths.length === 1 ? `${first.kind === "dir" ? basename(first.abs) : basename(first.abs, extname(first.abs)) || basename(first.abs)}.zip` : `${tm("srvFiles.archiveName")}.zip`
      let name = validateName(input.name?.trim() || fallback)
      if (!/\.zip$/i.test(name)) name = validateName(`${name}.zip`)
      return start("compress", name, { sources: input.paths, target: dir }, async (job, signal) => {
        // a restricted device's scope is judged entry by entry: only here
        const done = access.mayRead ? null : await native("jobs.compress", job, signal, { paths: input.paths, dir, name })
        if (done) return done
        const { items, total } = await collect(job, input.paths, access.mayRead)
        job.total = total
        return fm.publishFile(dir, name, async (stage) => {
          const out = createWriteStream(stage, { flags: "wx", mode: 0o644 })
          const zip = createZipWriter(out, { signal, level: 6 })
          try {
            for (const item of items) {
              signal.throwIfAborted()
              if (item.kind === "dir") { await zip.addDirectory(item.name, { mtimeMs: item.mtimeMs }); continue }
              const read = createReadStream(item.abs)
              const source = counter(job, signal)
              read.once("error", (error) => source.destroy(error))
              read.pipe(source)
              await zip.addFile(item.name, source, { size: item.size, mtimeMs: item.mtimeMs, mode: item.mode })
              job.files++
            }
            await zip.finish()
          } catch (error) {
            // Wait for the file to be closed (it may still be opening) so the stage can be removed.
            if (!out.closed) await new Promise<void>((resolve) => { out.once("close", () => resolve()); out.destroy() })
            throw error
          }
        })
      })
    },

    /**
     * Unpack a .zip into `dir` (default: the archive's folder). An archive
     * with one top folder becomes that folder; otherwise a folder named like
     * the archive. Names are numbered on conflict; nothing is overwritten.
     * With `access.mayWrite`, entries the caller may not write at their final
     * place are dropped before publishing, and a closed published folder
     * (e.g. a top folder `.git`, or `.claude` without settings in full)
     * fails the job.
     */
    async extract(input: { path: string; dir?: string }, access: FileJobAccess = {}): Promise<FileJob> {
      const archive = await fm.locate(input.path)
      if (archive.kind !== "file") throw new FileManagerError("NOT_A_FILE", tm("srvFiles.jobs.notArchive"))
      if (!/\.zip$/i.test(archive.abs)) throw new FileManagerError("NOT_A_FILE", tm("srvFiles.jobs.zipOnly"))
      const dir = input.dir ?? archive.path.split("/").slice(0, -1).join("/")
      const target = await fm.locate(dir)
      if (target.kind !== "dir") throw new FileManagerError("NOT_A_DIRECTORY", tm("srvFiles.notFolder"))
      const dirAbs = target.abs
      return start("extract", basename(archive.abs), { sources: [archive.path], target: dir }, async (job, signal) => {
        const done = access.mayWrite || options.freeBytes ? null : await native("jobs.extract", job, signal, {
          path: archive.path, dir, maxExtractBytes: options.maxExtractBytes, maxRatio, bombMinBytes,
        })
        if (done) return done
        const stage = join(dirAbs, `.gora-extract-${randomUUID()}`)
        await mkdir(stage, { mode: 0o755 })
        try {
          await extractInto(job, signal, archive.abs, stage)
          const top = await readdir(stage)
          const single = top.length === 1 && (await lstat(join(stage, top[0]!))).isDirectory()
          const published = single ? top[0]! : basename(archive.abs, extname(archive.abs)) || tm("srvFiles.archiveName")
          if (access.mayWrite) {
            // Judged at the final place (the wanted name; a numbered one only differs by « (n)»).
            if (!access.mayWrite(join(dirAbs, published))) throw new FileManagerError("OUTSIDE_ROOT", tm("srvFiles.jobs.notAllowedHere"))
            await pruneStaged(job, single ? join(stage, top[0]!) : stage, join(dirAbs, published), access.mayWrite)
          }
          if (single) {
            const inner = join(dirAbs, `.gora-extract-${randomUUID()}`)
            await rename(join(stage, top[0]!), inner)
            try { return await fm.publishDirectory(dir, inner, top[0]!) } catch (error) { await rm(inner, { recursive: true, force: true }); throw error }
          }
          return await fm.publishDirectory(dir, stage, published)
        } finally { await rm(stage, { recursive: true, force: true }).catch(() => {}) }
      })
    },

    list: (): FileJob[] => [...jobs.values()].map(view).sort((a, b) => b.startedAt - a.startedAt),
    get: (id: string): FileJob | null => { const job = jobs.get(id); return job ? view(job) : null },
    cancel(id: string): boolean {
      const job = jobs.get(id)
      if (!job || job.state !== "running") return false
      job.abort.abort()
      return true
    },

    /**
     * A folder's total size, counted in the background. The first call starts
     * the count and returns `running`; later calls return the progress, then
     * the result (kept 10 minutes; `refresh` counts again).
     */
    async du(input: { path: string; refresh?: boolean }): Promise<FolderSize> {
      const located = await fm.locate(input.path)
      const key = located.path
      const cached = sizes.get(key)
      if (cached && (cached.state === "running" || (!input.refresh && Date.now() - (cached.finishedAt ?? 0) < 10 * 60_000))) return { ...cached }
      if (located.kind === "file") {
        const size = (await lstat(located.abs)).size
        return { path: key, state: "done", size, files: 1, dirs: 0, startedAt: Date.now(), finishedAt: Date.now(), error: null }
      }
      const record: FolderSize = { path: key, state: "running", size: 0, files: 0, dirs: 0, startedAt: Date.now(), finishedAt: null, error: null }
      sizes.set(key, record)
      if (sizes.size > 500) sizes.delete(sizes.keys().next().value!)
      void measureNative(record, located.abs).then((measured) => (measured ? undefined : measure(record, located.abs)))
      return { ...record }
    },
  }
}

export type FileJobs = ReturnType<typeof createFileJobs>
