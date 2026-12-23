/**
 * The branch operations behind the `projectBranches` router: list, label, compare, create, remove, merge. Every one takes
 * its dependencies (git runner, database lookups, clock) so it runs against a temporary repository in tests. Writes ask
 * for an explicit `confirm`, refuse what would lose work (a dirty folder, a branch a task is still using) and never
 * touch the main checkout except by an explicit merge.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { MAIN_BRANCH_ID, branchSource, type BranchActionError, type BranchCompare, type BranchMergePreview, type ProjectBranch, type ProjectBranchList } from "../../../shared/project-branches"
import { loadSnapshot, removeBranchSnapshot } from "../structure/kv-store"
import { slug } from "../../../shared/structure"
import { applyIntegration, previewIntegration } from "../project-orchestrator/git"
import { diffSnapshots } from "./compare"
import { tryGit, worktreeFacts } from "./git-repos"
import { findBranch, forgetBranchList, listProjectBranches, type BranchDeps } from "./list"
import { dropBranchMeta, saveBranchMeta } from "./store"

export interface BranchActionDeps extends BranchDeps {
  /** Where new worktrees go: `<root>/<project>/<name>`. Default: ~/.gora/worktrees, where chat copies live. */
  worktreesRoot?: () => string
  /** Called after the main checkout moved (a merge), so cached git facts are dropped. */
  onMainMoved?: () => void
}

/** A task in one of these is working in its folder right now. */
const WORKING = new Set(["queued", "running"])

export type Result<T> = ({ ok: true } & T) | { ok: false; code: BranchActionError; message?: string }
const fail = (code: BranchActionError, message?: string): { ok: false; code: BranchActionError; message?: string } => ({ ok: false, code, ...(message ? { message } : {}) })

/** `fresh`: ask git again instead of the few-seconds cache (every write and every preview of one). */
async function load(projectId: string, id: string, deps: BranchDeps, fresh = false): Promise<{ list: ProjectBranchList; branch: ProjectBranch; main: ProjectBranch } | { error: ReturnType<typeof fail> }> {
  if (fresh) forgetBranchList(projectId)
  const list = await listProjectBranches(projectId, deps)
  if (!list.hasRepo) return { error: fail("no-repo") }
  const branch = findBranch(list, id)
  const main = findBranch(list, MAIN_BRANCH_ID)
  if (!branch || !main) return { error: fail("not-found") }
  return { list, branch, main }
}

export const list = (projectId: string, deps: BranchDeps) => listProjectBranches(projectId, deps, true)

export function setMeta(projectId: string, id: string, patch: { label?: string | null; purpose?: string | null; role?: ProjectBranch["role"] }, deps: BranchDeps): Promise<Result<{ branch: ProjectBranch }>> {
  return (async () => {
    const found = await load(projectId, id, deps)
    if ("error" in found) return found.error
    // the main checkout is always «main»: only its label and purpose can be worded
    const { role, ...words } = patch
    saveBranchMeta(projectId, id, { ...words, ...(role && !found.branch.isPrimary ? { role } : {}) }, deps.now(), deps.sqlite)
    forgetBranchList(projectId)
    const next = findBranch(await listProjectBranches(projectId, deps), id)
    return next ? { ok: true as const, branch: next } : fail("not-found")
  })()
}

/** Counts against the main checkout: commits, files and, when both were read by the structure scan, actions and tables. */
export async function compare(projectId: string, id: string, deps: BranchDeps): Promise<Result<{ compare: BranchCompare }>> {
  const found = await load(projectId, id, deps)
  if ("error" in found) return found.error
  const { branch, main } = found
  const unread: BranchCompare["unread"] = []
  const mainSnap = loadSnapshot(projectId, "main", deps.sqlite)
  const branchSnap = branch.isPrimary ? mainSnap : loadSnapshot(projectId, branchSource(id), deps.sqlite)
  if (!mainSnap) unread.push("main")
  if (!branchSnap && !branch.isPrimary) unread.push("branch")
  const structure = mainSnap && branchSnap && !branch.isPrimary ? diffSnapshots(mainSnap, branchSnap) : null
  return { ok: true, compare: { id, ahead: branch.ahead, behind: branch.behind, files: branch.changedFiles, structure, unread: branch.isPrimary ? [] : unread } }
}

