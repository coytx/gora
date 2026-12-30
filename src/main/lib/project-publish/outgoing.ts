/**
 * What would leave the server with a project: how many files and versions, which of them hold keys, which are too big for
 * GitHub. Reads only. Unsaved files are read from the folder, saved versions from git's objects (every version that the
 * service does not have yet, not only the newest one: a key deleted last week still travels with the history).
 */
import { spawn } from "node:child_process"
import { lstat, mkdtemp, open, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GITHUB_MAX_FILE_BYTES, type OutgoingBigFile, type OutgoingReport, type OutgoingSecret } from "../../../shared/project-publish"
import { gitText, quietGitEnv, runGit } from "./git"
import { BINARY_FILE, SCANNED_MAX_BYTES, asText, createBreather, secretByName, secretInText } from "./secret-scan"

/** Rebuilt from the project itself, or this computer's own: never part of a version made by publishing. `dist` and `build` may be the site itself. */
export const NEVER_SENT = [
  "node_modules/", ".venv/", "venv/", "__pycache__/", ".next/", ".nuxt/", ".svelte-kit/", ".turbo/", ".cache/", ".parcel-cache/",
  ".pytest_cache/", ".mypy_cache/", ".ruff_cache/", ".gradle/", "DerivedData/", "Pods/", ".DS_Store", "._*", ".gora/preview.log",
]
const MAX_SCANNED_BYTES = 128 * 1024 * 1024
const MAX_SCANNED_BLOBS = 60_000
const MAX_LISTED = 200

const split0 = (text: string) => text.split("\0").filter(Boolean)
const excludeArgs = NEVER_SENT.flatMap((pattern) => ["-x", pattern])

export interface UnsavedFiles {
  /** New and changed files that a version made now would hold. */
  paths: string[]
  /** Patterns of `NEVER_SENT` that match something here and are not ignored yet: they go to `.gitignore`. */
  ignore: string[]
}

