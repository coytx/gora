/**
 * «Удалить навсегда»: delete projects completely (`projects.purgeMany`), unlike the trash delete of delete.ts.
 *
 * It removes, for each project: the project row with everything under it (chats, sub-chats, tasks, questions, runs
 * and their events: foreign keys cascade), its runtime keys (`hub_runtime`: marks, results, pins, order), its
 * assets and uploads (rows and bytes), its automations, the folder of its repo with the git history, every agent
 * worktree of it, its task-artifacts and the Docker containers and volumes labelled `gora.project=<id>`.
 *
 * It is a job: the facts of each project (name, folder, chat ids, worktree folders) are snapshotted into
 * `hub_runtime` (`projects.purge.jobs`) before the first deletion and every step is written down when it is done, so
 * a restart resumes the job (resumeProjectPurges) and a repeated step finds nothing left to do. Every disk removal
 * passes purge-guard.ts right before it happens. A project with a running task or run is refused, and so is one
 * that is the Gora repo, the hub's home or anything that holds them.
 */
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readdir, rm, rmdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { eq, inArray } from "drizzle-orm"
import { PROTECTED_AUTOMATION_PROJECTS } from "../../../shared/automations/types"
import { resolveInsideRootSync } from "../assets/confine"
import { getRuntime } from "../../runtime"
import { automations, chats, getDatabase, getSqlite, projects, projectTasks, subChats } from "../db"
import { getJson, setJson } from "../db/kv"
import { homeWorkspacePath } from "../project-roots"
import { artifactsRoot } from "../project-workspace/artifacts"
import { busyOf, isBusy, SHARED_WORKSPACES_DIR, type ProjectBusy } from "./delete"
import { judgePurgePath, type PurgeRefusal, type PurgeVerdict } from "./purge-guard"

export const PURGE_JOBS_KEY = "projects.purge.jobs"
/** Finished jobs kept for the log. */
const KEEP_JOBS = 20
const LOG_LINES_MAX = 60
export const DOCKER_PROJECT_LABEL = "gora.project"
/** Runtime keys that hold lists of project ids and are cleaned instead of deleted. */
const ID_LIST_KEYS = ["projects.pinned", "projects.sidebarOrder", "project-orchestrator:archived-projects"]

export const PURGE_STEPS = ["preview", "automations", "database", "runtime", "assets", "worktrees", "artifacts", "docker", "folder"] as const
export type PurgeStep = (typeof PURGE_STEPS)[number]
export type PurgeStepState = "done" | "skipped" | "failed"
export type PurgeItemStatus = "pending" | "done" | "failed"

export interface PurgeItem {
  id: string
  name: string
  path: string
  chatIds: string[]
  subChatIds: string[]
  taskIds: string[]
  /** Chat and branch worktree folders, as found when the job began */
  worktrees: string[]
  iconAssetId: string | null
  steps: Partial<Record<PurgeStep, PurgeStepState>>
  status: PurgeItemStatus
  /** What the job removed or kept, one line each */
  log: string[]
  error?: string
}

export interface PurgeJob {
  id: string
  startedAt: number
  finishedAt: number | null
  items: PurgeItem[]
}

export interface PurgeRoots {
  workspaces: string
  worktrees: string
  artifacts: string
  assets: string
}

export interface PurgeDeps {
  roots: () => PurgeRoots
  /** Paths never removed (the Gora repo, the hub's home) */
  protectedPaths: () => string[]
  /** Project ids that are never purged */
  protectedProjectIds: () => readonly string[]
  /** Worktree folders of a repo (`git worktree list`); [] when it is no repo */
  listWorktrees: (repo: string) => Promise<string[]>
  /** Run docker; null where there is no docker */
  docker: ((args: string[]) => Promise<string>) | null
  stopPreviews: (ids: string[]) => Promise<void>
  now: () => number
  log: (line: string) => void
}

