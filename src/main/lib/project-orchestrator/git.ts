import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { execWithShellEnv } from "../git/shell-env"
import { findSharedFiles } from "./brief"
import type { ProjectTaskView } from "./types"

const GIT_TIMEOUT_MS = 60_000
const CHECK_TIMEOUT_MS = 10 * 60_000

/**
 * `-c user.name/-c user.email` for one command when no identity is configured (a fresh machine or server): a merge or a
 * commit would otherwise stop with «Please tell me who you are». Nothing is written to any git config.
 */
export async function identityArgs(cwd: string): Promise<string[]> {
  const has = async (key: string) => {
    try { return (await git(cwd, ["config", "--get", key])).length > 0 } catch { return false }
  }
  const args: string[] = []
  if (!(await has("user.name"))) args.push("-c", "user.name=Gora")
  if (!(await has("user.email"))) args.push("-c", "user.email=gora@localhost")
  return args
}

async function git(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await execWithShellEnv("git", args, {
    cwd,
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  })
  return stdout.trim()
}

/** Git's output exactly as written: `status --porcelain` starts with a space, which `trim()` would eat (rt #1). */
async function gitRaw(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await execWithShellEnv("git", args, {
    cwd,
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  })
  return stdout
}

/**
 * The paths of `git status --porcelain -z` output. Every entry is `XY <path>`
 * (a rename or copy carries the old path as the next NUL-separated field);
 * nothing is trimmed, so a ` M` entry keeps its first path character, and -z
 * leaves unusual names unquoted.
 */
export function parsePorcelainZ(output: string): string[] {
  const parts = output.split("\0")
  const files: string[] = []
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index]!
    if (entry.length < 4) continue
    files.push(entry.slice(3))
    const renamed = "RC".includes(entry[0]!) || "RC".includes(entry[1]!)
    if (renamed) {
      const from = parts[index + 1]
      index += 1
      if (from) files.push(from)
    }
  }
  return files
}

/** Newline- or NUL-separated name list (`diff --name-only [-z]`) as paths. */
function names(text: string, separator: "\n" | "\0" = "\n"): string[] {
  return text.split(separator).map((line) => (separator === "\n" ? line.trim() : line)).filter(Boolean)
}

/**
 * What a project-folder task started from: its HEAD and the files that were
 * already modified (with a hash of each), so work that was there before the
 * task is not counted as the task's changes (rt #1: «done» reports listing
 * the owner's own uncommitted files).
 */
export interface TaskBaseline {
  head: string | null
  dirty: Record<string, string>
}

const MAX_BASELINE_FILES = 3_000
const HASH_CHUNK = 200

async function hashFiles(cwd: string, paths: readonly string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const present = paths.filter((path) => existsSync(join(cwd, path)))
  for (const path of paths) if (!present.includes(path)) out[path] = "deleted"
  for (let at = 0; at < present.length; at += HASH_CHUNK) {
    const chunk = present.slice(at, at + HASH_CHUNK)
    try {
      const hashes = names(await gitRaw(cwd, ["hash-object", "--", ...chunk]))
      chunk.forEach((path, index) => { out[path] = hashes[index] ?? "?" })
    } catch {
      for (const path of chunk) out[path] = "?"
    }
  }
  return out
}

async function dirtyPaths(cwd: string): Promise<string[]> {
  return parsePorcelainZ(await gitRaw(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]))
}