const branchNameOk = (name: string) => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,78}$/.test(name) && !name.includes("..") && !name.endsWith("/") && !name.endsWith(".lock")

/** A new linked worktree on a new branch, off the main checkout's branch (or `from`). Nothing in the project folder changes. */
export async function create(
  projectId: string,
  input: { name: string; from?: string; label?: string; purpose?: string },
  deps: BranchActionDeps,
): Promise<Result<{ branch: ProjectBranch }>> {
  const list = await listProjectBranches(projectId, deps)
  if (!list.hasRepo || !list.repoRoot) return fail("no-repo")
  const main = findBranch(list, MAIN_BRANCH_ID)
  if (!main) return fail("no-repo")
  const name = input.name.trim()
  if (!branchNameOk(name)) return fail("invalid")
  if (list.branches.some((b) => b.branch === name)) return fail("exists")
  const exists = await tryGit(deps.run, main.dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])
  if (exists) return fail("exists")
  const from = (input.from ?? list.mainBranch ?? main.head ?? "HEAD").trim()
  if (!(await tryGit(deps.run, main.dir, ["rev-parse", "--verify", "--quiet", `${from}^{commit}`]))) return fail("invalid", "start point")
  const project = deps.project(projectId)
  const root = (deps.worktreesRoot ?? (() => join(homedir(), ".gora", "worktrees")))()
  const dir = join(root, slug(project?.name ?? projectId) || "project", slug(name) || "branch")
  if (existsSync(dir)) return fail("exists")
  try {
    // a linked worktree on a new branch, from a commit: the main checkout and its files are not touched
    await deps.run(main.dir, ["worktree", "add", "-b", name, dir, (await tryGit(deps.run, main.dir, ["rev-parse", `${from}^{commit}`])) ?? from], 60_000)
  } catch (error) {
    return fail("failed", error instanceof Error ? error.message.slice(0, 300) : String(error))
  }
  forgetBranchList(projectId)
  const next = (await listProjectBranches(projectId, deps)).branches.find((b) => b.branch === name)
  if (!next) return fail("failed")
  if (input.label || input.purpose) saveBranchMeta(projectId, next.id, { ...(input.label ? { label: input.label } : {}), ...(input.purpose ? { purpose: input.purpose } : {}) }, deps.now(), deps.sqlite)
  forgetBranchList(projectId)
  return { ok: true, branch: findBranch(await listProjectBranches(projectId, deps), next.id) ?? next }
}

/**
 * Removes a linked worktree (the folder), never its branch: the commits stay and the branch can be checked out again.
 * Refused without `confirm`, for the main checkout, while uncommitted work sits in the folder, and while a task still runs in it.
 */
export async function remove(projectId: string, id: string, confirm: boolean, deps: BranchActionDeps): Promise<Result<{ id: string; branch: string | null }>> {
  const found = await load(projectId, id, deps, true)
  if ("error" in found) return found.error
  const { branch } = found
  if (branch.isPrimary) return fail("primary")
  if (!confirm) return fail("unconfirmed")
  if (branch.owner?.taskStatus && WORKING.has(branch.owner.taskStatus)) return fail("in-use")
  // fresh facts, not the cache: the folder may have changed a second ago
  const facts = await worktreeFacts(deps.run, branch.dir, null)
  if (facts.dirty) return fail("dirty")
  try {
    // no --force: git itself refuses a folder with changes that were made in the last moment
    await deps.run(repoDirOf(found.list, branch), ["worktree", "remove", branch.dir], 60_000)
  } catch (error) {
    return fail("failed", error instanceof Error ? error.message.slice(0, 300) : String(error))
  }
  dropBranchMeta(projectId, id, deps.sqlite)
  removeBranchSnapshot(projectId, id, deps.sqlite)
  forgetBranchList(projectId)
  return { ok: true, id, branch: branch.branch }
}

/** The main checkout of the repository a branch belongs to. */
function repoDirOf(list: ProjectBranchList, branch: ProjectBranch): string {
  return list.branches.find((b) => b.isPrimary && b.repo === branch.repo)?.dir ?? list.repoRoot ?? branch.dir
}

