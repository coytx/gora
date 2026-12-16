/**
 * Deleting projects, optionally with their folders (`projects.delete` / `projects.deleteMany`,
 * «Также удалить папки проектов с диска»).
 *
 * Without folders this is what it always was: the project row goes, its chats cascade, every folder stays.
 * With folders, each folder goes to the Files trash (`fileManager.trash`: a rename, kept 30 days, restorable),
 * never `rm`. Only a folder the file manager serves can go there; anything else stays on disk:
 *
 *  - a folder outside the Files roots («outside»: e.g. ~/.gora/worktrees, a Mac path) is skipped, not hard-deleted;
 *  - a symbolic link (the project path itself, or an ancestor that makes it land elsewhere) is refused;
 *  - a protected root (`/`, the Files tree and its roots, `/srv/gora/files/workspaces`, the approved and projects
 *    roots, the Home workspace, the profile, the home folder) is refused, and so is any folder containing one;
 *  - a folder that holds another project or another project's chat worktree is refused;
 *  - a project with running tasks or runs keeps everything (folders and the project) and is reported as busy.
 *
 * The project's chat worktrees follow the same rules; a worktree inside the project folder goes with it.
 */
import { lstat, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { and, eq, inArray } from "drizzle-orm"
import type { FileManager } from "../../../server/file-manager/core"
import { getRuntime } from "../../runtime"
import { chats, getDatabase, projects, projectTasks, runs } from "../db"
import { approvedProjectRootCandidates, filesRootPath, homeWorkspacePath, projectsRoot } from "../project-roots"

/** Task statuses that still run a process (needs_input waits for the owner and runs nothing). */
export const BLOCKING_TASK_STATUSES = ["queued", "running", "stalled"] as const
export const BLOCKING_RUN_STATUSES = ["accepted", "running"] as const
/** The server's shared projects folder: never deleted, whatever the configuration says. */
export const SHARED_WORKSPACES_DIR = "/srv/gora/files/workspaces"

export type FolderRefusal = "root" | "parent" | "symlink" | "not_directory"

export type FolderPlan =
  /** Goes to the Files trash under `drivePath`. */
  | { state: "trash"; path: string; drivePath: string }
  /** Outside the Files roots: stays on disk. */
  | { state: "outside"; path: string }
  | { state: "missing"; path: string }
  /** A worktree inside the project folder: follows the folder. */
  | { state: "within"; path: string }
  | { state: "refused"; path: string; reason: FolderRefusal }

export interface ProjectBusy {
  /** Titles of running orchestrator tasks */
  tasks: string[]
  /** Names of chats with a run in progress (task chats are named by their task) */
  chats: string[]
}

export interface ProjectDeletePlan {
  id: string
  name: string
  path: string
  folder: FolderPlan
  worktrees: FolderPlan[]
  busy: ProjectBusy
}

export type ProjectFolderOutcome = "trashed" | "kept" | "outside" | "missing" | "refused"

export interface ProjectDeleteResult {
  id: string
  name: string | null
  status: "deleted" | "busy" | "not_found" | "failed"
  /** What became of the folder; null when the project was not deleted. */
  folder: ProjectFolderOutcome | null
  refusal?: FolderRefusal
  worktreesTrashed: number
  worktreesKept: number
  busy?: ProjectBusy
  error?: string
}

export interface ProjectDeleteDeps {
  /** The Files manager, or null where there is none (local mode): every folder then stays on disk. */
  fileManager: () => FileManager | null
  /** Throws when the caller may not trash this drive path (device role and file scope). */
  authorizeTrash?: (drivePath: string) => void
}

const within = (root: string, path: string): boolean => {
  const rel = relative(root, path)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
}

async function realOrNull(path: string): Promise<string | null> {
  try { return await realpath(path) } catch { return null }
}

/** Folders that are never deleted, nor anything that contains them (real paths). */
async function protectedRoots(fm: FileManager | null): Promise<string[]> {
  const { paths } = getRuntime().host
  const files = filesRootPath()
  const candidates = [
    "/", SHARED_WORKSPACES_DIR, dirname(SHARED_WORKSPACES_DIR),
    files, join(files, "workspaces"), join(files, "library"),
    ...approvedProjectRootCandidates(), projectsRoot(), homeWorkspacePath(),
    paths.home, paths.userData, paths.profileRoot, paths.data, homedir(),
    ...(fm ? [fm.filesRoot, ...fm.roots().map((root) => join(fm.filesRoot, root.id))] : []),
  ].filter((path): path is string => typeof path === "string" && path.length > 0)
  const reals = await Promise.all(candidates.map(async (path) => (await realOrNull(path)) ?? resolve(path)))
  return [...new Set(reals)]
}

interface Guard {
  fm: FileManager | null
  roots: string[]
  /** Real folders of other projects and of their chat worktrees */
  others: string[]
}

/** What deleting `rawPath` would do, judged on real paths. */
async function classifyFolder(rawPath: string, guard: Guard): Promise<FolderPlan> {
  const path = resolve(rawPath)
  let info
  try { info = await lstat(path) } catch { return { state: "missing", path } }
  if (info.isSymbolicLink()) return { state: "refused", path, reason: "symlink" }
  if (!info.isDirectory()) return { state: "refused", path, reason: "not_directory" }
  const real = await realOrNull(path)
  if (!real) return { state: "missing", path }
  // The entry itself is no link (above); its real path must be that very entry under the real parent
  const parent = await realOrNull(dirname(path))
  if (!parent || join(parent, basename(path)) !== real) return { state: "refused", path, reason: "symlink" }
  for (const root of guard.roots) {
    if (real === root) return { state: "refused", path, reason: "root" }
    if (within(real, root)) return { state: "refused", path, reason: "parent" }
  }
  if (guard.others.some((other) => within(real, other))) return { state: "refused", path, reason: "parent" }
  const drivePath = guard.fm ? await guard.fm.drivePathOf(real) : null
  if (!drivePath) return { state: "outside", path: real }
  if (!drivePath.includes("/")) return { state: "refused", path, reason: "root" }
  return { state: "trash", path: real, drivePath }
}

/** A chat's own worktree folder (has a branch and is not the project folder itself). */
const worktreeOf = (chat: { worktreePath: string | null; branch: string | null }, projectPath: string): string | null =>
  chat.worktreePath && chat.branch && resolve(chat.worktreePath) !== resolve(projectPath) ? chat.worktreePath : null

export function busyOf(projectId: string, chatRows: Array<{ id: string; name: string | null }>): ProjectBusy {
  const db = getDatabase()
  const tasks = db.select({ title: projectTasks.title, taskChatId: projectTasks.taskChatId }).from(projectTasks)
    .where(and(eq(projectTasks.projectId, projectId), inArray(projectTasks.status, [...BLOCKING_TASK_STATUSES]))).all()
  const chatIds = chatRows.map((chat) => chat.id)
  const running = chatIds.length === 0 ? [] : db.select({ chatId: runs.chatId }).from(runs)
    .where(and(inArray(runs.chatId, chatIds), inArray(runs.status, [...BLOCKING_RUN_STATUSES]))).all()
  const taskChats = new Set(tasks.map((task) => task.taskChatId))
  const runningChats = new Set(running.map((run) => run.chatId).filter((id) => !taskChats.has(id)))
  return {
    tasks: tasks.map((task) => task.title),
    chats: chatRows.filter((chat) => runningChats.has(chat.id)).map((chat) => chat.name?.trim() || chat.id),
  }
}

export const isBusy = (busy: ProjectBusy): boolean => busy.tasks.length > 0 || busy.chats.length > 0

/**
 * The plan for each listed project that exists (side-effect free: the dialog shows it before anything happens).
 * Projects deleted together may sit inside each other's folder: `leaving` names those that will be gone (default:
 * the listed ones without running tasks or runs).
 */
export async function planProjectDeletes(ids: readonly string[], deps: ProjectDeleteDeps, options: { leaving?: ReadonlySet<string> } = {}): Promise<ProjectDeletePlan[]> {
  const db = getDatabase()
  const fm = deps.fileManager()
  const allProjects = db.select({ id: projects.id, name: projects.name, path: projects.path }).from(projects).all()
  const allChats = db.select({ id: chats.id, name: chats.name, projectId: chats.projectId, worktreePath: chats.worktreePath, branch: chats.branch }).from(chats).all()
  const chatsOf = (projectId: string) => allChats.filter((chat) => chat.projectId === projectId)
  const busyById = new Map([...new Set(ids)].filter((id) => allProjects.some((row) => row.id === id)).map((id) => [id, busyOf(id, chatsOf(id))]))
  // A busy project stays, so it counts as staying registered
  const leaving = options.leaving ?? new Set([...busyById].filter(([, busy]) => !isBusy(busy)).map(([id]) => id))
  const pathOf = new Map(allProjects.map((project) => [project.id, project.path]))
  // What stays registered after this batch: its folders must not be inside a deleted one
  const otherPaths = [
    ...allProjects.filter((project) => !leaving.has(project.id)).map((project) => project.path),
    ...allChats.filter((chat) => !leaving.has(chat.projectId)).map((chat) => worktreeOf(chat, pathOf.get(chat.projectId) ?? "")).filter((path): path is string => path !== null),
  ]
  const others = (await Promise.all(otherPaths.map((path) => realOrNull(path)))).filter((path): path is string => path !== null)
  const guard: Guard = { fm, roots: await protectedRoots(fm), others }

  const plans: ProjectDeletePlan[] = []
  for (const id of [...new Set(ids)]) {
    const project = allProjects.find((row) => row.id === id)
    if (!project) continue
    const chatRows = chatsOf(id)
    const folder = await classifyFolder(project.path, guard)
    const projectReal = folder.state === "missing" ? null : await realOrNull(project.path)
    const worktrees: FolderPlan[] = []
    for (const chat of chatRows) {
      const worktree = worktreeOf(chat, project.path)
      if (!worktree) continue
      const real = await realOrNull(worktree)
      if (real && projectReal && within(projectReal, real)) { worktrees.push({ state: "within", path: real }); continue }
      // A worktree never takes the project folder with it
      worktrees.push(await classifyFolder(worktree, projectReal ? { ...guard, others: [...guard.others, projectReal] } : guard))
    }
    plans.push({ id, name: project.name, path: project.path, folder, worktrees, busy: busyById.get(id)! })
  }
  return plans
}

const refusalOf = (plan: FolderPlan): FolderRefusal | undefined => (plan.state === "refused" ? plan.reason : undefined)

/**
 * Delete the listed projects, one result per id (in order). `deleteFolders: false` keeps every folder (the old
 * behaviour); `true` moves folders to the Files trash under the rules above.
 */
export async function deleteProjects(
  ids: readonly string[],
  options: { deleteFolders: boolean },
  deps: ProjectDeleteDeps,
): Promise<ProjectDeleteResult[]> {
  const db = getDatabase()
  const unique = [...new Set(ids)]
  const fm = options.deleteFolders ? deps.fileManager() : null
  const leaving = options.deleteFolders
    ? new Set((await planProjectDeletes(unique, deps)).filter((plan) => !isBusy(plan.busy)).map((plan) => plan.id))
    : new Set<string>()
  const results: ProjectDeleteResult[] = []

  for (const id of unique) {
    const project = db.select({ id: projects.id, name: projects.name, path: projects.path }).from(projects).where(eq(projects.id, id)).get()
    if (!project) {
      results.push({ id, name: null, status: "not_found", folder: null, worktreesTrashed: 0, worktreesKept: 0 })
      continue
    }
    if (!options.deleteFolders) {
      const worktreesKept = db.select({ worktreePath: chats.worktreePath, branch: chats.branch }).from(chats).where(eq(chats.projectId, id)).all()
        .filter((chat) => worktreeOf(chat, project.path) !== null).length
      db.delete(projects).where(eq(projects.id, id)).run()
      results.push({ id, name: project.name, status: "deleted", folder: "kept", worktreesTrashed: 0, worktreesKept })
      continue
    }
    // Planned right before it runs: an earlier project of the batch may have taken this folder with it
    const plan = (await planProjectDeletes([id], deps, { leaving }))[0]!
    if (isBusy(plan.busy)) {
      results.push({ id, name: project.name, status: "busy", folder: null, worktreesTrashed: 0, worktreesKept: 0, busy: plan.busy })
      continue
    }
    try {
      const toTrash = [...plan.worktrees, plan.folder].filter((item): item is Extract<FolderPlan, { state: "trash" }> => item.state === "trash")
      // Every path is authorized before the first one moves
      for (const item of toTrash) deps.authorizeTrash?.(item.drivePath)
      if (toTrash.length > 0 && !fm) throw new Error("Files are not available on this runtime")
      let worktreesTrashed = 0
      let worktreesKept = 0
      for (const worktree of plan.worktrees) {
        if (worktree.state === "trash") { await fm!.trash({ paths: [worktree.drivePath] }); worktreesTrashed++ }
        else if (worktree.state !== "within" && worktree.state !== "missing") worktreesKept++
      }
      const inside = plan.worktrees.filter((worktree) => worktree.state === "within").length
      let folder: ProjectFolderOutcome
      if (plan.folder.state === "trash") {
        await fm!.trash({ paths: [plan.folder.drivePath] })
        folder = "trashed"
        worktreesTrashed += inside
      } else {
        folder = plan.folder.state === "within" ? "kept" : plan.folder.state
        if (plan.folder.state !== "missing") worktreesKept += inside
      }
      db.delete(projects).where(eq(projects.id, id)).run()
      results.push({ id, name: project.name, status: "deleted", folder, refusal: refusalOf(plan.folder), worktreesTrashed, worktreesKept })
    } catch (error) {
      results.push({
        id, name: project.name, status: "failed", folder: null, worktreesTrashed: 0, worktreesKept: 0,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return results
}
