/**
 * The janitor: one pass over what agents leave behind. `runJanitor({ dryRun })` gathers facts (database, docker, git,
 * folders, procfs), asks policy.ts what is due, and either lists it (`dryRun`) or does it. Every outside effect goes
 * through `JanitorDeps`, so the tests run it on fakes; `realDeps()` is the server's wiring.
 *
 * Rules are in policy.ts; this file only does IO. A step that fails is recorded in the report and never stops the next
 * one. Nothing here deletes by a path it did not first prove safe (policy.isSafe*), and a dry run performs no effect at all.
 */
import { execFile } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import * as fsp from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { removeTree, scanArtifact as nativeScanArtifact } from "../native/jobs"
import type { KvSqlite } from "../db/kv"
import { getJson, setJson } from "../db/kv"
import { readProcessTable, type ProcInfo } from "../agent-processes/proc"
import {
  attributeContainer, cacheDirsOf, type Attribution, decideContainer, formatGb, hasReapingInit, porcelainCountsAsWork, isProtectedContainer, isRegenerableName, isSafeArtifactPath, isSafeWorktreePath,
  IGNORED_ONLY_DIRS, overCap, selectArtifacts, selectWorktrees, zombiesByParent, DAY_MS, GB, type ArtifactEntry, type JContainer, type TaskScope, type WorktreeRow,
} from "./policy"
import { tm } from "../i18n"
import { normalizeJanitorSettings, readJanitorSettings, type JanitorSettings } from "./settings"

export type JanitorArea = "containers" | "localModel" | "worktrees" | "artifacts" | "docker" | "caches" | "processes"
export const ALL_AREAS: readonly JanitorArea[] = ["containers", "localModel", "worktrees", "artifacts", "docker", "caches", "processes"]

export interface JanitorAction {
  area: JanitorArea
  kind: "stop" | "remove" | "strip" | "prune" | "clear" | "signal" | "ask" | "note"
  /** What it is (a container name, a path, a daemon). */
  target: string
  /** Why (one short phrase). */
  reason: string
  /** Bytes freed or, in a dry run, bytes it would free (0 when unknown). */
  bytes: number
  /** The size is a lower bound or an upper estimate. */
  approx?: boolean
  /** Task / chat / run / project it belongs to, when attributed. */
  owner?: { taskId?: string | null; chatId?: string | null; runId?: string | null; projectId?: string | null }
  /** For `ask` items: where to find it again (the daemon and the container id) when the owner approves. */
  ref?: { daemon: string; id: string }
  done?: boolean
  error?: string
}

export interface JanitorReport {
  dryRun: boolean
  trigger: "nightly" | "on-demand" | "sweep"
  startedAt: number
  finishedAt: number
  actions: JanitorAction[]
  freedBytes: number
  containersStopped: number
  containersRemoved: number
  worktreesRemoved: number
  worktreesStripped: number
  artifactsRemoved: number
  zombies: number
  /** Things no rule covers: the self-cleaning agent asks the owner before touching any of them. */
  askFirst: JanitorAction[]
  errors: string[]
  /** The one short line for the hub. */
  line: string
}

export interface DockerDaemon {
  label: "rootless" | "root"
  /** DOCKER_HOST value; null = the process default. */
  host: string | null
  /** Containers of this daemon are the agents' (task rules apply); the root daemon is only pruned. */
  agents: boolean
}

type Awaitable<T> = T | Promise<T>

export interface JanitorDeps {
  now(): number
  settings(): JanitorSettings
  sqlite(): KvSqlite
  worktreesRoot: string
  artifactsRoot: string
  agentHome: string
  daemons(): DockerDaemon[]
  docker(daemon: DockerDaemon, args: string[], options?: { timeoutMs?: number }): Promise<string>
  git(cwd: string, args: string[]): Promise<string>
  /** Bytes on disk of a path (du); `partial` when the budget ran out. */
  size(path: string): Promise<{ bytes: number; partial: boolean }>
  /** Newest mtime and total bytes of an artifact folder. */
  scanArtifact(path: string): Promise<{ newestAt: number; bytes: number }>
  // Asked of the disk without holding the main thread: the 5-minute sweep looks into every worktree, and on a cold,
  // busy disk that once stood the whole server still for 18 s.
  readdir(path: string): Awaitable<string[]>
  isDir(path: string): Awaitable<boolean>
  isSymlink(path: string): Awaitable<boolean>
  exists(path: string): Awaitable<boolean>
  /** Must not hold the event loop: a tree of 100k files takes minutes on a spinning disk. */
  rm(path: string): void | Promise<void>
  processes(): ProcInfo[]
  pid1(): string
  signal(pid: number, sig: NodeJS.Signals): void
  /** Chats an agent works in right now. */
  activeChatIds(): Set<string>
  pinnedChatIds(): Set<string>
  /** Chats whose newest result card still waits for the owner. */
  waitingResultChatIds(): Set<string>
  /** Local models: the idle sweep, so the dry run can name what would stop. */
  idleLocalModels(settings: JanitorSettings, dryRun: boolean): Promise<Array<{ name: string; idleMs: number }>>
  log(line: string): void
}

