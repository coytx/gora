/**
 * node_modules for a fresh task worktree. A symlink to the project root's folder is what agents used to make by hand, and
 * Turbopack rejects it (it must stay inside the project). So the folder is copied instead: on Linux with hard links
 * (`cp -al`, no extra disk, seconds), on macOS with copy-on-write clones (`cp -cR`). Hard links share file contents with
 * the root: a package manager replaces files rather than editing them in place, so installs in the worktree do not leak back.
 * Tools that DO write in place (generated clients such as `.prisma`) get a real copy of those folders instead of links,
 * so `prisma generate` in a task never changes the project root's client. The tree is built in `node_modules.gora-tmp` and
 * renamed at the end: the folder is either complete or absent, an agent never sees a half-filled one. Caches (`.cache`, `.vite`, `.next`-style build caches inside node_modules) are dropped from the copy. When the copy is not
 * possible (another filesystem, Windows, a timeout) the symlink is the fallback, so the tools still resolve.
 */
import { execFile } from "node:child_process"
import { existsSync, lstatSync, readdirSync, renameSync, rmSync, symlinkSync, mkdirSync } from "node:fs"
import { cp, rm } from "node:fs/promises"
import { join, dirname } from "node:path"
import { copyNodeModules } from "../native/jobs"

export type NodeModulesMode = "hardlink" | "clone" | "symlink" | "present" | "none"

export interface NodeModulesResult {
  /** Folders handled, relative to the worktree ("node_modules", "packages/ui/node_modules"). */
  folders: Array<{ path: string; mode: NodeModulesMode }>
}

export type CopyFn = (source: string, target: string) => Promise<"hardlink" | "clone">

const COPY_TIMEOUT_MS = 180_000
const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "out", ".turbo", ".cache", ".venv", "venv", "target", "vendor"])
const CACHE_DIRS = [".cache", ".vite", ".vite-temp", ".turbo"]
const MAX_WORKSPACE_FOLDERS = 40
const TMP_SUFFIX = ".gora-tmp"
/** Folders (relative to node_modules) whose tools rewrite files in place: they are copied for real, not linked. */
const IN_PLACE_DIRS = [
  ".prisma", "@prisma/client", "@prisma/engines",
  // Native-binary packages whose postinstall or `rebuild` rewrites the binary in place.
  "esbuild", "@esbuild", "sharp", "@img", "playwright", "playwright-core", "puppeteer",
]

/** Replace hard-linked folders that tools write in place with real copies (new inodes); pnpm keeps them under .pnpm too. */
export async function breakSharedLinks(nodeModulesDir: string): Promise<void> {
  const dirs = IN_PLACE_DIRS.map((rel) => join(nodeModulesDir, rel))
  try {
    const pnpm = join(nodeModulesDir, ".pnpm")
    for (const entry of readdirSync(pnpm)) {
      if (!/^(@prisma\+|prisma@)/.test(entry)) continue
      const inner = join(pnpm, entry, "node_modules")
      for (const rel of IN_PLACE_DIRS) dirs.push(join(inner, rel))
      dirs.push(join(inner, "prisma"))
    }
  } catch {
    /* no pnpm store */
  }
  for (const dir of dirs) {
    try {
      if (!lstatSync(dir).isDirectory()) continue
      const copy = `${dir}${TMP_SUFFIX}`
      await rm(copy, { recursive: true, force: true })
      await cp(dir, copy, { recursive: true, verbatimSymlinks: true })
      await rm(dir, { recursive: true, force: true })
      renameSync(copy, dir)
    } catch {
      /* missing or unreadable: leave it as it is */
    }
  }
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: COPY_TIMEOUT_MS }, (error) => (error ? reject(error) : resolve()))
  })
}