export function defaultPurgeDeps(overrides: Partial<PurgeDeps> = {}): PurgeDeps {
  return {
    roots: () => {
      const { paths } = getRuntime().host
      return {
        workspaces: process.env.GORA_PURGE_WORKSPACES?.trim() || SHARED_WORKSPACES_DIR,
        worktrees: join(paths.home, ".gora", "worktrees"),
        artifacts: artifactsRoot(),
        assets: paths.assets,
      }
    },
    protectedPaths: () => {
      const extra = (process.env.GORA_PURGE_PROTECT ?? "").split(":").map((item) => item.trim()).filter(Boolean)
      let home: string | null = null
      try { home = homeWorkspacePath() } catch { /* no runtime path */ }
      const appRoot = (() => { try { return getRuntime().host.resources.appRoot } catch { return null } })()
      return [join(process.env.GORA_PURGE_WORKSPACES?.trim() || SHARED_WORKSPACES_DIR, "gora"), ...(home ? [home] : []), ...(appRoot ? [appRoot] : []), ...extra]
    },
    protectedProjectIds: () => [
      ...PROTECTED_AUTOMATION_PROJECTS,
      ...(process.env.GORA_PURGE_PROTECT_IDS ?? "").split(",").map((item) => item.trim()).filter(Boolean),
    ],
    listWorktrees: (repo) => new Promise((resolve) => {
      execFile("git", ["-C", repo, "worktree", "list", "--porcelain"], { timeout: 20_000, windowsHide: true }, (error, stdout) => {
        if (error) { resolve([]); return }
        const paths = stdout.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length).trim())
        // The first entry is the repo itself
        resolve(paths.slice(1))
      })
    }),
    docker: (args) => new Promise((resolve, reject) => {
      execFile("docker", args, { timeout: 60_000, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
    }),
    stopPreviews: async (ids) => {
      const { getPreviewRunner } = await import("../preview-runner")
      await getPreviewRunner().stopProjects(ids)
    },
    now: () => Date.now(),
    log: (line) => console.log(`[projects-purge] ${line}`),
    ...overrides,
  }
}

// ── what the dialog shows ────────────────────────────────────────────────────────────────────────────

export type PurgeBlock = "protected" | PurgeRefusal | "busy"

export interface PurgePlanItem {
  id: string
  name: string
  path: string
  /** Why this project cannot be purged; null when it can */
  blocked: PurgeBlock | null
  busy: ProjectBusy
  /** The folder is outside the allowed roots: the project goes, the folder stays */
  folderKept: PurgeRefusal | null
  folderExists: boolean
  counts: { chats: number; tasks: number; worktrees: number; automations: number; artifacts: boolean }
}

/** The folder name artifacts.ts gives a project id. */
const safeName = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, "_")

/** Refusals that stop the whole project (it is, or holds, something that must stay); the others only keep the folder. */
const HARD_REFUSALS: ReadonlySet<PurgeRefusal> = new Set(["protected", "holds_protected", "root", "symlink"])

function snapshotOf(id: string): Omit<PurgeItem, "steps" | "status" | "log" | "worktrees"> | null {
  const db = getDatabase()
  const project = db.select({ id: projects.id, name: projects.name, path: projects.path, iconAssetId: projects.iconAssetId }).from(projects).where(eq(projects.id, id)).get()
  if (!project) return null
  const chatRows = db.select({ id: chats.id }).from(chats).where(eq(chats.projectId, id)).all()
  const chatIds = chatRows.map((row) => row.id)
  const subChatIds = chatIds.length === 0 ? [] : db.select({ id: subChats.id }).from(subChats).where(inArray(subChats.chatId, chatIds)).all().map((row) => row.id)
  const taskIds = db.select({ id: projectTasks.id }).from(projectTasks).where(eq(projectTasks.projectId, id)).all().map((row) => row.id)
  return { id, name: project.name, path: project.path, chatIds, subChatIds, taskIds, iconAssetId: project.iconAssetId ?? null }
}

/** Everything under the worktrees root that belongs to the project: its chats' worktrees and its repo's linked ones. */
async function worktreesOf(id: string, path: string, deps: PurgeDeps): Promise<string[]> {
  const roots = deps.roots()
  const chatWorktrees = getDatabase().select({ worktreePath: chats.worktreePath, branch: chats.branch }).from(chats).where(eq(chats.projectId, id)).all()
    .filter((chat) => chat.worktreePath && chat.branch && chat.worktreePath !== path).map((chat) => chat.worktreePath!)
  const linked = await deps.listWorktrees(path)
  // Only folders the guard would allow: the project folder itself is never a "worktree"
  return [...new Set([...chatWorktrees, ...linked, join(roots.worktrees, id)])].filter((item) => item !== path)
}

/** Judges the project folder: null verdict problems only keep the folder or block the project. */
async function judgeFolder(path: string, deps: PurgeDeps, others: readonly string[]): Promise<PurgeVerdict> {
  return judgePurgePath(path, { allowedRoots: [deps.roots().workspaces], protectedPaths: [...deps.protectedPaths(), ...others] })
}