/** Whether `cwd` is in a git repository (a `.git` here or in a parent folder); cheap and synchronous. */
export function isInsideGitRepo(cwd: string): boolean {
  let dir = cwd
  for (let depth = 0; depth < 40; depth += 1) {
    if (existsSync(join(dir, ".git"))) return true
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
  return false
}

/** The state of a folder a task is about to work in; null when it is not a git folder or too much is modified to tell. */
export async function snapshotTaskBaseline(cwd: string | null | undefined): Promise<TaskBaseline | null> {
  if (!cwd || !existsSync(cwd)) return null
  try {
    const head = await git(cwd, ["rev-parse", "HEAD"]).catch(() => "")
    const paths = await dirtyPaths(cwd)
    if (paths.length > MAX_BASELINE_FILES) return null
    return { head: head || null, dirty: await hashFiles(cwd, paths) }
  } catch {
    return null
  }
}

/** The commit `cwd` is on; null when it is not a git folder. */
export async function headCommit(cwd: string | null | undefined): Promise<string | null> {
  if (!cwd || !existsSync(cwd)) return null
  return (await git(cwd, ["rev-parse", "HEAD"]).catch(() => "")) || null
}

/**
 * Files changed in a task worktree: committed since the task's base plus uncommitted.
 * The base is, in this order: `baseCommit` (where the worktree started, recorded when the task first ran), else the
 * merge-base with `baseBranch`. Never a diff against the project's main branch as it is now: that listed hundreds of
 * files the task never touched whenever the main branch had moved on.
 * With a `baseline` (a task working in the project folder itself): only what
 * differs from where the task started, committed or not.
 */
export async function getTaskChangedFiles(
  worktreePath: string | null | undefined,
  baseBranch?: string | null,
  baseline?: TaskBaseline | null,
  baseCommit?: string | null,
): Promise<string[]> {
  if (!worktreePath || !existsSync(worktreePath)) return []
  const files = new Set<string>()
  try {
    if (baseline) {
      const head = await git(worktreePath, ["rev-parse", "HEAD"]).catch(() => "")
      if (baseline.head && head && head !== baseline.head) {
        for (const file of names(await gitRaw(worktreePath, ["diff", "--name-only", "-z", `${baseline.head}..HEAD`]), "\0")) files.add(file)
      }
    } else if (baseCommit || baseBranch) {
      // The recorded start commit must still be an ancestor of HEAD (a rebase or reset can drop it): then the branch decides.
      // After a merge of the base branch into the worktree the start commit stays an ancestor, but the later merge-base
      // is the honest start: the base branch's own new files are not the task's work.
      const isAncestor = (a: string, b: string) => git(worktreePath, ["merge-base", "--is-ancestor", a, b]).then(() => true, () => false)
      const recorded = baseCommit && await isAncestor(baseCommit, "HEAD")
      const mergeBase = baseBranch ? await git(worktreePath, ["merge-base", "HEAD", baseBranch]).catch(() => "") : ""
      const base = recorded
        ? (mergeBase && mergeBase !== baseCommit && await isAncestor(baseCommit!, mergeBase) ? mergeBase : baseCommit!)
        : mergeBase
      if (base) {
        for (const file of names(await gitRaw(worktreePath, ["diff", "--name-only", "-z", `${base}..HEAD`]), "\0")) files.add(file)
      }
    }
    const current = await dirtyPaths(worktreePath)
    const known = baseline ? current.filter((path) => path in baseline.dirty) : []
    const hashes = known.length ? await hashFiles(worktreePath, known) : {}
    for (const path of current) {
      // Modified before the task began and not touched since.
      if (baseline && path in baseline.dirty && hashes[path] === baseline.dirty[path]) continue
      files.add(path)
    }
  } catch (error) {
    console.warn("[project-orchestrator] changed files unavailable:", error)
  }
  return [...files].sort()
}

export interface IntegrationTaskInput {
  task: Pick<ProjectTaskView, "id" | "title" | "status">
  branch: string | null
  baseBranch: string | null
  /** Where the task's worktree started (recorded when it first ran); `files` count from it. */
  baseCommit?: string | null
  worktreePath: string | null
}

export interface IntegrationPreview {
  projectBranch: string
  projectClean: boolean
  order: Array<{ taskId: string; title: string; branch: string | null; files: string[]; uncommitted: boolean; skipReason?: string }>
  sharedFiles: Array<{ file: string; taskIds: string[] }>
  checks: string[]
}

export interface IntegrationResult extends IntegrationPreview {
  applied: true
  merged: Array<{ taskId: string; commit?: string }>
  failed: Array<{ taskId: string; reason: string }>
  checkResults: Array<{ command: string; ok: boolean; output: string }>
}

/** Project typecheck/test commands, from package.json scripts when present. */
export function detectCheckCommands(projectPath: string): string[] {
  const pkgPath = join(projectPath, "package.json")
  if (!existsSync(pkgPath)) return []
  try {
    const scripts = (JSON.parse(readFileSync(pkgPath, "utf8")).scripts ?? {}) as Record<string, string>
    const runner = existsSync(join(projectPath, "bun.lock")) || existsSync(join(projectPath, "bun.lockb"))
      ? "bun run"
      : existsSync(join(projectPath, "pnpm-lock.yaml"))
        ? "pnpm run"
        : existsSync(join(projectPath, "yarn.lock"))
          ? "yarn"
          : "npm run"
    const picks = ["typecheck", "ts:check", "check-types", "lint", "test"].filter((name) => scripts[name])
    // Prefer one type check script.
    const typeScript = picks.find((n) => ["typecheck", "ts:check", "check-types"].includes(n))
    const ordered = [
      ...(typeScript ? [typeScript] : []),
      ...picks.filter((n) => n === "test"),
    ]
    return ordered.map((name) => `${runner} ${name}`)
  } catch {
    return []
  }
}

/**
 * Why a check failed, for the agent that reads the result: the command's own
 * output, or the reason it never ran. A missing binary has no output at all
 * (stderr is an empty string), so it is named explicitly.
 */
export function describeCheckFailure(projectPath: string, command: string, error: unknown): string {
  const e = error as { stdout?: string; stderr?: string; message?: string; code?: unknown }
  if (e.code === "ENOENT") {
    if (!existsSync(projectPath)) return `project folder not found: ${projectPath}`
    return `command not found: ${command.split(" ")[0]} (not installed in the environment Gora runs project checks in)`
  }
  return `${e.stdout ?? ""}\n${e.stderr || e.message || ""}`.trim().slice(-3_000)
}

/** One project check (`pnpm run typecheck`, `npm run test`, ...) in the project folder. */
export async function runProjectCheck(projectPath: string, command: string): Promise<IntegrationResult["checkResults"][number]> {
  const [cmd, ...args] = command.split(" ")
  try {
    const { stdout, stderr } = await execWithShellEnv(cmd!, args, {
      cwd: projectPath,
      timeout: CHECK_TIMEOUT_MS,
      maxBuffer: 20 * 1024 * 1024,
    })
    return { command, ok: true, output: `${stdout}\n${stderr}`.trim().slice(-3_000) }
  } catch (error) {
    return { command, ok: false, output: describeCheckFailure(projectPath, command, error) }
  }
}

export async function previewIntegration(
  projectPath: string,
  tasks: IntegrationTaskInput[],
): Promise<IntegrationPreview> {
  const projectBranch = await git(projectPath, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD")
  const projectClean = (await git(projectPath, ["status", "--porcelain"]).catch(() => "x")) === ""
  const order: IntegrationPreview["order"] = []
  for (const item of tasks) {
    const files = await getTaskChangedFiles(item.worktreePath, item.baseBranch ?? projectBranch, null, item.baseCommit)
    const uncommitted = item.worktreePath && existsSync(item.worktreePath)
      ? (await git(item.worktreePath, ["status", "--porcelain"]).catch(() => "")) !== ""
      : false
    let skipReason: string | undefined
    if (!item.branch || !item.worktreePath || item.worktreePath === projectPath) {
      skipReason = "Task ran in the project folder (no worktree branch); its changes are already there."
    } else if (item.task.status !== "done") {
      skipReason = `Task is ${item.task.status}, not done.`
    } else if (files.length === 0) {
      skipReason = "No changes."
    }
    order.push({ taskId: item.task.id, title: item.task.title, branch: item.branch, files, uncommitted, ...(skipReason ? { skipReason } : {}) })
  }
  return {
    projectBranch,
    projectClean,
    order,
    sharedFiles: findSharedFiles(order.filter((o) => !o.skipReason).map((o) => ({ taskId: o.taskId, files: o.files }))),
    checks: detectCheckCommands(projectPath),
  }
}

/**
 * Merge finished task branches into the project's current branch, one by one.
 * Uncommitted task work is committed on the task branch first. A conflicting
 * merge is aborted and reported; nothing is pushed and hooks are not skipped.
 */
export async function applyIntegration(
  projectPath: string,
  tasks: IntegrationTaskInput[],
  options: { runChecks?: boolean } = {},
): Promise<IntegrationResult | IntegrationPreview & { applied: false; reason: string }> {
  const preview = await previewIntegration(projectPath, tasks)
  if (!preview.projectClean) {
    return {
      ...preview,
      applied: false,
      reason: "The project folder has uncommitted changes. Commit or stash them before integrating.",
    }
  }
  const merged: IntegrationResult["merged"] = []
  const failed: IntegrationResult["failed"] = []
  for (const item of preview.order) {
    if (item.skipReason || !item.branch) continue
    const input = tasks.find((t) => t.task.id === item.taskId)!
    try {
      if (item.uncommitted && input.worktreePath) {
        await git(input.worktreePath, ["add", "-A"])
        await git(input.worktreePath, [...(await identityArgs(input.worktreePath)), "commit", "-m", `task: ${item.title}`])
      }
      await git(projectPath, [...(await identityArgs(projectPath)), "merge", "--no-ff", "--no-edit", item.branch], 5 * 60_000)
      merged.push({ taskId: item.taskId, commit: await git(projectPath, ["rev-parse", "HEAD"]).catch(() => undefined) })
    } catch (error) {
      await git(projectPath, ["merge", "--abort"]).catch(() => undefined)
      failed.push({ taskId: item.taskId, reason: error instanceof Error ? error.message.slice(0, 2_000) : String(error) })
    }
  }
  const checkResults: IntegrationResult["checkResults"] = []
  if (options.runChecks !== false && merged.length > 0) {
    for (const command of preview.checks) checkResults.push(await runProjectCheck(projectPath, command))
  }
  return { ...preview, applied: true, merged, failed, checkResults }
}

export interface DependencyWork {
  title: string
  branch: string | null
  worktreePath: string | null
  /** A run of the task is still live: its leftover edits are not committed. */
  live?: boolean
}

export interface DependencyMergeResult {
  merged: string[]
  failed: Array<{ title: string; branch: string; reason: string }>
  /** Prerequisites whose finished-but-uncommitted changes were committed on their branch just before the merge. */
  autoCommitted: string[]
  /** Prerequisites with changes still uncommitted in their worktree because committing them failed (not part of the merge). */
  uncommitted: Array<{ title: string; worktreePath: string }>
  /** Prerequisites with no branch of their own (they worked in the project folder). */
  withoutBranch: string[]
}

const INSTALL_LOCKFILES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock"])
const AUTO_COMMIT_MAX_FILE_BYTES = 5 * 1024 * 1024
const SECRET_FILE = /(?:^|\/)(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|keystore)|id_(?:rsa|ed25519|ecdsa)|\.npmrc|credentials(?:\.json)?)$/i

/** Untracked install lockfiles (a tracked one is a real change) as pathspec excludes. */
async function untrackedLockfileExcludes(cwd: string): Promise<string[]> {
  const found = await git(cwd, ["ls-files", "--others", "--exclude-standard", "--", "."]).catch(() => "")
  return found.split("\n").filter((file) => INSTALL_LOCKFILES.has(file)).map((file) => `:(exclude)${file}`)
}

/**
 * Commit a finished prerequisite's leftover edits on its branch. Refuses (and unstages) when the staged set holds
 * something that must not travel into other tasks and, through them, into main: env or key files, symlinks, huge files.
 */
async function commitFinishedWork(worktreePath: string, title: string, leftovers: string[]): Promise<boolean> {
  try {
    await git(worktreePath, ["add", "-A", "--", ".", ":(exclude).gora", ...leftovers])
    const staged = await gitRaw(worktreePath, ["diff", "--cached", "--raw", "-z", "--no-renames"])
    // -z --raw: ":mode mode sha sha status\0path\0" pairs
    const parts = staged.split("\0").filter(Boolean)
    for (let index = 0; index + 1 < parts.length; index += 2) {
      const meta = parts[index]!.split(" ")
      const file = parts[index + 1]!
      const mode = meta[1] ?? ""
      let tooBig = false
      try { tooBig = statSync(join(worktreePath, file)).size > AUTO_COMMIT_MAX_FILE_BYTES } catch { /* deleted file */ }
      if (mode === "120000" || SECRET_FILE.test(file) || tooBig) {
        await git(worktreePath, ["reset", "-q"]).catch(() => "")
        return false
      }
    }
    if (!parts.length) return false
    await git(worktreePath, [
      ...(await identityArgs(worktreePath)),
      "commit", "--no-verify", "-m", `task: ${title.slice(0, 120)} (finished changes committed automatically before a dependent task started)`,
    ], 60_000)
    return true
  } catch {
    await git(worktreePath, ["reset", "-q"]).catch(() => "")
    return false
  }
}

/**
 * Bring the finished work of a task's prerequisites into its own worktree
 * before it starts (a local merge on the task's branch, nothing is pushed and
 * main is untouched), so a dependent task builds on what it waited for. A
 * merge that conflicts is aborted and reported: the agent then merges it itself.
 */
export async function mergeDependencyWork(cwd: string, works: readonly DependencyWork[]): Promise<DependencyMergeResult> {
  const result: DependencyMergeResult = { merged: [], failed: [], autoCommitted: [], uncommitted: [], withoutBranch: [] }
  for (const work of works) {
    if (!work.branch) {
      result.withoutBranch.push(work.title)
      continue
    }
    if (work.worktreePath && existsSync(work.worktreePath)) {
      // Gora's own folder and install lockfiles are never the prerequisite's work.
      const leftovers = await untrackedLockfileExcludes(work.worktreePath)
      const dirty = await git(work.worktreePath, ["status", "--porcelain", "--", ".", ":(exclude).gora", ...leftovers]).catch(() => "")
      if (dirty) {
        if (work.live) {
          // A run of that task is still going: its edits are not finished, so they are not committed under it.
          result.uncommitted.push({ title: work.title, worktreePath: work.worktreePath })
        } else if (await commitFinishedWork(work.worktreePath, work.title, leftovers)) {
          result.autoCommitted.push(work.title)
        } else {
          result.uncommitted.push({ title: work.title, worktreePath: work.worktreePath })
        }
      }
    }
    try {
      await git(cwd, [
        "-c", "user.name=Gora", "-c", "user.email=gora@localhost",
        "merge", "--no-edit", "-m", `Merge ${work.branch} (prerequisite task: ${work.title.slice(0, 80)})`, work.branch,
      ])
      result.merged.push(work.title)
    } catch (error) {
      await git(cwd, ["merge", "--abort"]).catch(() => "")
      result.failed.push({ title: work.title, branch: work.branch, reason: error instanceof Error ? error.message.split("\n")[0]!.slice(0, 200) : "merge failed" })
    }
  }
  return result
}

/** The note a dependent task's first prompt carries about what was merged into its worktree. */
export function describeDependencyMerge(result: DependencyMergeResult): string | null {
  const parts: string[] = []
  if (result.merged.length) parts.push(`The finished work of the tasks you depend on was merged into this worktree: ${result.merged.map(title => `"${title}"`).join(", ")}. Build on it.`)
  for (const item of result.failed) parts.push(`Merging "${item.title}" (branch ${item.branch}) conflicted and was aborted (${item.reason}). Run git merge ${item.branch} yourself and resolve it before you rely on that work.`)
  if (result.autoCommitted.length) parts.push(`${result.autoCommitted.map(title => `"${title}"`).join(", ")} had finished but uncommitted changes; they were committed on its branch and are included above.`)
  for (const item of result.uncommitted) parts.push(`"${item.title}" left uncommitted changes in ${item.worktreePath}; they are not in your worktree. Read them there if you need them.`)
  if (result.withoutBranch.length) parts.push(`${result.withoutBranch.map(title => `"${title}"`).join(", ")} worked without a branch of its own; its changes are in the project folder.`)
  return parts.length ? parts.join(" ") : null
}