/** Hard-link copy on Linux, clone copy on macOS; anything else (or a refusal) throws so the caller falls back. */
export const copyTree: CopyFn = async (source, target) => {
  if (process.platform === "linux") {
    // A reflink copy (btrfs, xfs) shares no inode: an in-place write in the worktree can never reach the root. Hard links
    // are the fallback; there an in-place writer outside IN_PLACE_DIRS (patch-package, chmod) would still change the root's file.
    try {
      await run("cp", ["-a", "--reflink=always", source, target])
      return "clone"
    } catch {
      await rm(target, { recursive: true, force: true })
    }
    await run("cp", ["-al", source, target])
    return "hardlink"
  }
  if (process.platform === "darwin") {
    await run("cp", ["-cR", source, target])
    return "clone"
  }
  throw new Error("no cheap copy on this platform")
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

/** node_modules folders of the repository root and of its workspace packages (two levels deep), relative paths. */
export function findNodeModulesFolders(repoRoot: string): string[] {
  const found: string[] = []
  if (isDirectory(join(repoRoot, "node_modules"))) found.push("node_modules")
  const walk = (rel: string, depth: number) => {
    if (depth > 2 || found.length >= MAX_WORKSPACE_FOLDERS) return
    let entries: string[]
    try {
      entries = readdirSync(join(repoRoot, rel), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)).map((e) => e.name)
    } catch {
      return
    }
    for (const name of entries) {
      const child = rel ? `${rel}/${name}` : name
      if (isDirectory(join(repoRoot, child, "node_modules"))) found.push(`${child}/node_modules`)
      walk(child, depth + 1)
    }
  }
  walk("", 1)
  return found
}

export async function provisionNodeModules(
  worktreePath: string,
  repoRoot: string,
  deps: { copy?: CopyFn; find?: (repoRoot: string) => string[] } = {},
): Promise<NodeModulesResult> {
  if (deps.copy || deps.find || worktreePath === repoRoot) return provisionInProcess(worktreePath, repoRoot, deps)
  return copyNodeModules(worktreePath, repoRoot, () => provisionInProcess(worktreePath, repoRoot, deps))
}

async function provisionInProcess(
  worktreePath: string,
  repoRoot: string,
  deps: { copy?: CopyFn; find?: (repoRoot: string) => string[] },
): Promise<NodeModulesResult> {
  const copy = deps.copy ?? copyTree
  const result: NodeModulesResult = { folders: [] }
  if (worktreePath === repoRoot) return result
  for (const rel of (deps.find ?? findNodeModulesFolders)(repoRoot)) {
    const source = join(repoRoot, rel)
    const target = join(worktreePath, rel)
    // The worktree's own folder (tracked, or an install ran already) is never touched; a leftover link is replaced.
    let existing: ReturnType<typeof lstatSync> | null = null
    try {
      existing = lstatSync(target)
    } catch {
      existing = null
    }
    if (existing && !existing.isSymbolicLink()) {
      result.folders.push({ path: rel, mode: "present" })
      continue
    }
    if (!existsSync(dirname(target))) {
      result.folders.push({ path: rel, mode: "none" })
      continue
    }
    const staging = `${target}${TMP_SUFFIX}`
    try {
      await rm(staging, { recursive: true, force: true })
      const mode = await copy(source, staging)
      for (const cache of CACHE_DIRS) await rm(join(staging, cache), { recursive: true, force: true })
      if (mode === "hardlink") await breakSharedLinks(staging)
      // An install that ran in the worktree meanwhile wins: its real folder is never replaced
      let now: ReturnType<typeof lstatSync> | null = null
      try {
        now = lstatSync(target)
      } catch {
        now = null
      }
      if (now && !now.isSymbolicLink()) {
        await rm(staging, { recursive: true, force: true })
        result.folders.push({ path: rel, mode: "present" })
        continue
      }
      if (now) rmSync(target, { force: true })
      renameSync(staging, target)
      result.folders.push({ path: rel, mode })
    } catch {
      // A timeout or a refused copy leaves nothing half-made: the staging folder goes, the symlink keeps the tools resolving
      try {
        await rm(staging, { recursive: true, force: true })
        await rm(target, { recursive: true, force: true })
        mkdirSync(dirname(target), { recursive: true })
        symlinkSync(source, target, "dir")
        result.folders.push({ path: rel, mode: "symlink" })
      } catch {
        result.folders.push({ path: rel, mode: "none" })
      }
    }
  }
  return result
}