// ── database facts ──────────────────────────────────────────────────────────

interface ChatRow {
  chatId: string
  projectId: string
  projectPath: string
  kind: string
  worktreePath: string | null
  branch: string | null
  archivedAt: number | null
  deletedAt: number | null
  taskId: string | null
  taskStatus: string | null
  isOrchestrator: number
  hasRun: number
  lastAt: number
}

const TERMINAL_RUN = "'completed','failed','cancelled','interrupted','uncertain'"
const OPEN_TASK = new Set(["queued", "running", "needs_input", "stalled"])

/**
 * One pass over chats, tasks and runs. NOT sub_chats: their `updated_at` sits behind the whole transcript (`messages`) in the
 * row, so reading it walks gigabytes of overflow pages (the dry run on the live profile did not finish in minutes). A chat's
 * activity is its own `updated_at`, its task's, and its latest run: every turn is a run.
 */
export function loadChatRows(sqlite: KvSqlite): ChatRow[] {
  return sqlite
    .prepare(
      `SELECT c.id AS chatId, c.project_id AS projectId, COALESCE(p.path, '') AS projectPath, c.kind AS kind,
        c.worktree_path AS worktreePath, c.branch AS branch, c.archived_at AS archivedAt, c.deleted_at AS deletedAt,
        t.id AS taskId, t.status AS taskStatus,
        (SELECT COUNT(*) FROM project_tasks o WHERE o.orchestrator_chat_id = c.id) AS isOrchestrator,
        COALESCE(r.openRuns, 0) AS hasRun,
        MAX(COALESCE(c.updated_at, c.created_at, 0) * 1000, COALESCE(r.lastRunAt, 0), COALESCE(t.updated_at, 0) * 1000, COALESCE(t.finished_at, 0) * 1000) AS lastAt
       FROM chats c
       LEFT JOIN projects p ON p.id = c.project_id
       LEFT JOIN project_tasks t ON t.task_chat_id = c.id
       LEFT JOIN (SELECT chat_id, MAX(updated_at) AS lastRunAt, SUM(CASE WHEN status NOT IN (${TERMINAL_RUN}) THEN 1 ELSE 0 END) AS openRuns FROM runs GROUP BY chat_id) r ON r.chat_id = c.id`,
    )
    .all() as ChatRow[]
}