export async function planProjectPurge(ids: readonly string[], deps: PurgeDeps = defaultPurgeDeps()): Promise<PurgePlanItem[]> {
  const db = getDatabase()
  const unique = [...new Set(ids)]
  const staying = db.select({ id: projects.id, path: projects.path }).from(projects).all().filter((row) => !unique.includes(row.id)).map((row) => row.path)
  const out: PurgePlanItem[] = []
  for (const id of unique) {
    const snap = snapshotOf(id)
    if (!snap) continue
    const chatRows = db.select({ id: chats.id, name: chats.name }).from(chats).where(eq(chats.projectId, id)).all()
    const busy = busyOf(id, chatRows)
    const verdict = await judgeFolder(snap.path, deps, staying)
    const automationCount = db.select({ id: automations.id }).from(automations).where(eq(automations.projectId, id)).all().length
    const worktrees = verdict.state === "refused" ? [] : (await worktreesOf(id, snap.path, deps)).filter((path) => existsSync(path))
    let block: PurgeBlock | null = null
    let folderKept: PurgeRefusal | null = null
    if (deps.protectedProjectIds().includes(id)) block = "protected"
    else if (verdict.state === "refused") { if (HARD_REFUSALS.has(verdict.reason)) block = verdict.reason; else folderKept = verdict.reason }
    if (!block && isBusy(busy)) block = "busy"
    out.push({
      id, name: snap.name, path: snap.path, blocked: block, busy, folderKept, folderExists: verdict.state === "ok",
      counts: { chats: snap.chatIds.length, tasks: snap.taskIds.length, worktrees: worktrees.length, automations: automationCount, artifacts: existsSync(join(deps.roots().artifacts, safeName(id))) },
    })
  }
  return out
}

// ── the job ──────────────────────────────────────────────────────────────────────────────────────────

function readJobs(): PurgeJob[] {
  const value = getJson<unknown>(PURGE_JOBS_KEY)
  return Array.isArray(value) ? (value as PurgeJob[]) : []
}

function writeJobs(jobs: PurgeJob[]): void {
  const running = jobs.filter((job) => job.finishedAt === null)
  const done = jobs.filter((job) => job.finishedAt !== null).slice(-KEEP_JOBS)
  setJson(PURGE_JOBS_KEY, [...done, ...running])
}

function save(job: PurgeJob): void {
  const jobs = readJobs().filter((item) => item.id !== job.id)
  jobs.push(job)
  writeJobs(jobs)
}

export function listPurgeJobs(): PurgeJob[] { return readJobs() }
export function getPurgeJob(id: string): PurgeJob | null { return readJobs().find((job) => job.id === id) ?? null }

export interface PurgeStartResult {
  jobId: string | null
  /** One entry per requested id */
  projects: Array<{ id: string; name: string | null; status: "started" | "blocked" | "not_found"; blocked?: PurgeBlock; busy?: ProjectBusy }>
}

let running: Promise<void> = Promise.resolve()

/**
 * Plans, snapshots and starts the job for the projects that may go; the others are reported with the reason. The job
 * runs in the background (`awaitDone` for tests and the CLI); its progress is in `getPurgeJob`.
 */