/** Runs `work` with git arguments that read `path`: its own repository, or a throwaway empty one for a plain folder. */
async function withRepository<T>(path: string, hasRepo: boolean, work: (args: string[]) => Promise<T>): Promise<T> {
  if (hasRepo) return work([])
  const dir = await mkdtemp(join(tmpdir(), "gora-publish-"))
  try {
    await runGit(path, ["init", "-q", "--bare", dir])
    return await work([`--git-dir=${dir}`, `--work-tree=${path}`])
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function listUnsaved(path: string, hasRepo: boolean): Promise<UnsavedFiles> {
  return withRepository(path, hasRepo, async (repo) => {
    const fresh = await gitText(path, [...repo, "ls-files", "-z", "-o", "--exclude-standard", ...excludeArgs]) ?? ""
    const changed = hasRepo ? await gitText(path, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACMRTUD", "HEAD", "--"]) ?? await gitText(path, ["ls-files", "-z", "-c"]) ?? "" : ""
    const rebuilt = split0(await gitText(path, [...repo, "ls-files", "-z", "-o", "-i", "--directory", "--no-empty-directory", ...excludeArgs]) ?? "")
    let ignore: string[] = []
    if (rebuilt.length > 0) {
      const known = new Set(split0((await runGit(path, [...repo, "check-ignore", "--no-index", "-z", "--stdin"], { input: rebuilt.join("\0") })).stdout))
      ignore = NEVER_SENT.filter((pattern) => rebuilt.some((found) => !known.has(found) && matchesPattern(found, pattern)))
    }
    return { paths: [...new Set([...split0(fresh), ...split0(changed)])].sort(), ignore }
  })
}

function matchesPattern(found: string, pattern: string): boolean {
  if (pattern === ".gora/preview.log") return found === pattern
  const parts = found.split("/").filter(Boolean)
  if (pattern.endsWith("/")) return parts.includes(pattern.slice(0, -1))
  const name = parts[parts.length - 1] ?? ""
  return pattern === "._*" ? name.startsWith("._") : name === pattern
}

interface Findings { secrets: OutgoingSecret[]; tooBig: OutgoingBigFile[] }

async function scanUnsaved(root: string, paths: readonly string[]): Promise<Findings & { bytes: number; present: string[] }> {
  const out: Findings & { bytes: number; present: string[] } = { secrets: [], tooBig: [], bytes: 0, present: [] }
  const breathe = createBreather()
  for (const path of paths) {
    await breathe()
    const absolute = join(root, path)
    const info = await lstat(absolute).catch(() => null)
    if (!info) continue // deleted: the next version simply lacks it
    out.present.push(path)
    if (!info.isFile()) continue
    out.bytes += info.size
    if (info.size > GITHUB_MAX_FILE_BYTES) out.tooBig.push({ path, bytes: info.size, where: "unsaved" })
    if (secretByName(path)) { out.secrets.push({ path, kind: "file", where: "unsaved" }); continue }
    if (BINARY_FILE.test(path) || info.size === 0) continue
    const kind = await kindInFile(absolute, path, info.size)
    if (kind) out.secrets.push({ path, kind, where: "unsaved" })
  }
  return out
}

async function kindInFile(absolute: string, path: string, size: number): Promise<string | null> {
  try {
    const handle = await open(absolute, "r")
    try {
      const buffer = Buffer.alloc(Math.min(size, SCANNED_MAX_BYTES))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const text = asText(buffer.subarray(0, bytesRead))
      return text === null ? null : secretInText(path, text)
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/** Reads the contents of `objects` through one `git cat-file --batch`, in order, one at a time. */
async function readBlobs(root: string, objects: readonly string[], each: (index: number, content: Buffer) => Promise<void>): Promise<void> {
  if (objects.length === 0) return
  const child = spawn("git", ["-C", root, "cat-file", "--batch"], { shell: false, env: quietGitEnv(), stdio: ["pipe", "pipe", "ignore"] })
  const timer = setTimeout(() => child.kill("SIGKILL"), 5 * 60_000)
  child.on("error", () => {})
  child.stdin.on("error", () => {})
  child.stdin.end(`${objects.join("\n")}\n`)
  let pending: Buffer[] = []
  let have = 0
  let index = 0
  let need = -1 // -1: waiting for a header line
  const take = (length: number): Buffer => {
    const all = pending.length === 1 ? pending[0]! : Buffer.concat(pending)
    const piece = all.subarray(0, length)
    const rest = all.subarray(length)
    pending = rest.length ? [rest] : []
    have = rest.length
    return piece
  }
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      pending.push(chunk)
      have += chunk.length
      for (;;) {
        if (need < 0) {
          const all = pending.length === 1 ? pending[0]! : Buffer.concat(pending)
          pending = all.length ? [all] : []
          const end = all.indexOf(10)
          if (end < 0) break
          const header = take(end + 1).toString("utf8").trim().split(" ")
          if (header[1] === "missing") { index += 1; continue }
          need = Number(header[2])
          if (!Number.isFinite(need)) return
        }
        if (have < need + 1) break
        const content = take(need + 1).subarray(0, need)
        need = -1
        await each(index, content)
        index += 1
      }
    }
  } finally {
    clearTimeout(timer)
    child.kill("SIGKILL")
  }
}

interface SavedScan extends Findings { versions: number; files: number; bytes: number; partial: boolean }
const savedCache = new Map<string, { key: string; scan: SavedScan }>()

/** Versions reachable from `ref` that no branch of `origin` has. */
async function scanSaved(root: string, ref: string): Promise<SavedScan> {
  const head = await gitText(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])
  if (!head) return { secrets: [], tooBig: [], versions: 0, files: 0, bytes: 0, partial: false }
  const known = await gitText(root, ["for-each-ref", "--format=%(objectname)", "refs/remotes/origin"]) ?? ""
  const key = `${head}:${known}`
  const cached = savedCache.get(root)
  if (cached?.key === key) return cached.scan

  const range = [head, "--not", "--remotes=origin"]
  const versions = Number(await gitText(root, ["rev-list", "--count", ...range]) ?? 0)
  const tree = new Map<string, string>() // object -> path in the newest version
  let bytes = 0
  let files = 0
  for (const line of split0(await gitText(root, ["ls-tree", "-r", "-l", "-z", head]) ?? "")) {
    const match = /^\d+ (\w+) ([0-9a-f]+)\s+(\S+)\t([\s\S]*)$/.exec(line)
    if (!match) continue
    files += 1
    bytes += Number(match[3]) || 0
    tree.set(match[2]!, match[4]!)
  }
  const scan: SavedScan = { secrets: [], tooBig: [], versions, files, bytes, partial: false }
  if (versions > 0) {
    const names = new Map<string, string>()
    for (const line of (await gitText(root, ["-c", "core.quotePath=false", "rev-list", "--objects", ...range]) ?? "").split("\n")) {
      const at = line.indexOf(" ")
      if (at > 0 && at < line.length - 1) names.set(line.slice(0, at), line.slice(at + 1))
    }
    const checked = await runGit(root, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: `${[...names.keys()].join("\n")}\n` })
    const toRead: string[] = []
    let total = 0
    const found = new Map<string, OutgoingSecret>()
    const whereOf = (object: string) => (tree.has(object) ? "saved" as const : "history" as const)
    const note = (object: string, path: string, kind: string) => {
      const where = whereOf(object)
      const previous = found.get(path)
      if (!previous || (previous.where === "history" && where === "saved")) found.set(path, { path, kind, where })
    }
    for (const line of checked.stdout.split("\n")) {
      const [object, type, sizeText] = line.split(" ")
      if (type !== "blob" || !object) continue
      const path = tree.get(object) ?? names.get(object) ?? ""
      const size = Number(sizeText)
      if (size > GITHUB_MAX_FILE_BYTES) scan.tooBig.push({ path, bytes: size, where: whereOf(object) })
      if (secretByName(path)) { note(object, path, "file"); continue }
      if (size === 0 || size > SCANNED_MAX_BYTES || BINARY_FILE.test(path)) continue
      if (total + size > MAX_SCANNED_BYTES || toRead.length >= MAX_SCANNED_BLOBS) { scan.partial = true; continue }
      total += size
      toRead.push(object)
    }
    const breathe = createBreather()
    await readBlobs(root, toRead, async (index, content) => {
      await breathe()
      const text = asText(content)
      if (text === null) return
      const object = toRead[index]!
      const path = tree.get(object) ?? names.get(object) ?? ""
      const kind = secretInText(path, text)
      if (kind) note(object, path, kind)
    })
    scan.secrets = [...found.values()].sort((a, b) => a.path.localeCompare(b.path)).slice(0, MAX_LISTED)
  }
  if (savedCache.size > 20) savedCache.clear()
  savedCache.set(root, { key, scan })
  return scan
}

/** Keys and big files in the versions a push of `ref` would send (nothing from the folder itself). */
export async function outgoingSecrets(root: string, ref = "HEAD"): Promise<OutgoingSecret[]> {
  return (await scanSaved(root, ref)).secrets
}

export async function describeOutgoing(root: string, hasRepo: boolean): Promise<OutgoingReport & { ignore: string[]; unsavedPaths: string[] }> {
  const unsaved = await listUnsaved(root, hasRepo)
  const [folder, saved] = [await scanUnsaved(root, unsaved.paths), hasRepo ? await scanSaved(root, "HEAD") : null]
  const inVersion = new Set(hasRepo ? split0(await gitText(root, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]) ?? "") : [])
  const added = folder.present.filter((path) => !inVersion.has(path)).length
  const marked = <T extends { path: string }>(found: T[]) => found.map((item) => ({ ...item, isNew: !inVersion.has(item.path) }))
  const savedSecrets = saved?.secrets ?? []
  const savedPaths = new Set(savedSecrets.map((secret) => secret.path))
  return {
    files: (saved?.files ?? 0) + added,
    bytes: (saved?.bytes ?? 0) + folder.bytes,
    savedFiles: saved?.files ?? 0,
    savedBytes: saved?.bytes ?? 0,
    versions: saved?.versions ?? 0,
    unsaved: unsaved.paths.length,
    secrets: [...savedSecrets, ...marked(folder.secrets.filter((secret) => !savedPaths.has(secret.path)).slice(0, MAX_LISTED))],
    tooBig: [...(saved?.tooBig ?? []), ...marked(folder.tooBig)],
    partial: saved?.partial ?? false,
    ignore: unsaved.ignore,
    unsavedPaths: unsaved.paths,
  }
}

export function clearOutgoingCache(): void {
  savedCache.clear()
}