/** Those of the folders with `.gora/keep-running` in them; a few at a time, the disk is shared with everything else. */
async function keptWorktrees(paths: readonly string[], deps: Pick<JanitorDeps, "exists">): Promise<Set<string>> {
  const queue = [...new Set(paths)]
  const kept = new Set<string>()
  const worker = async (): Promise<void> => {
    for (let path = queue.shift(); path; path = queue.shift()) if (await deps.exists(join(path, ".gora", "keep-running"))) kept.add(path)
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  return kept
}

/** Task scopes for container attribution: only chats with a worktree under the worktrees root (never a project's main folder). */
export async function buildScopes(rows: readonly ChatRow[], deps: Pick<JanitorDeps, "worktreesRoot" | "exists" | "activeChatIds">): Promise<TaskScope[]> {
  const kept = await keptWorktrees(rows.flatMap((row) => row.worktreePath?.startsWith(`${deps.worktreesRoot}/`) ? [row.worktreePath] : []), deps)
  const active = deps.activeChatIds()
  return rows.map((row): TaskScope => {
    const underRoot = row.worktreePath !== null && row.worktreePath.startsWith(`${deps.worktreesRoot}/`)
    const wt = underRoot ? row.worktreePath : null
    const ended = row.deletedAt !== null || (row.taskStatus ? !OPEN_TASK.has(row.taskStatus) : row.archivedAt !== null)
    return {
      taskId: row.taskId ?? row.chatId,
      chatId: row.chatId,
      projectId: row.projectId,
      worktreePath: wt,
      ended,
      active: row.hasRun > 0 || active.has(row.chatId),
      lastActivityAt: row.lastAt,
      keep: Boolean(wt && kept.has(wt)),
    }
  })
}

export function worktreeRowsOf(rows: readonly ChatRow[], deps: Pick<JanitorDeps, "pinnedChatIds" | "activeChatIds">): WorktreeRow[] {
  const pinned = deps.pinnedChatIds()
  const active = deps.activeChatIds()
  return rows
    .filter((row) => row.worktreePath && row.projectPath)
    .map((row): WorktreeRow => ({
      chatId: row.chatId,
      projectId: row.projectId,
      projectPath: row.projectPath,
      path: row.worktreePath!,
      branch: row.branch,
      taskStatus: row.taskStatus,
      archived: row.archivedAt !== null || row.deletedAt !== null,
      isMain: row.kind !== "workspace" || row.isOrchestrator > 0,
      pinned: pinned.has(row.chatId),
      active: row.hasRun > 0 || active.has(row.chatId),
      lastActivityAt: row.lastAt,
    }))
}

/** Chats whose artifact folders an open card or a report still points at. */
export function linkedArtifactChats(sqlite: KvSqlite, waiting: ReadonlySet<string>): Set<string> {
  const linked = new Set(waiting)
  const rows = sqlite
    .prepare("SELECT t.task_chat_id AS chatId, t.status AS status, t.report AS report, c.archived_at AS archivedAt FROM project_tasks t LEFT JOIN chats c ON c.id = t.task_chat_id")
    .all() as Array<{ chatId: string | null; status: string; report: string | null; archivedAt: number | null }>
  for (const row of rows) {
    if (row.chatId && OPEN_TASK.has(row.status)) linked.add(row.chatId)
    // A report is «open» while its chat is not archived: what it names stays.
    if (row.report && row.archivedAt === null) for (const match of row.report.matchAll(/task-artifacts\/[A-Za-z0-9._-]+\/([A-Za-z0-9._-]+)/g)) linked.add(match[1]!)
  }
  return linked
}

// ── the pass ────────────────────────────────────────────────────────────────

function ownerOf(scope: { taskId?: string | null; chatId?: string | null; runId?: string | null; projectId?: string | null }) {
  return { taskId: scope.taskId ?? null, chatId: scope.chatId ?? null, runId: scope.runId ?? null, projectId: scope.projectId ?? null }
}

async function sweepContainers(deps: JanitorDeps, settings: JanitorSettings, rows: readonly ChatRow[], dryRun: boolean, actions: JanitorAction[]): Promise<void> {
  const scopes = await buildScopes(rows, deps)
  for (const daemon of deps.daemons().filter((d) => d.agents)) {
    const containers = await listJContainers(deps, daemon)
    for (const container of containers) {
      const attribution = attributeContainer(container, scopes)
      const scope = attribution ? scopes.find((s) => s.taskId === attribution.taskId || s.chatId === attribution.chatId) ?? null : null
      // A label naming a task Gora has no record of is an agent's own: unattributed → ask.
      const decision = decideContainer(container, scope, settings, deps.now())
      // A container found by its mount carries no run id of its own: the chat's latest run is recorded with it (the ledger the sweeps read).
      if (attribution && !attribution.runId && attribution.chatId) attribution.runId = latestRunId(deps, attribution.chatId)
      if (attribution && attribution.by === "path" && !dryRun) recordAttribution(deps, container, attribution)
      if (decision.action === "keep") continue
      const action: JanitorAction = {
        area: "containers", kind: decision.action === "ask" ? "ask" : decision.action, target: container.name || container.id.slice(0, 12), reason: decision.reason, bytes: 0,
        ...(attribution ? { owner: ownerOf(attribution) } : {}),
        ...(decision.action === "ask" ? { ref: { daemon: daemon.label, id: container.id } } : {}),
      }
      actions.push(action)
      if (decision.action === "ask" || dryRun) continue
      try {
        // Stop first, always: a stopped container can still be inspected for a day; removal is a later pass.
        await deps.docker(daemon, decision.action === "stop" ? ["stop", "-t", "20", container.id] : ["rm", container.id])
        action.done = true
      } catch (error) {
        action.error = message(error)
      }
    }
  }
}

const LEDGER_KEY = "janitor.attribution"
const LEDGER_MAX = 500

function latestRunId(deps: Pick<JanitorDeps, "sqlite">, chatId: string): string | null {
  try {
    const row = deps.sqlite().prepare("SELECT id FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { id?: string } | undefined
    return row?.id ?? null
  } catch { return null }
}

/** Docker labels cannot be added after creation: what the sweep learns about a container (task, chat, run, project) is kept here. */
function recordAttribution(deps: Pick<JanitorDeps, "sqlite" | "now">, container: JContainer, attribution: Attribution): void {
  try {
    const ledger = getJson<Record<string, { name: string; taskId: string; chatId: string | null; runId: string | null; projectId: string | null; at: number }>>(LEDGER_KEY, deps.sqlite()) ?? {}
    ledger[container.id] = { name: container.name, taskId: attribution.taskId, chatId: attribution.chatId, runId: attribution.runId, projectId: attribution.projectId, at: deps.now() }
    const keys = Object.keys(ledger)
    for (const key of keys.slice(0, Math.max(0, keys.length - LEDGER_MAX))) delete ledger[key]
    setJson(LEDGER_KEY, ledger, deps.sqlite())
  } catch { /* the ledger is a courtesy */ }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 300)

function parseMs(text: unknown): number | null {
  if (typeof text !== "string" || text.startsWith("0001-")) return null
  const t = Date.parse(text)
  return Number.isFinite(t) ? t : null
}

export async function listJContainers(deps: Pick<JanitorDeps, "docker">, daemon: DockerDaemon): Promise<JContainer[]> {
  const ids = (await deps.docker(daemon, ["ps", "-a", "-q", "--no-trunc"])).split("\n").map((l) => l.trim()).filter(Boolean)
  if (ids.length === 0) return []
  const parsed = JSON.parse(await deps.docker(daemon, ["inspect", ...ids])) as Array<Record<string, any>>
  return parsed.map((entry): JContainer => {
    const labels: Record<string, string> = entry.Config?.Labels ?? {}
    const mounts: string[] = (entry.Mounts ?? []).map((m: { Source?: string }) => m.Source).filter((s: unknown): s is string => typeof s === "string")
    const compose = labels["com.docker.compose.project.working_dir"]
    return {
      id: String(entry.Id ?? ""),
      name: String(entry.Name ?? "").replace(/^\//, ""),
      image: String(entry.Config?.Image ?? ""),
      status: String(entry.State?.Status ?? ""),
      startedAt: parseMs(entry.State?.StartedAt),
      finishedAt: parseMs(entry.State?.FinishedAt),
      createdAt: parseMs(entry.Created),
      labels,
      paths: compose ? [...mounts, compose] : mounts,
    }
  })
}

async function sweepLocalModel(deps: JanitorDeps, settings: JanitorSettings, dryRun: boolean, actions: JanitorAction[]): Promise<void> {
  if (!settings.taskResources || settings.localModelIdleMinutes <= 0) return
  for (const idle of await deps.idleLocalModels(settings, dryRun)) {
    actions.push({ area: "localModel", kind: "stop", target: idle.name, reason: `idle ${Math.round(idle.idleMs / 60_000)} min`, bytes: 0, done: dryRun ? undefined : true })
  }
}

/** Strippable regenerable folders of a worktree (top level and one package deep), git-ignored only. */
async function regenerableFolders(deps: JanitorDeps, path: string): Promise<string[]> {
  const found: string[] = []
  const candidates: string[] = []
  const scan = async (dir: string, depth: number): Promise<void> => {
    let names: string[] = []
    try { names = await deps.readdir(dir) } catch { return }
    for (const name of names) {
      const full = join(dir, name)
      if (isRegenerableName(name)) candidates.push(full)
      else if (depth === 0 && !name.startsWith(".") && name !== "node_modules" && await deps.isDir(full) && !await deps.isSymlink(full)) await scan(full, 1)
    }
  }
  await scan(path, 0)
  for (const full of candidates) {
    if (!await deps.isSymlink(full) && !await deps.isDir(full)) continue
    const rel = full.slice(path.length + 1)
    // Only what git itself ignores: a tracked `dist` or `build` is somebody's source.
    try { await deps.git(path, ["check-ignore", "-q", "--", rel]); found.push(full) } catch { /* not ignored (or not checkable): kept */ }
  }
  return found
}

/** Uncommitted work in a worktree, not counting Gora's own `.gora/` folder. Throws when git cannot read it. */
export async function worktreeIsClean(deps: Pick<JanitorDeps, "git">, path: string): Promise<boolean> {
  const out = await deps.git(path, ["status", "--porcelain=v1", "--untracked-files=normal"])
  return !out.split("\n").filter(Boolean).some((line) => porcelainCountsAsWork(line))
}

/** Worktrees examined at once (git status of a big tree is IO bound), and the longest the sweep may take. */
export const WORKTREE_CONCURRENCY = 4
export const WORKTREE_BUDGET_MS = Number(process.env.GORA_JANITOR_WORKTREE_BUDGET_MS) || 45 * 60_000

async function sweepWorktrees(deps: JanitorDeps, settings: JanitorSettings, rows: readonly ChatRow[], dryRun: boolean, actions: JanitorAction[]): Promise<void> {
  const worktreeRows = worktreeRowsOf(rows, deps)
  const waiting = deps.waitingResultChatIds()
  // The folder itself goes only when no chat on it can run again as it is (all archived or deleted: a later turn would
  // get a missing cwd) and none has a result waiting to be added to the site (that needs the folder).
  const removable = (path: string) => worktreeRows.every((r) => r.path !== path || (r.archived && !waiting.has(r.chatId)))
  const kept = await keptWorktrees(worktreeRows.map((row) => row.path), deps)
  const selection = selectWorktrees(worktreeRows, { now: deps.now(), idleDays: settings.worktreeIdleDays, worktreesRoot: deps.worktreesRoot, keep: (path) => kept.has(path) })
  const projects = [...new Set(rows.map((r) => r.projectPath).filter(Boolean))]
  const handle = async (row: WorktreeRow): Promise<void> => {
    const owner = { chatId: row.chatId, projectId: row.projectId }
    // Re-prove everything about the path right before touching it.
    if (!isSafeWorktreePath(row.path, deps.worktreesRoot, projects) || !await deps.exists(row.path) || await deps.isSymlink(row.path)) return
    if (await deps.isDir(join(row.path, ".git"))) return // a full clone, not a worktree
    let clean: boolean
    try { clean = await worktreeIsClean(deps, row.path) } catch (error) {
      actions.push({ area: "worktrees", kind: "note", target: row.path, reason: `git unreadable: ${message(error)}`, bytes: 0, owner })
      return
    }
    if (clean && removable(row.path)) {
      const size = await deps.size(row.path)
      const action: JanitorAction = { area: "worktrees", kind: "remove", target: row.path, reason: `finished task, idle ${Math.floor((deps.now() - row.lastActivityAt) / DAY_MS)} days, git clean`, bytes: size.bytes, approx: size.partial, owner }
      actions.push(action)
      if (dryRun) return
      try {
        // Only after the status above showed nothing but Gora's own `.gora/` folder: --force is needed for that folder and for ignored files.
        await deps.git(row.projectPath, ["worktree", "remove", "--force", row.path])
        await deps.git(row.projectPath, ["worktree", "prune"]).catch(() => "")
        // As the archive does: the branch stays, the chats stop pointing at a folder that is gone.
        deps.sqlite().prepare("UPDATE chats SET worktree_path = NULL WHERE worktree_path = ?").run(row.path)
        action.done = true
      } catch (error) { action.error = message(error); action.bytes = 0 }
    } else {
      for (const folder of await regenerableFolders(deps, row.path)) {
        const size = await deps.size(folder)
        const action: JanitorAction = { area: "worktrees", kind: "strip", target: folder, reason: `${clean ? "worktree still in use" : "dirty worktree"} of a finished task: regenerable folder only`, bytes: size.bytes, approx: size.partial, owner }
        actions.push(action)
        if (dryRun) continue
        try { await deps.rm(folder); action.done = true } catch (error) { action.error = message(error); action.bytes = 0 }
      }
    }
  }
  const queue = [...selection.due]
  const started = Date.now()
  let late = 0
  const worker = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      if (Date.now() - started > WORKTREE_BUDGET_MS) { late++; continue }
      await handle(row)
    }
  }
  await Promise.all(Array.from({ length: WORKTREE_CONCURRENCY }, worker))
  // Not examined this time; the next pass takes them.
  if (late > 0) actions.push({ area: "worktrees", kind: "note", target: `${late} worktree(s)`, reason: "left for the next pass: the sweep hit its time budget", bytes: 0 })
}

async function sweepArtifacts(deps: JanitorDeps, settings: JanitorSettings, dryRun: boolean, actions: JanitorAction[]): Promise<void> {
  if (!await deps.exists(deps.artifactsRoot)) return
  const entries: ArtifactEntry[] = []
  for (const project of await safeList(deps, deps.artifactsRoot)) {
    const projectDir = join(deps.artifactsRoot, project)
    if (await deps.isSymlink(projectDir) || !await deps.isDir(projectDir)) continue
    for (const chat of await safeList(deps, projectDir)) {
      const path = join(projectDir, chat)
      if (await deps.isSymlink(path) || !await deps.isDir(path)) continue
      const scan = await deps.scanArtifact(path)
      entries.push({ path, chatId: chat, newestAt: scan.newestAt, bytes: scan.bytes })
    }
  }
  const selection = selectArtifacts(entries, { now: deps.now(), days: settings.artifactDays, artifactsRoot: deps.artifactsRoot, linkedChatIds: linkedArtifactChats(deps.sqlite(), deps.waitingResultChatIds()) })
  for (const entry of selection.due) {
    if (!isSafeArtifactPath(entry.path, deps.artifactsRoot) || await deps.isSymlink(entry.path)) continue
    const action: JanitorAction = { area: "artifacts", kind: "remove", target: entry.path, reason: `older than ${settings.artifactDays} days`, bytes: entry.bytes, owner: { chatId: entry.chatId, projectId: basename(dirname(entry.path)) } }
    actions.push(action)
    if (dryRun) continue
    try { await deps.rm(entry.path); action.done = true } catch (error) { action.error = message(error); action.bytes = 0 }
  }
}

const safeList = async (deps: Pick<JanitorDeps, "readdir">, path: string): Promise<string[]> => { try { return await deps.readdir(path) } catch { return [] } }

/** `docker system df`: bytes reclaimable per kind, as docker prints them. */
export function parseReclaimable(text: string): number {
  const match = /([\d.]+)\s*([kKMGT]?i?B)/.exec(text)
  if (!match) return 0
  const unit: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1024 ** 2, GIB: GB, TIB: 1024 ** 4 }
  return Math.round(Number(match[1]) * (unit[match[2]!.toUpperCase()] ?? 1))
}

