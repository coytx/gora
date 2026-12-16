/**
 * What the janitor may touch, decided here and only here. Pure: every input is passed in, so the tests drive the rules
 * with fake containers, chats and folders. Two principles hold everywhere:
 *
 *  1. Positive attribution. A thing is cleaned only when it is provably an agent's leftover of a task (a label, a mount
 *     inside the task's own worktree, a folder under the artifacts root). What cannot be attributed is never deleted
 *     by a rule: it is listed as `ask` and the self-cleaning agent puts it to the owner.
 *  2. Keep wins. A keep/pinned label, a long-lived service of the owner or of Gora itself, `/srv/sites`, and a folder
 *     with `.gora/keep-running` are never stopped, removed or pruned, whatever else says they are old.
 */
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import type { JanitorSettings } from "./settings"

export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

// ── path safety ─────────────────────────────────────────────────────────────

/** `child` is strictly inside `root` (not the root itself), after normalisation; no `..` tricks, no NUL. */
export function isStrictlyInside(root: string, child: string): boolean {
  if (!root || !child || root.includes("\0") || child.includes("\0")) return false
  if (!isAbsolute(root) || !isAbsolute(child)) return false
  const rel = relative(resolve(root), resolve(child))
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

/** Folders no rule ever deletes in or under, however they were reached. */
export const NEVER_DELETE_ROOTS = ["/", "/srv", "/srv/sites", "/srv/gora", "/home", "/root", "/etc", "/usr", "/var", "/opt", "/bin", "/lib", "/boot", "/proc", "/sys", "/dev"]

/** True when removing `target` could never be right: a system folder, a root of a sweep itself, or inside `/srv/sites`. */
export function isForbiddenTarget(target: string, extraRoots: readonly string[] = []): boolean {
  if (!target || target.includes("\0") || !isAbsolute(target)) return true
  const clean = resolve(normalize(target))
  if (NEVER_DELETE_ROOTS.includes(clean)) return true
  if (clean === "/srv/sites" || clean.startsWith("/srv/sites/")) return true
  return extraRoots.some((root) => resolve(root) === clean)
}

/**
 * A worktree path a sweep may remove: exactly `<root>/<project>/<name>` below the worktrees root, not a project's own
 * folder and not a folder that contains one.
 */
export function isSafeWorktreePath(path: string, worktreesRoot: string, projectPaths: readonly string[]): boolean {
  if (!isStrictlyInside(worktreesRoot, path)) return false
  const parts = relative(resolve(worktreesRoot), resolve(path)).split(sep)
  if (parts.length !== 2 || parts.some((part) => !part || part === "." || part === "..")) return false
  const clean = resolve(path)
  // Equal to a project's own folder, or a folder that CONTAINS one, is never a worktree. (A worktree inside a project folder is normal:
  // the Hub's project is the agents' home, which holds the whole worktrees root.)
  return !projectPaths.some((project) => {
    const p = resolve(project)
    return p === clean || isStrictlyInside(clean, p)
  })
}

/** `<artifacts root>/<project>/<chat>`: exactly two levels below the root. */
export function isSafeArtifactPath(path: string, artifactsRoot: string): boolean {
  if (!isStrictlyInside(artifactsRoot, path)) return false
  const parts = relative(resolve(artifactsRoot), resolve(path)).split(sep)
  return parts.length === 2 && parts.every((part) => part && part !== "." && part !== "..")
}

/** What a sweep of a dirty worktree may strip: regenerable folders only, directly below the worktree or one package deep. */
export const REGENERABLE_DIRS = ["node_modules", ".next", ".nuxt", ".turbo", ".cache", ".vite", ".parcel-cache", ".svelte-kit", ".gradle", "__pycache__", ".pytest_cache", "dist", "build", "coverage", "playwright-report", "test-results"] as const
/** Of those, the ones whose content may also be tracked in git: stripped only when git ignores the folder. */
export const IGNORED_ONLY_DIRS: ReadonlySet<string> = new Set(["dist", "build", "coverage", "playwright-report", "test-results", ".cache"])

export function isRegenerableName(name: string): boolean {
  return (REGENERABLE_DIRS as readonly string[]).includes(name)
}

// ── containers ──────────────────────────────────────────────────────────────

export interface JContainer {
  id: string
  name: string
  image: string
  /** `running`, `exited`, `created`, `paused`, `restarting`, `dead`. */
  status: string
  startedAt: number | null
  finishedAt: number | null
  createdAt: number | null
  labels: Record<string, string>
  /** Host folders mounted into it plus the compose working directory. */
  paths: string[]
}

const TRUE = new Set(["true", "1", "yes"])
export function isKeepLabelled(labels: Record<string, string>): boolean {
  return TRUE.has((labels["gora.keep"] ?? "").toLowerCase()) || TRUE.has((labels["gora.pinned"] ?? "").toLowerCase()) || TRUE.has((labels["gora.pin"] ?? "").toLowerCase())
}

/** Services Gora or the owner runs for good: named, never decided by age. */
const PROTECTED_NAME = [
  /^gora-server(\b|[-_.])/, /^gora-web-ip$/, /^gora-(omnivoice|speech|phoneme)$/, /^gora-(stack|sidecar)/, /sidecar/,
  /searxng/, /memory-(hub|core|shim)/, /^demo-/, /^wazuh/, /^gora-agent-reaper/,
]
const PROTECTED_IMAGE = [/(^|\/)gora-server(:|$)/, /searxng/, /agentmemory\/memory-/, /(^|\/)wazuh/]
const PROTECTED_LABELS = ["gora.service", "gora.studio-engine", "gora.purpose", "gora.local-model", "gora.site"]

export function isProtectedContainer(container: Pick<JContainer, "name" | "image" | "labels" | "paths">): boolean {
  if (isKeepLabelled(container.labels)) return true
  if (PROTECTED_LABELS.some((label) => label in container.labels)) return true
  if (PROTECTED_NAME.some((pattern) => pattern.test(container.name))) return true
  if (PROTECTED_IMAGE.some((pattern) => pattern.test(container.image))) return true
  // Anything serving a site of the owner (`/srv/sites/...`) is a service, not a leftover.
  if (container.paths.some((path) => path === "/srv/sites" || path.startsWith("/srv/sites/"))) return true
  return false
}

/** The task side of a decision: what the database says about the chat/task a container belongs to. */
export interface TaskScope {
  taskId: string
  chatId: string
  projectId: string
  worktreePath: string | null
  /** The task is done, failed or cancelled, or its chat is archived or deleted. */
  ended: boolean
  /** A run is in progress or the task is waiting for an answer: never stopped. */
  active: boolean
  /** Epoch ms of the last sign of life. */
  lastActivityAt: number
  /** `.gora/keep-running` exists in its worktree. */
  keep: boolean
}

export interface Attribution {
  taskId: string
  chatId: string | null
  runId: string | null
  projectId: string | null
  by: "label" | "path"
}

/**
 * Whose container is it. An explicit `gora.task` label wins (plus `gora.run`, `gora.project`); otherwise a mount or
 * compose folder inside exactly one task's worktree (the longest match). A project's own main folder never attributes:
 * a container that mounts it is somebody's service.
 */
export function attributeContainer(container: Pick<JContainer, "labels" | "paths">, scopes: readonly TaskScope[]): Attribution | null {
  const labelled = container.labels["gora.task"]
  if (labelled) {
    const scope = scopes.find((s) => s.taskId === labelled || s.chatId === labelled)
    return { taskId: labelled, chatId: scope?.chatId ?? container.labels["gora.chat"] ?? null, runId: container.labels["gora.run"] ?? null, projectId: scope?.projectId ?? container.labels["gora.project"] ?? null, by: "label" }
  }
  let best: TaskScope | null = null
  for (const scope of scopes) {
    const root = scope.worktreePath?.replace(/\/+$/, "")
    if (!root || root.length < 2) continue
    if (container.paths.some((path) => path === root || path.startsWith(`${root}/`)) && (!best || (best.worktreePath?.length ?? 0) < root.length)) best = scope
  }
  return best ? { taskId: best.taskId, chatId: best.chatId, runId: null, projectId: best.projectId, by: "path" } : null
}

export type ContainerAction = "keep" | "stop" | "remove" | "ask"
export interface ContainerDecision {
  action: ContainerAction
  reason: string
}

/**
 * One container. `scope` is the task it was attributed to (null = nobody's).
 *  - protected: keep. Unattributed: `ask` (the agent shows it to the owner), never a rule.
 *  - the task is active or kept by `.gora/keep-running`: keep.
 *  - running and the task ended: stop. Running and the task sat idle longer than the setting: stop.
 *  - stopped (exited/dead/created) for longer than `stoppedRemoveHours`: remove (volumes stay).
 */
export function decideContainer(container: JContainer, scope: TaskScope | null, settings: JanitorSettings, now: number): ContainerDecision {
  if (isProtectedContainer(container)) return { action: "keep", reason: "protected" }
  if (!scope) return { action: "ask", reason: "no task owns it" }
  if (scope.keep) return { action: "keep", reason: "keep-running" }
  if (scope.active) return { action: "keep", reason: "task is working" }
  const running = container.status === "running" || container.status === "restarting" || container.status === "paused"
  if (running) {
    if (scope.ended) return { action: "stop", reason: "task ended" }
    const idleMs = now - scope.lastActivityAt
    if (settings.taskIdleHours > 0 && scope.lastActivityAt > 0 && idleMs >= settings.taskIdleHours * HOUR_MS) return { action: "stop", reason: `task idle ${Math.floor(idleMs / HOUR_MS)} h` }
    return { action: "keep", reason: "task in use" }
  }
  const stoppedAt = container.finishedAt ?? container.createdAt
  if (stoppedAt !== null && now - stoppedAt >= settings.stoppedRemoveHours * HOUR_MS) return { action: "remove", reason: `stopped ${Math.floor((now - stoppedAt) / HOUR_MS)} h ago` }
  return { action: "keep", reason: "stopped recently" }
}

/** One line of `git status --porcelain=v1`: does it show work? Gora's own `.gora/` folder is not work. */
export function porcelainCountsAsWork(line: string): boolean {
  const body = line.slice(3).trim()
  const path = (body.includes(" -> ") ? body.split(" -> ").pop()! : body).replace(/^"|"$/g, "")
  return !(path === ".gora" || path === ".gora/" || path.startsWith(".gora/"))
}

// ── worktrees ───────────────────────────────────────────────────────────────

export interface WorktreeRow {
  chatId: string
  projectId: string
  /** The project's own folder (the repository the worktree belongs to). */
  projectPath: string
  path: string
  branch: string | null
  /** `done` / `failed` / `cancelled` / open status / null when the chat is not a task. */
  taskStatus: string | null
  archived: boolean
  /** A project's main (orchestrator) chat. */
  isMain: boolean
  pinned: boolean
  /** A run in progress. */
  active: boolean
  lastActivityAt: number
}

const TERMINAL_TASK = new Set(["done", "failed", "cancelled"])
export const taskFinished = (row: Pick<WorktreeRow, "taskStatus" | "archived">): boolean => (row.taskStatus ? TERMINAL_TASK.has(row.taskStatus) : row.archived)

export interface WorktreeSelection {
  /** Finished, idle: the sweep may remove (git clean) or strip (dirty). */
  due: WorktreeRow[]
  skipped: Array<{ row: WorktreeRow; reason: string }>
}

/** Which worktrees are due. Several chats on one path: it is due only when every one of them is. */
export function selectWorktrees(rows: readonly WorktreeRow[], options: { now: number; idleDays: number; worktreesRoot: string; keep?: (path: string) => boolean }): WorktreeSelection {
  const projects = [...new Set(rows.map((row) => row.projectPath))]
  const byPath = new Map<string, WorktreeRow[]>()
  for (const row of rows) byPath.set(row.path, [...(byPath.get(row.path) ?? []), row])
  const due: WorktreeRow[] = []
  const skipped: WorktreeSelection["skipped"] = []
  for (const [path, group] of byPath) {
    const row = group.slice().sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0]!
    const why = (reason: string) => skipped.push({ row, reason })
    if (!isSafeWorktreePath(path, options.worktreesRoot, projects)) { why("not a worktree path"); continue }
    if (group.some((entry) => entry.isMain)) { why("main chat"); continue }
    if (group.some((entry) => entry.pinned)) { why("pinned"); continue }
    if (group.some((entry) => entry.active)) { why("running"); continue }
    if (group.some((entry) => !taskFinished(entry))) { why("task not finished"); continue }
    if (options.now - row.lastActivityAt < options.idleDays * DAY_MS) { why(`touched less than ${options.idleDays} days ago`); continue }
    if (options.keep?.(path)) { why("keep-running"); continue }
    due.push(row)
  }
  return { due, skipped }
}