/** The files a merge would conflict in, from git's own trial merge in memory (nothing is written); null when it would go through or git cannot tell. */
async function conflictsOf(deps: BranchDeps, repo: string, into: string | null, branch: string): Promise<string[] | null> {
  if (!into) return null
  try {
    await deps.run(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", into, branch], 30_000)
    return null
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) return null
    const out = String((error as { stdout?: unknown }).stdout ?? "")
    // the first line is the tree id, then the conflicting files, then (without --no-messages) a blank line and messages
    return out.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !/\s/.test(l)).slice(0, 50)
  }
}

function integrationInput(branch: ProjectBranch, base: string | null) {
  return {
    task: { id: branch.owner?.taskId ?? branch.id, title: branch.label ?? branch.owner?.taskTitle ?? branch.branch ?? branch.id, status: "done" as const },
    branch: branch.branch,
    baseBranch: base,
    worktreePath: branch.dir,
  }
}

/** What «Влить в main» would do: the files, whether uncommitted work is saved first, whether the main checkout is clean. */
export async function mergePreview(projectId: string, id: string, deps: BranchDeps): Promise<Result<{ preview: BranchMergePreview }>> {
  const found = await load(projectId, id, deps, true)
  if ("error" in found) return found.error
  const { branch, list } = found
  const base = (code: BranchMergePreview["code"], extra: Partial<BranchMergePreview> = {}): { ok: true; preview: BranchMergePreview } => ({
    ok: true, preview: { ok: code === "ready", code, into: list.mainBranch, branch: branch.branch, files: [], uncommitted: false, ...extra },
  })
  if (branch.isPrimary) return base("primary")
  if (!branch.branch) return base("no-branch")
  const repo = repoDirOf(list, branch)
  const preview = await previewIntegration(repo, [integrationInput(branch, list.mainBranch)])
  const item = preview.order[0]
  if (!preview.projectClean) return base("main-dirty", { files: item?.files ?? [], uncommitted: item?.uncommitted ?? false })
  if (!item || item.skipReason || item.files.length === 0) return base("nothing", { files: item?.files ?? [] })
  const conflicts = await conflictsOf(deps, repo, list.mainBranch, branch.branch)
  if (conflicts) return base("conflict", { files: item.files.slice(0, 200), uncommitted: item.uncommitted, conflicts })
  return base("ready", { files: item.files.slice(0, 200), uncommitted: item.uncommitted, checks: preview.checks })
}

export type MergeOutcome = { merged: boolean; commit?: string; reason?: "main-dirty" | "conflict" | "nothing" | "failed"; message?: string; conflicts?: string[]; checks?: Array<{ command: string; ok: boolean; output?: string }> }

/** Merges the branch into the main checkout's current branch (a merge commit; nothing is pushed). Needs `confirm`. */
export async function merge(projectId: string, id: string, confirm: boolean, deps: BranchActionDeps): Promise<Result<{ outcome: MergeOutcome }>> {
  const found = await load(projectId, id, deps, true)
  if ("error" in found) return found.error
  const { branch, list } = found
  if (branch.isPrimary) return fail("primary")
  if (!confirm) return fail("unconfirmed")
  if (!branch.branch) return fail("invalid")
  const repo = repoDirOf(list, branch)
  const result = await applyIntegration(repo, [integrationInput(branch, list.mainBranch)], { runChecks: true })
  forgetBranchList(projectId)
  deps.onMainMoved?.()
  if (!result.applied) return { ok: true, outcome: { merged: false, reason: "main-dirty" } }
  const merged = result.merged[0]
  if (merged) {
    const checks = result.checkResults.map((c) => ({ command: c.command, ok: c.ok, ...(c.ok ? {} : { output: c.output.slice(-400) }) }))
    return { ok: true, outcome: { merged: true, ...(merged.commit ? { commit: merged.commit } : {}), ...(checks.length ? { checks } : {}) } }
  }
  const failure = result.failed[0]
  if (!failure) return { ok: true, outcome: { merged: false, reason: "nothing" } }
  // the merge was aborted, so main is as it was; was it a conflict? git's trial merge says
  const conflicts = await conflictsOf(deps, repo, list.mainBranch, branch.branch)
  return { ok: true, outcome: { merged: false, reason: conflicts ? "conflict" : "failed", ...(conflicts ? { conflicts } : { message: failure.reason.slice(0, 300) }) } }
}