async function sweepDocker(deps: JanitorDeps, settings: JanitorSettings, dryRun: boolean, actions: JanitorAction[]): Promise<void> {
  const until = `${settings.dockerKeepHours}h`
  for (const daemon of deps.daemons()) {
    // Sizes are only an estimate for the report; a daemon too slow to answer (`system df` walks every layer) must not skip the prune itself.
    let cache = 0
    let dangling = 0
    let sized = true
    try {
      const df = (await deps.docker(daemon, ["system", "df", "--format", "{{json .}}"], { timeoutMs: 45_000 })).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { Type?: string; Reclaimable?: string })
      cache = parseReclaimable(df.find((e) => e.Type === "Build Cache")?.Reclaimable ?? "")
    } catch { sized = false }
    try {
      const out = await deps.docker(daemon, ["image", "ls", "-f", "dangling=true", "--format", "{{.Size}}"], { timeoutMs: 30_000 })
      for (const line of out.split("\n").filter(Boolean)) dangling += parseReclaimable(line)
    } catch { sized = false }
    const builder: JanitorAction = { area: "docker", kind: "prune", target: `${daemon.label}: build cache older than ${until}`, reason: sized ? "builder prune" : "builder prune (size unknown: the daemon was too slow to answer)", bytes: cache, approx: true }
    const images: JanitorAction = { area: "docker", kind: "prune", target: `${daemon.label}: dangling images older than ${until}`, reason: sized ? "image prune" : "image prune (size unknown)", bytes: dangling, approx: true }
    actions.push(builder, images)
    if (dryRun) continue
    for (const [action, args] of [[builder, ["builder", "prune", "-af", "--filter", `until=${until}`]], [images, ["image", "prune", "-f", "--filter", `until=${until}`, "--filter", "label!=gora.keep=true"]]] as const) {
      try {
        const out = await deps.docker(daemon, [...args])
        const freed = /Total reclaimed space:\s*(.+)/.exec(out)?.[1]
        action.bytes = freed ? parseReclaimable(freed) : 0
        action.approx = false
        action.done = true
      } catch (error) { action.error = message(error); action.bytes = 0 }
    }
  }
}