// ── task artifacts ──────────────────────────────────────────────────────────

export interface ArtifactEntry {
  /** Absolute `<root>/<project>/<chat>` folder. */
  path: string
  chatId: string
  /** Newest file time inside (ms). */
  newestAt: number
  bytes: number
}

export interface ArtifactSelection {
  due: ArtifactEntry[]
  skipped: Array<{ entry: ArtifactEntry; reason: string }>
}

/** Task folders older than `days`, except those an open card or a report still links (`linkedChatIds`). */
export function selectArtifacts(entries: readonly ArtifactEntry[], options: { now: number; days: number; artifactsRoot: string; linkedChatIds: ReadonlySet<string> }): ArtifactSelection {
  const due: ArtifactEntry[] = []
  const skipped: ArtifactSelection["skipped"] = []
  for (const entry of entries) {
    if (!isSafeArtifactPath(entry.path, options.artifactsRoot)) skipped.push({ entry, reason: "not an artifact folder" })
    else if (options.linkedChatIds.has(entry.chatId)) skipped.push({ entry, reason: "linked from an open card or report" })
    else if (options.now - entry.newestAt < options.days * DAY_MS) skipped.push({ entry, reason: `newer than ${options.days} days` })
    else due.push(entry)
  }
  return { due, skipped }
}

