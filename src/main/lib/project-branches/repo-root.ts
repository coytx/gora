/**
 * The git root of a project. Most projects are a git checkout themselves, so the project folder is the root. A project
 * whose folder only HOLDS its repository (the repo is a sub-folder: `<project>/code`, with linked worktrees beside it) has
 * no repository at its own path, and every git question asked there («which branch is the site on», «accept into the
 * site») answers nothing. This resolves the folder git should run in. Synchronous and cached: callers build their
 * version targets without awaiting.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { originOfConfig, parseGitFile, primaryBelow, type Checkout } from "../structure/repo-layout"

const TTL_MS = 30_000
/** A search that took long is not repeated soon: the answer is kept for this many times what it cost. */
const TTL_PER_COST = 100
const SKIP = new Set(["node_modules", "dist", "build", "out", "target", "vendor", ".git", ".venv", "venv", "env", "__pycache__", ".next", ".turbo", "coverage", ".cache", "site-packages"])
const MAX_DEPTH = 4
const MAX_DIRS = 1500

const cache = new Map<string, { at: number; ttl: number; root: string }>()
export function forgetRepoRoots(): void {
  cache.clear()
}

const gitEntry = (dir: string): "dir" | "file" | null => {
  try {
    const info = statSync(join(dir, ".git"))
    return info.isDirectory() ? "dir" : "file"
  } catch {
    return null
  }
}

/** True when `dir` or a folder above it is a git work tree. */
function insideWorkTree(dir: string): boolean {
  for (let cur = dir, guard = 0; guard < 64; guard++) {
    if (gitEntry(cur)) return true
    const up = dirname(cur)
    if (up === cur) return false
    cur = up
  }
  return false
}

/** Checkouts below `root`, found the same way `detectCheckouts` finds them, on the real disk. */
export function checkoutsBelowSync(root: string): Checkout[] {
  // The home folder (the main chat's project) is not a project with its repository in a sub-folder: every chat's work copy
  // lives below it, and walking them on a cold disk held the main thread for half a minute at the start of a turn.
  if (resolve(root) === resolve(homedir())) return []
  const found: Checkout[] = []
  let visited = 0
  const visit = (rel: string, depth: number): void => {
    if (visited++ > MAX_DIRS) return
    const abs = rel ? join(root, rel) : root
    let entries
    try { entries = readdirSync(abs, { withFileTypes: true }) } catch { return }
    const git = gitEntry(abs)
    if (git === "dir") {
      let origin: string | null = null
      try { origin = originOfConfig(readFileSync(join(abs, ".git", "config"), "utf8")) } catch { /* no config */ }
      found.push({ dir: rel, kind: "primary", origin, gitdir: null })
    } else if (git === "file") {
      let parsed = null
      try { parsed = parseGitFile(readFileSync(join(abs, ".git"), "utf8")) } catch { /* unreadable */ }
      if (parsed?.kind === "worktree") {
        found.push({ dir: rel, kind: "worktree", origin: null, gitdir: parsed.gitdir })
        if (depth > 0) return
      }
    }
    if (depth >= MAX_DEPTH) return
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.isDirectory() && !e.isSymbolicLink() && !SKIP.has(e.name)) visit(rel ? `${rel}/${e.name}` : e.name, depth + 1)
    }
  }
  visit("", 0)
  return found
}

/**
 * The folder git runs in for this project: the project folder when it is inside a work tree (or nothing better exists),
 * else the one checkout below it that is not a copy of another. Never throws.
 */
export function resolveRepoRoot(projectPath: string): string {
  const hit = cache.get(projectPath)
  if (hit && Date.now() - hit.at < hit.ttl) return hit.root
  const started = Date.now()
  let root = projectPath
  try {
    if (existsSync(projectPath) && !insideWorkTree(projectPath)) {
      const below = primaryBelow(checkoutsBelowSync(projectPath))
      if (below) root = below === "" ? projectPath : join(projectPath, below)
    }
  } catch {
    root = projectPath
  }
  cache.set(projectPath, { at: Date.now(), ttl: Math.max(TTL_MS, (Date.now() - started) * TTL_PER_COST), root })
  return root
}