async function sweepCaches(deps: JanitorDeps, settings: JanitorSettings, dryRun: boolean, actions: JanitorAction[]): Promise<void> {
  for (const dir of cacheDirsOf(deps.agentHome)) {
    if (!await deps.exists(dir) || await deps.isSymlink(dir)) continue
    const size = await deps.size(dir)
    if (!overCap(size.bytes, settings.cacheCapGb)) continue
    const action: JanitorAction = { area: "caches", kind: "clear", target: dir, reason: `over ${settings.cacheCapGb} GB cap`, bytes: size.bytes, approx: size.partial }
    actions.push(action)
    if (dryRun) continue
    try {
      for (const name of await deps.readdir(dir)) await deps.rm(join(dir, name))
      action.done = true
    } catch (error) { action.error = message(error); action.bytes = 0 }
  }
}

async function sweepProcesses(deps: JanitorDeps, dryRun: boolean, actions: JanitorAction[]): Promise<number> {
  const table = deps.processes()
  const byParent = zombiesByParent(table)
  let count = 0
  for (const [ppid, pids] of byParent) {
    count += pids.length
    const parent = table.find((p) => p.pid === ppid)
    const action: JanitorAction = { area: "processes", kind: "signal", target: `${pids.length} zombie(s) of pid ${ppid}${parent ? ` (${parent.cmd.slice(0, 60)})` : ""}`, reason: "SIGCHLD to the parent so it reaps them", bytes: 0 }
    actions.push(action)
    if (dryRun || ppid <= 1) continue
    try { deps.signal(ppid, "SIGCHLD"); action.done = true } catch (error) { action.error = message(error) }
  }
  if (!hasReapingInit(deps.pid1())) {
    actions.push({ area: "processes", kind: "note", target: "pid 1", reason: `pid 1 (${deps.pid1().slice(0, 50) || "unknown"}) does not reap orphans: run the container with --init`, bytes: 0 })
  }
  return count
}