// ── caches ──────────────────────────────────────────────────────────────────

/** Agent caches, relative to the agents' home: all regenerable, none holds a login or a setting. */
export const CACHE_DIRS = [".npm/_cacache", ".cache/pip", ".cache/yarn", ".cache/pnpm", ".cache/node-gyp", ".cache/electron", ".cache/go-build", ".cache/puppeteer", ".local/share/pnpm/store", ".gradle/caches", ".cargo/registry/cache", ".bun/install/cache"] as const

export function cacheDirsOf(home: string): string[] {
  return CACHE_DIRS.map((dir) => join(home, dir)).filter((dir) => isStrictlyInside(home, dir))
}

export const overCap = (bytes: number, capGb: number): boolean => bytes > capGb * 1024 ** 3

// ── processes ───────────────────────────────────────────────────────────────

export interface ZombieInfo {
  pid: number
  ppid: number
}

/** Zombies, grouped by the parent that does not reap them. */
export function zombiesByParent(table: ReadonlyArray<{ pid: number; ppid: number; state: string }>): Map<number, number[]> {
  const result = new Map<number, number[]>()
  for (const proc of table) if (proc.state === "Z") result.set(proc.ppid, [...(result.get(proc.ppid) ?? []), proc.pid])
  return result
}

/** Is PID 1 of this container a reaping init (docker `--init` runs tini as `docker-init`)? */
export function hasReapingInit(cmdlineOfPid1: string): boolean {
  return /(^|\/)(docker-init|tini|dumb-init|catatonit|s6-svscan|systemd|init)(\s|$)/.test(cmdlineOfPid1.trim())
}

// ── reporting ───────────────────────────────────────────────────────────────

export const GB = 1024 ** 3
export function formatGb(bytes: number): string {
  const value = bytes / GB
  return value >= 100 ? String(Math.round(value)) : value >= 10 ? value.toFixed(0) : value.toFixed(1)
}
