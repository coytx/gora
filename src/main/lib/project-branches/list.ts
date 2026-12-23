/**
 * The list of a project's branches: its repositories' worktrees (git is the source of truth), joined with the chats and
 * tasks that work in them, the «в сайте» records and the owner's labels. Short-lived cache: the tab polls.
 */
import { createHash } from "node:crypto"
import { relative, isAbsolute } from "node:path"
import type { KvSqlite } from "../db/kv"
import { BRANCH_ROLES, MAIN_BRANCH_ID, branchSource, type BranchOwner, type BranchRole, type ProjectBranch, type ProjectBranchList } from "../../../shared/project-branches"
import { slug } from "../../../shared/structure"
import { loadSnapshot } from "../structure/kv-store"
import { copyDirs } from "../structure/repo-layout"
import { loadBranchMeta } from "./store"
import { checkoutsBelowSync, resolveRepoRoot } from "./repo-root"
import { commitTimes, parseWorktreeList, realDir, tryGit, worktreeFacts, type GitRunner, type WorktreeEntry } from "./git-repos"

export interface BranchChatRow {
  id: string
  name: string | null
  worktreePath: string | null
  branch: string | null
  kind?: string | null
}

export interface BranchDeps {
  run: GitRunner
  project(projectId: string): { id: string; name: string; path: string } | null
  chats(projectId: string): BranchChatRow[]
  taskOf(chatId: string): { id: string; title: string; status: string } | null
  /** The chat's work was added to the main site and not undone. */
  appliedOf(chatId: string): boolean
  sqlite?: KvSqlite
  now(): number
}

const MAX_REPOS = 4
const MAX_BRANCHES = 60
/** Worktrees read at once: fewer than the shared git limit, so other git work is not queued behind a whole list. */
const PARALLEL = 4
/** An expired list younger than this is still shown while the new one is read. */
const STALE_MS = 10 * 60_000
/** Looking for repositories walks the project folder on the main thread. */
const CHECKOUTS_TTL_MS = 60_000
/** The list is a `git status` per worktree: it is kept for a while after it was read, longer when reading it was slow. */
const TTL_MS = 10_000
const MAX_TTL_MS = 90_000
const TTL_PER_COST = 20

interface Entry { at: number; ttl: number; value: Promise<ProjectBranchList>; settled: boolean; next?: Promise<ProjectBranchList> }
const cache = new Map<string, Entry>()
const checkoutCache = new Map<string, { at: number; value: ReturnType<typeof checkoutsBelowSync> }>()
export function forgetBranchList(projectId?: string): void {
  if (projectId) for (const key of [...cache.keys()]) { if (key.startsWith(`${projectId}|`)) cache.delete(key) }
  else { cache.clear(); checkoutCache.clear() }
}

const emptyList = (repoRoot: string | null = null): ProjectBranchList => ({ hasRepo: false, repoRoot, mainBranch: null, branches: [] })

/** A folder name for the id: inside the project its relative path, outside a short hash of the absolute one. */
function idFor(projectPath: string, dir: string): string {
  const rel = relative(realDir(projectPath), dir)
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return slug(rel.split(/[\\/]/).join("-")) || "branch"
  return `wt-${createHash("sha1").update(dir).digest("hex").slice(0, 6)}`
}

interface Repo { dir: string; primary: boolean; relDir: string }

/** The repositories of a project: the one the site runs on, then the other primary clones below the project folder. */
function reposOf(projectPath: string, repoRoot: string): Repo[] {
  const repos: Repo[] = [{ dir: realDir(repoRoot), primary: true, relDir: relOf(projectPath, repoRoot) }]
  try {
    let found = checkoutCache.get(projectPath)
    if (!found || Date.now() - found.at >= CHECKOUTS_TTL_MS) checkoutCache.set(projectPath, (found = { at: Date.now(), value: checkoutsBelowSync(projectPath) }))
    const below = found.value
    const copies = new Set(copyDirs(below))
    for (const c of below) {
      if (c.kind !== "primary" || copies.has(c.dir)) continue
      const abs = realDir(c.dir ? `${projectPath.replace(/\/+$/, "")}/${c.dir}` : projectPath)
      if (repos.some((r) => r.dir === abs) || repos.length >= MAX_REPOS) continue
      repos.push({ dir: abs, primary: false, relDir: c.dir })
    }
  } catch { /* the main repository alone */ }
  return repos
}

function relOf(projectPath: string, dir: string): string {
  const rel = relative(realDir(projectPath), realDir(dir))
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split("\\").join("/") : rel === "" ? "" : dir
}

/**
 * `lastKnown` (the tab's poll): an expired list is answered at once and read again behind it. Everybody else, and
 * every read after a write (which drops the entry), waits for git.
 */
export function listProjectBranches(projectId: string, deps: BranchDeps, lastKnown = false): Promise<ProjectBranchList> {
  const key = `${projectId}|${deps.sqlite ? "t" : ""}`
  const hit = cache.get(key)
  if (hit && deps.now() - hit.at < hit.ttl) return hit.value
  const read = () => {
    const started = performance.now()
    const value = compute(projectId, deps).catch(() => emptyList())
    const ttl = () => Math.min(MAX_TTL_MS, Math.max(TTL_MS, (performance.now() - started) * TTL_PER_COST))
    return { value, ttl }
  }
  if (hit?.settled) {
    if (!hit.next) {
      const { value, ttl } = read()
      hit.next = value
      void value.then(() => { if (cache.get(key) === hit) cache.set(key, { at: deps.now(), ttl: ttl(), value, settled: true }) })
    }
    return lastKnown && deps.now() - hit.at < STALE_MS ? hit.value : hit.next
  }
  const { value, ttl } = read()
  // while it is being read everybody waits for this one reading
  const entry: Entry = { at: deps.now(), ttl: Number.POSITIVE_INFINITY, value, settled: false }
  cache.set(key, entry)
  void value.then(() => { entry.at = deps.now(); entry.ttl = ttl(); entry.settled = true })
  return value
}