export function summaryLine(report: Pick<JanitorReport, "freedBytes" | "containersStopped" | "dryRun">): string {
  return tm(report.dryRun ? "srvMisc.janitor.summaryDry" : "srvMisc.janitor.summaryDone", { gb: formatGb(report.freedBytes), count: report.containersStopped })
}

export async function runJanitor(deps: JanitorDeps, options: { dryRun: boolean; trigger?: JanitorReport["trigger"]; areas?: readonly JanitorArea[] }): Promise<JanitorReport> {
  const settings = deps.settings()
  const areas = new Set(options.areas ?? ALL_AREAS)
  const startedAt = deps.now()
  const actions: JanitorAction[] = []
  const errors: string[] = []
  let zombies = 0
  const step = async (name: string, enabled: boolean, job: () => Promise<void>) => {
    if (!enabled) return
    try { await job() } catch (error) { errors.push(`${name}: ${message(error)}`) }
  }
  let rows: ChatRow[] = []
  try { rows = loadChatRows(deps.sqlite()) } catch (error) { errors.push(`database: ${message(error)}`) }
  await step("containers", areas.has("containers") && settings.taskResources, () => sweepContainers(deps, settings, rows, options.dryRun, actions))
  await step("localModel", areas.has("localModel"), () => sweepLocalModel(deps, settings, options.dryRun, actions))
  await step("worktrees", areas.has("worktrees") && settings.worktrees, () => sweepWorktrees(deps, settings, rows, options.dryRun, actions))
  await step("artifacts", areas.has("artifacts") && settings.artifacts, () => sweepArtifacts(deps, settings, options.dryRun, actions))
  await step("docker", areas.has("docker") && settings.dockerPrune, () => sweepDocker(deps, settings, options.dryRun, actions))
  await step("caches", areas.has("caches") && settings.caches, () => sweepCaches(deps, settings, options.dryRun, actions))
  await step("processes", areas.has("processes") && settings.zombies, async () => { zombies = await sweepProcesses(deps, options.dryRun, actions) })
  const counted = (area: JanitorArea, kind: JanitorAction["kind"]) => actions.filter((a) => a.area === area && a.kind === kind && !a.error && (options.dryRun || a.done)).length
  const freedBytes = actions.filter((a) => a.bytes > 0 && !a.error && (options.dryRun || a.done)).reduce((sum, a) => sum + a.bytes, 0)
  const report: JanitorReport = {
    dryRun: options.dryRun, trigger: options.trigger ?? "on-demand", startedAt, finishedAt: deps.now(), actions, freedBytes,
    containersStopped: counted("containers", "stop"), containersRemoved: counted("containers", "remove"),
    worktreesRemoved: counted("worktrees", "remove"), worktreesStripped: counted("worktrees", "strip"), artifactsRemoved: counted("artifacts", "remove"),
    zombies, askFirst: actions.filter((a) => a.kind === "ask"), errors, line: "",
  }
  report.line = summaryLine(report)
  deps.log(`[janitor] ${options.dryRun ? "dry run: would free" : "freed"} ${formatGb(freedBytes)} GB; containers stopped ${report.containersStopped}, removed ${report.containersRemoved}; worktrees removed ${report.worktreesRemoved}, stripped ${report.worktreesStripped}; artifacts ${report.artifactsRemoved}; zombies ${zombies}${errors.length ? `; ${errors.length} step error(s): ${errors.join(" | ")}` : ""}`)
  return report
}

