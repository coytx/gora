/** Plain git behind the branch list: the worktrees of a repository and a few cheap facts about each. Never throws. */
import { realpathSync } from "node:fs"
import { execWithShellEnv } from "../git/shell-env"
import { runLimited } from "../preview-version/git"

export type GitRunner = (cwd: string, args: string[], timeoutMs?: number) => Promise<string>

const GIT_TIMEOUT_MS = 8_000
const OUTPUT_BYTES = 2 * 1024 * 1024

export const runGit: GitRunner = async (cwd, args, timeoutMs = GIT_TIMEOUT_MS) => {
  const { stdout } = await runLimited(() => execWithShellEnv("git", args, { cwd, timeout: timeoutMs, maxBuffer: OUTPUT_BYTES }))
  return stdout.trim()
}

export const tryGit = async (run: GitRunner, cwd: string, args: string[], timeoutMs?: number): Promise<string | null> => {
  try { return await run(cwd, args, timeoutMs) } catch { return null }
}

export const realDir = (dir: string): string => {
  try { return realpathSync(dir) } catch { return dir }
}

export interface WorktreeEntry {
  dir: string
  head: string | null
  branch: string | null
  detached: boolean
  bare: boolean
  prunable: boolean
}

/** `git worktree list --porcelain`: the first entry is the repository's main checkout. */
export function parseWorktreeList(text: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = []
  let cur: WorktreeEntry | null = null
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd()
    if (line.startsWith("worktree ")) {
      cur = { dir: line.slice("worktree ".length), head: null, branch: null, detached: false, bare: false, prunable: false }
      out.push(cur)
    } else if (!cur) continue
    else if (line.startsWith("HEAD ")) cur.head = line.slice(5)
    else if (line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "")
    else if (line === "detached") cur.detached = true
    else if (line === "bare") cur.bare = true
    else if (line.startsWith("prunable")) cur.prunable = true
  }
  return out
}

export const GORA_EXCLUDE = ":(exclude).gora"

export interface WorktreeFacts {
  dirty: boolean
  /** Paths that differ from `base` (committed, changed or new), capped. */
  files: string[]
  ahead: number | null
  behind: number | null
}

const CAP = 500

/** What follows from two commit ids alone never changes, so it is asked once. */
const pairs = new Map<string, { ahead: number | null; behind: number | null; files: string[] }>()
const commitDates = new Map<string, number>()
const CACHE_LIMIT = 2_000

async function pairFacts(run: GitRunner, dir: string, base: string, head: string) {
  const key = `${base} ${head}`
  const hit = pairs.get(key)
  if (hit) return hit
  const [counts, diff] = await Promise.all([
    tryGit(run, dir, ["rev-list", "--left-right", "--count", `${base}...${head}`]),
    tryGit(run, dir, ["diff", "--name-only", `${base}...${head}`, "--", ".", GORA_EXCLUDE]),
  ])
  const [behind, ahead] = (counts ?? "").split(/\s+/).map((n) => Number.parseInt(n, 10))
  const value = {
    ahead: Number.isFinite(ahead) ? ahead! : null,
    behind: Number.isFinite(behind) ? behind! : null,
    files: (diff ?? "").split("\n").filter(Boolean).slice(0, CAP),
  }
  // a failed call (a timeout) is asked again next time
  if (counts !== null && diff !== null) {
    if (pairs.size >= CACHE_LIMIT) pairs.clear()
    pairs.set(key, value)
  }
  return value
}

/** When each commit was made (epoch ms), with one git call for all those not seen before. */
export async function commitTimes(run: GitRunner, repoDir: string, shas: string[]): Promise<Map<string, number>> {
  const missing = [...new Set(shas)].filter((sha) => !commitDates.has(sha))
  if (missing.length) {
    const out = await tryGit(run, repoDir, ["log", "--no-walk=unsorted", "--format=%H %ct", ...missing])
    if (commitDates.size >= CACHE_LIMIT) commitDates.clear()
    for (const line of (out ?? "").split("\n")) {
      const [sha, seconds] = line.split(" ")
      const ts = Number.parseInt(seconds ?? "", 10)
      if (sha && Number.isFinite(ts)) commitDates.set(sha, ts * 1000)
    }
  }
  return new Map(shas.flatMap((sha) => (commitDates.has(sha) ? [[sha, commitDates.get(sha)!] as const] : [])))
}

/**
 * Facts about one checkout against the main checkout's commit (`baseHead`, null for the main checkout itself);
 * `head` is the checkout's own commit. Only `git status` reads the folder, everything else comes from the two ids.
 */
export async function worktreeFacts(run: GitRunner, dir: string, baseHead: string | null, head: string | null = null): Promise<WorktreeFacts> {
  const [status, pair] = await Promise.all([
    tryGit(run, dir, ["status", "--porcelain", "--", ".", GORA_EXCLUDE]),
    baseHead && head && !/^0+$/.test(head) ? pairFacts(run, dir, baseHead, head) : Promise.resolve(null),
  ])
  const files = new Set<string>()
  for (const line of (status ?? "").split("\n")) {
    // the runner trims the output, so the first line may have lost its leading space
    const path = line.replace(/^\s*\S{1,2}\s+/, "").split(" -> ").pop()?.trim()
    if (path) files.add(path.replace(/^"|"$/g, ""))
  }
  for (const f of pair?.files ?? []) files.add(f)
  return {
    dirty: (status ?? "") !== "",
    files: [...files].slice(0, CAP),
    ahead: pair?.ahead ?? null,
    behind: pair?.behind ?? null,
  }
}