async function compute(projectId: string, deps: BranchDeps): Promise<ProjectBranchList> {
  const project = deps.project(projectId)
  if (!project) return emptyList()
  const repoRoot = resolveRepoRoot(project.path)
  const top = await tryGit(deps.run, repoRoot, ["rev-parse", "--show-toplevel"])
  if (!top) return emptyList(repoRoot)
  const mainTop = realDir(top)
  const repos = reposOf(project.path, mainTop)
  // the main repository's root is what git says, even when the project folder is a sub-folder of it
  repos[0] = { ...repos[0]!, dir: mainTop }

  const chats = deps.chats(projectId).map((c) => (c.worktreePath ? { ...c, worktreePath: realDir(c.worktreePath) } : c))
  const meta = loadBranchMeta(projectId, deps.sqlite)
  const taken = new Set<string>()
  const branches: ProjectBranch[] = []
  let mainBranch: string | null = null

  for (const [repoIndex, repo] of repos.entries()) {
    const listed = await tryGit(deps.run, repo.dir, ["worktree", "list", "--porcelain"])
    const entries = parseWorktreeList(listed ?? "").filter((e) => !e.bare).map((e) => ({ ...e, dir: realDir(e.dir) }))
    if (entries.length === 0) continue
    // the repository's main checkout: the one at the repository folder (the first entry otherwise)
    const primary = entries.find((e) => e.dir === repo.dir) ?? entries[0]!
    if (repoIndex === 0) mainBranch = primary.branch
    const ordered = [primary, ...entries.filter((e) => e !== primary).sort((a, b) => (a.dir < b.dir ? -1 : 1))]
    const shown = ordered.slice(0, MAX_BRANCHES).map((entry) => {
      const isPrimary = entry === primary
      const isMain = isPrimary && repoIndex === 0
      let id = isMain ? MAIN_BRANCH_ID : idFor(project.path, entry.dir)
      for (let n = 2; taken.has(id); n++) id = `${isMain ? "main" : idFor(project.path, entry.dir)}-${n}`
      taken.add(id)
      return { entry, isPrimary, isMain, id }
    })
    // a prunable entry has no folder left: nothing to ask about it
    const dates = await commitTimes(deps.run, repo.dir, shown.flatMap(({ entry }) => (entry.head && !entry.prunable && !/^0+$/.test(entry.head) ? [entry.head] : [])))
    const read = await mapLimited(shown, PARALLEL, ({ entry, isPrimary }) =>
      entry.prunable ? Promise.resolve({ dirty: false, files: [], ahead: null, behind: null }) : worktreeFacts(deps.run, entry.dir, isPrimary ? null : primary.head, entry.head))
    for (const [index, { entry, isPrimary, isMain, id }] of shown.entries()) {
      const owner = ownerOf(entry, isPrimary, chats, deps)
      const facts = read[index]!
      const m = meta[id]
      const defaultRole: BranchRole = isMain ? "main" : owner ? "feature" : "unknown"
      const role = m?.role && BRANCH_ROLES.includes(m.role) ? m.role : defaultRole
      branches.push({
        id, repo: repo.relDir, dir: entry.dir, relDir: relOf(project.path, entry.dir),
        branch: entry.branch, head: entry.head ? entry.head.slice(0, 8) : null, detached: entry.detached,
        isPrimary, role, label: m?.label ?? null, purpose: m?.purpose ?? null,
        owner: owner?.owner ?? null, applied: owner ? deps.appliedOf(owner.owner.chatId) : false,
        ahead: facts.ahead, behind: facts.behind, dirty: facts.dirty, changedFiles: facts.files.length,
        lastCommitAt: (entry.head && !entry.prunable ? dates.get(entry.head) : null) ?? null,
        snapshotAt: loadSnapshot(projectId, branchSource(id), deps.sqlite)?.extractedAt ?? null,
      })
    }
  }
  return { hasRepo: branches.length > 0, repoRoot: mainTop, mainBranch, branches }
}

async function mapLimited<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      out[index] = await task(items[index]!)
    }
  }))
  return out
}

/** The chat (with its task) that works in a checkout: by folder first, by branch name second; a task's chat before a plain one. */
function ownerOf(entry: WorktreeEntry, isPrimary: boolean, chats: BranchChatRow[], deps: BranchDeps): { owner: BranchOwner } | null {
  // the main checkout belongs to the project, not to one chat
  if (isPrimary) return null
  const byDir = chats.filter((c) => c.worktreePath === entry.dir)
  const found = byDir.length ? byDir : entry.branch ? chats.filter((c) => c.branch === entry.branch) : []
  if (found.length === 0) return null
  const withTask = found.map((c) => ({ chat: c, task: deps.taskOf(c.id) }))
  const pick = withTask.find((x) => x.task) ?? withTask[0]!
  return { owner: { chatId: pick.chat.id, chatName: pick.chat.name, taskId: pick.task?.id ?? null, taskTitle: pick.task?.title ?? null, taskStatus: pick.task?.status ?? null } }
}

export const findBranch = (list: ProjectBranchList, id: string): ProjectBranch | null => list.branches.find((b) => b.id === id) ?? null