// ── real wiring ─────────────────────────────────────────────────────────────

const run = (file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { cwd: options.cwd, env: options.env ?? process.env, timeout: options.timeout ?? 120_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => (error ? reject(Object.assign(new Error((stderr || error.message).trim()), { code: (error as { code?: unknown }).code })) : resolve(stdout)))
  })

/** The daemons: the agents' (DOCKER_HOST, rootless) and, when this process can reach it, the root daemon (prune only). */
export function defaultDaemons(env: NodeJS.ProcessEnv = process.env, canUse: (socket: string) => boolean = (s) => existsSync(s)): DockerDaemon[] {
  const listed = (env.GORA_JANITOR_DOCKER_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean)
  const agents = env.DOCKER_HOST?.trim() || null
  const daemons: DockerDaemon[] = []
  if (agents) daemons.push({ label: "rootless", host: agents, agents: true })
  const rootCandidates = listed.length ? listed : ["unix:///var/run/docker.sock"]
  for (const host of rootCandidates) {
    if (host === agents) continue
    if (host.startsWith("unix://") && !canUse(host.slice(7))) continue
    daemons.push({ label: "root", host, agents: false })
  }
  return daemons
}

export function realDeps(overrides: Partial<JanitorDeps> & { sqlite?: () => KvSqlite } = {}): JanitorDeps {
  const base: JanitorDeps = {
    now: () => Date.now(),
    settings: () => readJanitorSettings(),
    sqlite: () => { throw new Error("no database") },
    worktreesRoot: join(homedir(), ".gora", "worktrees"),
    artifactsRoot: "",
    agentHome: homedir(),
    daemons: () => defaultDaemons(),
    docker: (daemon, args, options) => run("docker", args, { env: daemon.host ? { ...process.env, DOCKER_HOST: daemon.host } : process.env, timeout: options?.timeoutMs ?? 30 * 60_000 }),
    git: (cwd, args) => run("git", ["-C", cwd, ...args], { timeout: 120_000 }),
    size: async (path) => {
      // du with a time limit: a slow disk must not hold the pass for an hour; a size that could not be read is reported as unknown (partial).
      try {
        const out = await run("du", ["-sk", "--", path], { timeout: 30_000 })
        return { bytes: Number(out.split("\t")[0]) * 1024 || 0, partial: false }
      } catch {
        return { bytes: 0, partial: true }
      }
    },
    scanArtifact: (path) => nativeScanArtifact(path, async () => {
      let newest = 0
      let bytes = 0
      let seen = 0
      // Off the main thread call by call: the whole artifacts tree is walked in one pass.
      const walk = async (dir: string): Promise<void> => {
        for (const name of await fsp.readdir(dir)) {
          if (++seen > 50_000) return
          const full = join(dir, name)
          // A file removed while we walk is skipped: it must not cut the scan short and make the folder look older.
          const st = await fsp.lstat(full).catch(() => null)
          if (!st) continue
          newest = Math.max(newest, st.mtimeMs)
          if (st.isDirectory()) await walk(full)
          else bytes += st.size
        }
      }
      try { newest = Math.max(newest, (await fsp.lstat(path)).mtimeMs); await walk(path) } catch { /* partial scan */ }
      return { newestAt: newest, bytes }
    }),
    readdir: (path) => fsp.readdir(path),
    isDir: async (path) => (await fsp.lstat(path).catch(() => null))?.isDirectory() ?? false,
    isSymlink: async (path) => (await fsp.lstat(path).catch(() => null))?.isSymbolicLink() ?? false,
    exists: (path) => fsp.access(path).then(() => true, () => false),
    // A symlink is unlinked, never followed; a folder goes recursively without following links.
    rm: async (path) => {
      const st = await fsp.lstat(path)
      // `force`: after an interrupted delete of the sidecar some or all of it is gone already
      await removeTree(path, () => fsp.rm(path, { recursive: !st.isSymbolicLink(), force: true }))
    },
    processes: () => readProcessTable(),
    pid1: () => { try { return readFileSync("/proc/1/cmdline", "utf8").split("\0").filter(Boolean).join(" ") } catch { return "" } },
    signal: (pid, sig) => process.kill(pid, sig),
    activeChatIds: () => new Set(),
    pinnedChatIds: () => new Set(),
    waitingResultChatIds: () => new Set(),
    idleLocalModels: async () => [],
    log: (line) => console.log(line),
  }
  return { ...base, ...overrides }
}

export { normalizeJanitorSettings, IGNORED_ONLY_DIRS, isProtectedContainer }