export async function startProjectPurge(ids: readonly string[], options: { deps?: PurgeDeps; awaitDone?: boolean } = {}): Promise<PurgeStartResult> {
  const deps = options.deps ?? defaultPurgeDeps()
  const unique = [...new Set(ids)]
  const plan = await planProjectPurge(unique, deps)
  const result: PurgeStartResult = { jobId: null, projects: [] }
  const items: PurgeItem[] = []
  for (const id of unique) {
    const entry = plan.find((item) => item.id === id)
    if (!entry) { result.projects.push({ id, name: null, status: "not_found" }); continue }
    if (entry.blocked) { result.projects.push({ id, name: entry.name, status: "blocked", blocked: entry.blocked, ...(entry.blocked === "busy" ? { busy: entry.busy } : {}) }); continue }
    const snap = snapshotOf(id)!
    items.push({ ...snap, worktrees: await worktreesOf(id, snap.path, deps), steps: {}, status: "pending", log: [] })
    result.projects.push({ id, name: entry.name, status: "started" })
  }
  if (items.length === 0) return result
  const job: PurgeJob = { id: `purge-${deps.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, startedAt: deps.now(), finishedAt: null, items }
  save(job)
  result.jobId = job.id
  deps.log(`job ${job.id}: ${items.map((item) => `${item.name} (${item.id})`).join(", ")}`)
  const done = (running = running.then(() => runJob(job, deps)).catch((error) => deps.log(`job ${job.id} crashed: ${error instanceof Error ? error.message : String(error)}`)))
  if (options.awaitDone) await done
  return result
}

/** Called at startup: continues the jobs a restart interrupted. */
export function resumeProjectPurges(deps: PurgeDeps = defaultPurgeDeps()): Promise<void> {
  const open = readJobs().filter((job) => job.finishedAt === null)
  for (const job of open) {
    deps.log(`resuming job ${job.id}`)
    running = running.then(() => runJob(job, deps)).catch((error) => deps.log(`job ${job.id} crashed: ${error instanceof Error ? error.message : String(error)}`))
  }
  return running
}

async function runJob(job: PurgeJob, deps: PurgeDeps): Promise<void> {
  for (const item of job.items) {
    if (item.status === "done") continue
    item.error = undefined
    for (const step of PURGE_STEPS) {
      if (item.steps[step]) continue
      try {
        const note = await runStep(step, item, deps)
        item.steps[step] = note.state
        if (note.line) logItem(item, deps, `${step}: ${note.line}`)
      } catch (error) {
        item.steps[step] = "failed"
        item.error = `${step}: ${error instanceof Error ? error.message : String(error)}`
        logItem(item, deps, `${step} failed: ${error instanceof Error ? error.message : String(error)}`)
        break
      }
      save(job)
    }
    // A failed step is tried again by the next resume; the other projects go on
    const failed = Object.values(item.steps).includes("failed") || PURGE_STEPS.some((step) => !item.steps[step])
    item.status = failed ? "failed" : "done"
    // Forget failed steps so a resume retries them
    for (const step of PURGE_STEPS) if (item.steps[step] === "failed") delete item.steps[step]
    save(job)
  }
  job.finishedAt = deps.now()
  save(job)
  deps.log(`job ${job.id} finished: ${job.items.filter((item) => item.status === "done").length}/${job.items.length} projects removed`)
}

function logItem(item: PurgeItem, deps: PurgeDeps, line: string): void {
  item.log = [...item.log, line].slice(-LOG_LINES_MAX)
  deps.log(`${item.id} ${item.name}: ${line}`)
}

type StepNote = { state: PurgeStepState; line?: string }

/** Removes one folder when the guard allows it. */
async function removeFolder(path: string, allowedRoots: string[], deps: PurgeDeps, others: readonly string[] = []): Promise<StepNote & { removed: boolean }> {
  const verdict = await judgePurgePath(path, { allowedRoots, protectedPaths: [...deps.protectedPaths(), ...others] })
  if (verdict.state === "missing") return { state: "skipped", removed: false }
  if (verdict.state === "refused") return { state: "skipped", removed: false, line: `kept ${path} (${verdict.reason})` }
  await rm(verdict.real, { recursive: true, force: true })
  return { state: "done", removed: true, line: `removed ${verdict.real}` }
}

async function runStep(step: PurgeStep, item: PurgeItem, deps: PurgeDeps): Promise<StepNote> {
  const db = getDatabase()
  const sqlite = getSqlite()
  const roots = deps.roots()
  const allIds = [item.id, ...item.chatIds, ...item.subChatIds, ...item.taskIds].filter((id) => id.length >= 8)
  switch (step) {
    case "preview":
      await deps.stopPreviews([item.id])
      return { state: "done" }
    case "automations": {
      const rows = db.select({ id: automations.id }).from(automations).where(eq(automations.projectId, item.id)).all()
      if (rows.length > 0) db.delete(automations).where(eq(automations.projectId, item.id)).run()
      return { state: rows.length > 0 ? "done" : "skipped", line: rows.length > 0 ? `${rows.length} automations` : undefined }
    }
    case "database": {
      // A run or task that began after the plan keeps the project: the job stops here for this project
      const exists = db.select({ id: projects.id }).from(projects).where(eq(projects.id, item.id)).get()
      if (!exists) return { state: "skipped" }
      const chatRows = db.select({ id: chats.id, name: chats.name }).from(chats).where(eq(chats.projectId, item.id)).all()
      const busy = busyOf(item.id, chatRows)
      if (isBusy(busy)) throw new Error(`busy: ${[...busy.tasks, ...busy.chats].join(", ")}`)
      db.delete(projects).where(eq(projects.id, item.id)).run()
      return { state: "done", line: `project row, ${item.chatIds.length} chats, ${item.taskIds.length} tasks with their runs` }
    }
    case "runtime": {
      let removed = 0
      sqlite.transaction(() => {
        removed = Number((sqlite.prepare("DELETE FROM hub_runtime WHERE EXISTS (SELECT 1 FROM json_each(?) AS j WHERE instr(hub_runtime.key, j.value) > 0)").run(JSON.stringify(allIds)) as { changes?: number }).changes ?? 0)
        for (const key of ID_LIST_KEYS) {
          const value = getJson<unknown>(key)
          if (value === null) continue
          const cleaned = stripIds(value, new Set([item.id]))
          if (JSON.stringify(cleaned) !== JSON.stringify(value)) setJson(key, cleaned)
        }
      })()
      return { state: removed > 0 ? "done" : "skipped", line: removed > 0 ? `${removed} runtime keys` : undefined }
    }
    case "assets": {
      const owners = JSON.stringify(allIds)
      const rows = sqlite.prepare("SELECT id, relative_path AS rel FROM assets WHERE (owner_id IN (SELECT value FROM json_each(?))) OR id = ?").all(owners, item.iconAssetId ?? "") as Array<{ id: string; rel: string | null }>
      let files = 0
      for (const row of rows) {
        if (!row.rel) continue
        try {
          const file = resolveInsideRootSync(roots.assets, row.rel)
          await rm(file, { force: true }); files++
          const parent = dirname(file)
          if (parent !== roots.assets) await rmdir(parent).catch(() => undefined)
        } catch { /* outside the asset root or gone: the row still goes */ }
      }
      if (rows.length > 0) sqlite.prepare("DELETE FROM assets WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(rows.map((row) => row.id)))
      return { state: rows.length > 0 ? "done" : "skipped", line: rows.length > 0 ? `${rows.length} assets (${files} files)` : undefined }
    }
    case "worktrees": {
      const notes: string[] = []
      const staying = db.select({ path: projects.path }).from(projects).all().map((row) => row.path)
      for (const worktree of item.worktrees) {
        const out = await removeFolder(worktree, [roots.worktrees, roots.workspaces], deps, staying)
        if (out.line) notes.push(out.line)
      }
      // The project-name folder of the worktrees root goes when nothing else is left in it
      const byName = join(roots.worktrees, safeName(item.name))
      if (existsSync(byName) && (await readdir(byName).catch(() => ["?"])).length === 0) await rmdir(byName).catch(() => undefined)
      return { state: notes.some((line) => line.startsWith("removed")) ? "done" : "skipped", line: notes.join("; ") || undefined }
    }
    case "artifacts": {
      const out = await removeFolder(join(roots.artifacts, safeName(item.id)), [roots.artifacts], deps)
      return { state: out.state, line: out.line }
    }
    case "docker": {
      if (!deps.docker) return { state: "skipped" }
      let containers: string[] = []
      let volumes: string[] = []
      try {
        containers = (await deps.docker(["ps", "-aq", "--filter", `label=${DOCKER_PROJECT_LABEL}=${item.id}`])).split(/\s+/).filter(Boolean)
        volumes = (await deps.docker(["volume", "ls", "-q", "--filter", `label=${DOCKER_PROJECT_LABEL}=${item.id}`])).split(/\s+/).filter(Boolean)
        if (containers.length > 0) await deps.docker(["rm", "-f", "-v", ...containers])
        if (volumes.length > 0) await deps.docker(["volume", "rm", "-f", ...volumes])
      } catch (error) {
        // No docker daemon is not a failure of the purge
        if (/ENOENT|Cannot connect|Is the docker daemon/i.test(String(error))) return { state: "skipped", line: "docker not available" }
        throw error
      }
      return { state: containers.length + volumes.length > 0 ? "done" : "skipped", line: containers.length + volumes.length > 0 ? `${containers.length} containers, ${volumes.length} volumes` : undefined }
    }
    case "folder": {
      const staying = db.select({ path: projects.path }).from(projects).all().map((row) => row.path)
      const out = await removeFolder(item.path, [roots.workspaces], deps, staying)
      return { state: out.state, line: out.line }
    }
  }
}

/** The JSON value without the given strings in any array, and without object keys that are those ids. */
export function stripIds(value: unknown, ids: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.filter((entry) => !(typeof entry === "string" && ids.has(entry))).map((entry) => stripIds(entry, ids))
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !ids.has(key)).map(([key, entry]) => [key, stripIds(entry, ids)]))
  }
  return value
}
