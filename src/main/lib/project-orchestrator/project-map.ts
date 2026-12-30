/**
 * A rough map of a project for its main agent: top and second level folders with file counts and token estimates, so it
 * can size tasks to an agent's context.
 *
 * Why asynchronous: on a cold disk the walk of a big project takes seconds, and it used to run on the main thread at the
 * start of every main-agent turn (seconds with the whole server standing still on a slow disk). An old map is handed out at
 * once and renewed behind it; the first one is waited for only briefly.
 */
import type { Dirent } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"

const IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "out", "build", "release", ".next", ".turbo", "coverage", ".venv", "venv", "__pycache__", "target",
])
const TTL_MS = 10 * 60_000
const FIRST_WAIT_MS = 3_000
/** Few at a time: the disk and Node's file threads are shared with every other chat. */
const STATS_AT_ONCE = 4
const MAX_FILES = 50_000
const MAX_FILE_BYTES = 2_000_000
const BIG_DIR_TOKENS = 150_000
const MAX_ROWS = 80

interface Size { files: number; bytes: number }
interface Walked extends Size { children: Map<string, Size> }

const cache = new Map<string, { at: number; text: string }>()
const building = new Map<string, Promise<string>>()

const skipped = (name: string): boolean => IGNORED_DIRS.has(name) || name.startsWith(".")
const tokens = (bytes: number): number => bytes / 4
const row = (path: string, size: Size): string => `${path}/ — ${size.files} files, ~${Math.round(tokens(size.bytes) / 1000)}k tokens`

async function list(dir: string): Promise<Dirent[]> {
  try { return (await readdir(dir, { withFileTypes: true })).filter(entry => !skipped(entry.name)) } catch { return [] }
}

/** A folder's own files are sized here; links are followed, as the plain `stat` of the old walk did. */
async function sort(dir: string, entries: Dirent[]): Promise<{ size: Size; dirs: string[] }> {
  const size: Size = { files: 0, bytes: 0 }
  const dirs: string[] = []
  const toStat: string[] = []
  for (const entry of entries) (entry.isDirectory() ? dirs : toStat).push(entry.name)
  for (let i = 0; i < toStat.length; i += STATS_AT_ONCE) {
    await Promise.all(toStat.slice(i, i + STATS_AT_ONCE).map(async name => {
      const info = await stat(join(dir, name)).catch(() => null)
      if (info?.isDirectory()) dirs.push(name)
      else if (info?.isFile() && info.size < MAX_FILE_BYTES) { size.files += 1; size.bytes += info.size }
    }))
  }
  return { size, dirs }
}

async function walk(dir: string, depthLeft: number): Promise<Walked> {
  const { size, dirs } = await sort(dir, await list(dir))
  const children = new Map<string, Size>()
  for (const name of depthLeft > 0 ? dirs : []) {
    if (size.files > MAX_FILES) break
    const nested = await walk(join(dir, name), depthLeft - 1)
    children.set(name, { files: nested.files, bytes: nested.bytes })
    size.files += nested.files
    size.bytes += nested.bytes
  }
  return { ...size, children }
}

async function build(root: string): Promise<string> {
  const rows: string[] = []
  const { dirs } = await sort(root, (await list(root)).filter(entry => !entry.isFile()))
  for (const name of dirs.sort()) {
    const walked = await walk(join(root, name), 8)
    if (walked.files === 0) continue
    rows.push(`- ${row(name, walked)}`)
    if (tokens(walked.bytes) > BIG_DIR_TOKENS) {
      for (const child of [...walked.children.keys()].sort()) {
        const size = walked.children.get(child)!
        if (size.files > 0) rows.push(`  - ${row(`${name}/${child}`, size)}`)
      }
    }
    if (rows.length > MAX_ROWS) break
  }
  return rows.join("\n")
}

function renew(root: string): Promise<string> {
  const running = building.get(root)
  if (running) return running
  const job = build(root)
    .then(text => { cache.set(root, { at: Date.now(), text }); return text })
    .finally(() => { building.delete(root) })
  building.set(root, job)
  job.catch(() => { /* the next turn tries again */ })
  return job
}

export async function buildProjectMap(root: string, options: { waitMs?: number } = {}): Promise<string> {
  const cached = cache.get(root)
  if (cached && Date.now() - cached.at < TTL_MS) return cached.text
  const job = renew(root)
  if (cached) return cached.text
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<string>(resolve => { timer = setTimeout(() => resolve(""), options.waitMs ?? FIRST_WAIT_MS) })
  try { return await Promise.race([job, late]) } catch { return "" } finally { clearTimeout(timer) }
}

export function resetProjectMapCache(): void { cache.clear(); building.clear() }
