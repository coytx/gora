/**
 * The path rule of «Удалить навсегда» (src/main/lib/projects/purge.ts): what may be removed from disk for good.
 * Plain node:fs and node:path, no runtime, so it is tested without a profile.
 *
 * A path is removable only when
 *  - it is absolute and, once `..` is resolved, lies strictly below one of the allowed roots (the shared projects
 *    folder, the agent worktrees folder, the task-artifacts folder), never the root itself;
 *  - it is a real directory, not a symbolic link, and no folder between the root and it is a link either (a link
 *    would let the real folder land outside the root);
 *  - it is neither a protected path (the Gora repo, the hub's home) nor a folder that holds one.
 * A path that does not exist is `missing`: nothing to remove, which keeps a restarted job idempotent.
 */
import { lstat, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

export type PurgeRefusal = "relative" | "outside" | "root" | "symlink" | "not_directory" | "protected" | "holds_protected"

export type PurgeVerdict =
  | { state: "ok"; path: string; real: string }
  | { state: "missing"; path: string }
  | { state: "refused"; path: string; reason: PurgeRefusal }

export interface PurgeGuardConfig {
  /** Roots a removal may happen below (never the root itself) */
  allowedRoots: readonly string[]
  /** Paths that are never removed, nor anything that holds them */
  protectedPaths: readonly string[]
}

/** `path` is `root` or lies below it (lexical). */
export function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
}

async function realOrNull(path: string): Promise<string | null> {
  try { return await realpath(path) } catch { return null }
}

/** The real path of the nearest existing ancestor with the missing tail put back (for paths that may not exist). */
async function realOfEventual(path: string): Promise<string> {
  const tail: string[] = []
  let current = path
  for (;;) {
    const real = await realOrNull(current)
    if (real) return join(real, ...tail.reverse())
    const parent = dirname(current)
    if (parent === current) return path
    tail.push(current.slice(parent.length).replace(/^[\\/]+/, ""))
    current = parent
  }
}

export async function judgePurgePath(raw: string, config: PurgeGuardConfig): Promise<PurgeVerdict> {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0") || !isAbsolute(raw)) return { state: "refused", path: String(raw), reason: "relative" }
  const path = resolve(raw)
  const lexicalRoot = config.allowedRoots.map((root) => resolve(root)).find((root) => isWithin(root, path))
  if (!lexicalRoot) return { state: "refused", path, reason: "outside" }
  if (path === lexicalRoot) return { state: "refused", path, reason: "root" }
  const rootReal = (await realOrNull(lexicalRoot)) ?? lexicalRoot
  // Where the path really is: every folder between the root and it must be a plain folder
  const expected = join(rootReal, relative(lexicalRoot, path))
  const protectedReal = await Promise.all(config.protectedPaths.map(async (item) => (await realOrNull(item)) ?? resolve(item)))
  let info
  try { info = await lstat(path) } catch {
    // Nothing there: only the lexical and the eventual real location are judged
    const eventual = await realOfEventual(path)
    if (eventual !== expected || !isWithin(rootReal, eventual)) return { state: "refused", path, reason: "symlink" }
    return { state: "missing", path }
  }
  if (info.isSymbolicLink()) return { state: "refused", path, reason: "symlink" }
  if (!info.isDirectory()) return { state: "refused", path, reason: "not_directory" }
  const real = await realOrNull(path)
  if (!real) return { state: "missing", path }
  if (real !== expected) return { state: "refused", path, reason: "symlink" }
  if (real === rootReal) return { state: "refused", path, reason: "root" }
  if (!isWithin(rootReal, real)) return { state: "refused", path, reason: "outside" }
  for (const guarded of protectedReal) {
    if (isWithin(guarded, real)) return { state: "refused", path, reason: "protected" }
    if (isWithin(real, guarded)) return { state: "refused", path, reason: "holds_protected" }
  }
  return { state: "ok", path, real }
}
