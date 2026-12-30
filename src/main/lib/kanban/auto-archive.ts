/**
 * The task board's auto-archive («Доска задач» → «Автоархив»): finished chats that sat untouched for the chosen number of
 * days go to the archive by themselves, on the server, so it works with no desktop open.
 *
 * What qualifies: the chat of a task the project's main chat handed to a helper (`project_tasks.task_chat_id`), in the board's «Готово» state (nothing running, no plan waiting, no task of the
 * orchestrator still queued, running or waiting for an answer, or ended as failed or cancelled, no result card waiting for the owner, no unaccepted
 * version of its work) whose last activity (chat, its sub-chats, its runs) is older than the setting.
 *
 * Never archived: a chat the owner started himself (no task behind it, however long it is quiet), the chat of a failed or cancelled task (it is not finished work; a task the owner dismissed is his
 * decision and goes as usual), a project's main (orchestrator) chat, a pinned chat, any chat that is not a workspace chat (hub,
 * document), a chat with uncommitted files in its own worktree (Gora's own `.gora/` folder does not count), a chat of a project kept by hand (`off`: taken from the
 * projects that keep «Принять в сайт» by hand when auto-archive first starts).
 *
 * Quiet time counts from `since`, the moment auto-archive first started, so turning it on does not sweep away every old
 * chat at once: the board announces them («Ещё N уйдут в архив через …») and they go when their time comes. The worktree is kept. The archiving is
 * `archiveWorkspaceChat`, the code `chats.archive` runs, so «Отменить» and the archive popover work for it.
 *
 * Held too long is not held forever. In a project where auto-apply is on (nothing asks the owner to accept any more),
 * a chat quiet for the setting no longer waits for a result card, an unaccepted version or uncommitted tracked files:
 * auto-apply either took the work or cannot (partial work, a main folder with unsaved edits in the same
 * files), and the card would hold the chat for ever. In a project kept by hand the limit is `STALE_HOLD_DAYS` (7, or the
 * setting if longer). Its worktree and branch stay and «Архив» restores it, so no work is lost; the project's main chat
 * gets one line naming what was archived with work not added. A running task, a running run, a plan waiting in a
 * chat that is not a finished task's, a task waiting for an answer and pinned/`off` chats are held for as long as they
 * last. The plan of a finished (done, failed, cancelled) task is its deliverable, so it does not hold the chat.
 * Untracked files (build artefacts, screenshots, lockfiles) do not count as uncommitted work; a worktree whose git cannot
 * be read keeps its chat and says why in the log.
 *
 * Pins live in the desktop's local storage, so the board reports them here (`syncPinnedChats`); until a desktop has
 * done that the job does nothing: it cannot know what is pinned.
 */
import { existsSync } from "node:fs"
import simpleGit from "simple-git"
import { getSqlite } from "../db"
import { getJson, setJson } from "../db/kv"
import { archiveWorkspaceChat } from "../chat-archive"
import { chatHasOpenVersion, chatResultStates } from "../preview-results"
import { tm } from "../i18n"
import { postOrchestratorStatus } from "../project-orchestrator/status-note"
import { autoApplyOn, readAutoApply, setApplyError } from "../preview-results/apply-state"
import { getRunRegistry } from "../runs/registry"
import { subChatIdsOfChats } from "../sub-chat-transcript-cache"
import { pendingPlanApprovalsOfSubChats } from "../project-orchestrator/chat-attention"
import { dismissedTaskIds } from "../project-orchestrator/attention-marks"
import { endedUnfinishedTasks } from "./activity"

const DAY_MS = 86_400_000
export const AUTO_ARCHIVE_DAYS = [1, 3, 7, 14, 30] as const
export const DEFAULT_AUTO_ARCHIVE_DAYS = 7
export const AUTO_ARCHIVE_SWEEP_MS = 30 * 60_000
/** Quiet this long (auto-apply's own 7 day window: it never takes older work), a waiting result card / unaccepted version / uncommitted files stop holding a chat. */
export const STALE_HOLD_DAYS = 7
const START_DELAY_MS = 30_000

const SETTING_KEY = "kanban.autoArchive"
const PINS_KEY = "kanban.pinnedChats"
const LAST_KEY = "kanban.autoArchive.last"
/** Every pass that archived something: `{at, count}`, newest last, kept for a month (the board's running total). */
const LOG_KEY = "kanban.autoArchive.log"
const LOG_KEEP_MS = 30 * DAY_MS
const TOTAL_KEY = "kanban.autoArchive.total"
/** Auto-apply's setting: its `off` projects keep their work by hand (see preview-results/apply-state). */
const AUTO_APPLY_KEY = "results.autoApply"
const MAX_LAST_IDS = 50

type Sqlite = ReturnType<typeof getSqlite>

export function isAutoArchiveDays(value: unknown): value is (typeof AUTO_ARCHIVE_DAYS)[number] {
  return typeof value === "number" && (AUTO_ARCHIVE_DAYS as readonly number[]).includes(value)
}

export interface AutoArchiveConfig {
  /** The chosen number of days; `null` is «Выключен». */
  days: number | null
  /** Quiet time counts from here (ms): when auto-archive first started. */
  since: number
  /** Projects whose chats are never archived by themselves. */
  off: string[]
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []
}

/**
 * The setting. The first read stores the start time and takes the projects kept by hand from auto-apply
 * («Принять в сайт» by hand), so a project the owner runs himself is left alone here too.
 */
export function readAutoArchiveConfig(sqlite: Sqlite = getSqlite(), now = Date.now()): AutoArchiveConfig {
  const stored = getJson<{ days?: unknown; since?: unknown; off?: unknown }>(SETTING_KEY, sqlite)
  const days =
    !stored || !("days" in stored) ? DEFAULT_AUTO_ARCHIVE_DAYS : stored.days === null ? null : isAutoArchiveDays(stored.days) ? stored.days : DEFAULT_AUTO_ARCHIVE_DAYS
  if (stored && typeof stored.since === "number") return { days, since: stored.since, off: stringIds(stored.off) }
  const manual = stringIds(getJson<{ off?: unknown }>(AUTO_APPLY_KEY, sqlite)?.off)
  const fresh: AutoArchiveConfig = { days, since: now, off: [...new Set([...stringIds(stored?.off), ...manual])] }
  setJson(SETTING_KEY, fresh, sqlite)
  return fresh
}

/** The chosen number of days; `null` is «Выключен». Nothing stored yet means the default. */
export function readAutoArchiveDays(sqlite: Sqlite = getSqlite()): number | null {
  return readAutoArchiveConfig(sqlite).days
}

export function writeAutoArchiveDays(days: number | null, sqlite: Sqlite = getSqlite()): number | null {
  const value = days === null ? null : isAutoArchiveDays(days) ? days : DEFAULT_AUTO_ARCHIVE_DAYS
  setJson(SETTING_KEY, { ...readAutoArchiveConfig(sqlite), days: value }, sqlite)
  return value
}

export interface PinnedChats {
  ids: Set<string>
  /** A desktop has reported its pins at least once. */
  synced: boolean
}

export function readPinnedChats(sqlite: Sqlite = getSqlite()): PinnedChats {
  const stored = getJson<{ ids?: unknown }>(PINS_KEY, sqlite)
  const ids = Array.isArray(stored?.ids) ? stored.ids.filter((id): id is string => typeof id === "string") : []
  return { ids: new Set(ids), synced: stored !== null }
}

/**
 * The board's pins. `scope` is every chat the desktop could see: its pins replace what was stored for those chats,
 * pins of chats outside it (another window's, archived ones) stay.
 */
export function syncPinnedChats(input: { pinned: readonly string[]; scope: readonly string[] }, sqlite: Sqlite = getSqlite()): number {
  const current = readPinnedChats(sqlite).ids
  const scope = new Set(input.scope)
  const next = new Set<string>([...current].filter((id) => !scope.has(id)))
  for (const id of input.pinned) next.add(id)
  setJson(PINS_KEY, { ids: [...next] }, sqlite)
  return next.size
}

export interface LastAutoArchive {
  at: number
  count: number
  chatIds: string[]
}

export function readLastAutoArchive(sqlite: Sqlite = getSqlite()): LastAutoArchive | null {
  const stored = getJson<Partial<LastAutoArchive>>(LAST_KEY, sqlite)
  if (!stored || typeof stored.at !== "number" || typeof stored.count !== "number") return null
  return { at: stored.at, count: stored.count, chatIds: Array.isArray(stored.chatIds) ? stored.chatIds.filter((id): id is string => typeof id === "string") : [] }
}

interface LogEntry {
  at: number
  count: number
  chatIds?: string[]
}

function readLog(sqlite: Sqlite): LogEntry[] {
  const stored = getJson<unknown>(LOG_KEY, sqlite)
  return Array.isArray(stored) ? stored.filter((e): e is LogEntry => !!e && typeof (e as LogEntry).at === "number" && typeof (e as LogEntry).count === "number") : []
}

/** Everything auto-archive has archived since the board began counting (all time, not only the last pass). */
export function readAutoArchiveTotal(sqlite: Sqlite = getSqlite()): number {
  const stored = getJson<{ count?: unknown }>(TOTAL_KEY, sqlite)
  return typeof stored?.count === "number" ? stored.count : 0
}

/**
 * What the last day looked like: the passes of the past 24 hours added up, so a quiet pass after a busy one does not
 * make the line say «2 chats» when 20 went today.
 */
export function readRecentAutoArchive(now: number, sqlite: Sqlite = getSqlite()): LastAutoArchive | null {
  const recent = readLog(sqlite).filter((entry) => now - entry.at < DAY_MS)
  if (recent.length === 0) return readLastAutoArchive(sqlite)
  const last = readLastAutoArchive(sqlite)
  // The ids follow the count: every pass of the day, newest first (passes logged before ids were kept fall back to the last pass)
  const ids = [...new Set(recent.slice().sort((a, b) => b.at - a.at).flatMap((e) => e.chatIds ?? []))]
  return { at: Math.max(...recent.map((e) => e.at)), count: recent.reduce((n, e) => n + e.count, 0), chatIds: ids.length > 0 ? ids : (last?.chatIds ?? []) }
}

export interface ArchiveCandidate {
  id: string
  projectId: string
  worktreePath: string | null
  branch: string | null
  /** Last activity of the chat, its sub-chats or its runs (ms). */
  lastActivityAt: number
  /** When the chat has been quiet long enough (ms). */
  eligibleAt: number
  /** Quiet for `STALE_HOLD_DAYS`: a waiting card, unaccepted version or uncommitted files no longer hold it. */
  stale?: boolean
}

/** What the server can see about a chat that the plain tables do not say. Injected in tests. */
export interface ArchiveSignals {
  /** Chats an agent is working in right now. */
  busyChatIds(): Set<string>
  /** Chats whose newest result card waits for the owner. */
  waitingResultChatIds(): Set<string>
  /** Of these sub-chats, the chats that wait for a plan to be approved. */
  pendingPlanChatIds(subChatIds: string[]): Promise<Set<string>>
  /** Uncommitted files in the chat's own worktree, or a worktree that cannot be read. */
  isDirty(candidate: ArchiveCandidate): Promise<boolean>
  /** The chat's work holds changes the owner has not accepted or rejected yet. */
  hasOpenVersion(chatId: string): Promise<boolean>
  /** Auto-apply takes finished work of this project by itself (read live). Missing = off: the old, longer hold. */
  autoApplyOn?(projectId: string): boolean
  /** Projects that keep «Принять в сайт» by hand right now (read live; toggling a project later is respected). */
  autoApplyOff?(): string[]
}

/** Gora's own metadata folder at the worktree root; it is not the owner's work. */
const GORA_DIR = ".gora"

/** True when some changed path is not under Gora's own `.gora/` (untracked or modified). */
export function hasUserFiles(files: ReadonlyArray<{ path: string }>): boolean {
  return files.some((file) => file.path !== GORA_DIR && !file.path.startsWith(`${GORA_DIR}/`))
}

/** simple-git marks a file that git does not track with `?` in both columns. */
function isUntracked(file: { index?: string; working_dir?: string }): boolean {
  return file.index === "?" && file.working_dir === "?"
}

const ARTEFACT_DIRS = new Set(["node_modules", "dist", "build", "out", ".next", ".turbo", ".cache", "coverage", "test-results", "playwright-report", "screenshots", "tmp", ".vite"])
const ARTEFACT_FILE = /(\.(png|jpe?g|gif|webp|log|tsbuildinfo)$)|((^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|\.DS_Store)$)/i

/** An untracked path that is build output, a screenshot, a log or a lockfile (git prints a whole untracked folder as `dir/`). */
export function isArtefactPath(path: string): boolean {
  if (path.split("/").some((part) => ARTEFACT_DIRS.has(part))) return true
  return ARTEFACT_FILE.test(path)
}

export function defaultSignals(): ArchiveSignals {
  return {
    busyChatIds: () => {
      try {
        return new Set(getRunRegistry().listActive().map((run) => run.chatId))
      } catch {
        return new Set()
      }
    },
    waitingResultChatIds: () => {
      try {
        return new Set(chatResultStates().filter((entry) => entry.state === "waiting").map((entry) => entry.chatId))
      } catch {
        return new Set()
      }
    },
    pendingPlanChatIds: async (subChatIds) => new Set((await pendingPlanApprovalsOfSubChats(subChatIds)).map((entry) => entry.chatId)),
    isDirty: async (candidate) => {
      // Same reading as the manual archive's warning: a worktree chat with files not committed.
      if (!candidate.worktreePath || !candidate.branch) return false
      if (!existsSync(candidate.worktreePath)) return false
      try {
        // Untracked build output, screenshots and lockfiles are not work; a new source file nobody committed is.
        return hasUserFiles((await simpleGit(candidate.worktreePath).status()).files.filter((file) => !(isUntracked(file) && isArtefactPath(file.path))))
      } catch (error) {
        console.warn(`[kanban] auto-archive: ${candidate.id} kept, git status of its worktree failed:`, error instanceof Error ? error.message : error)
        return true
      }
    },
    hasOpenVersion: async (chatId) => {
      try {
        return await chatHasOpenVersion(chatId)
      } catch {
        return true
      }
    },
    autoApplyOn: (projectId) => autoApplyOn(projectId),
    autoApplyOff: () => {
      try {
        return readAutoApply().off
      } catch {
        return []
      }
    },
  }
}

const TERMINAL_RUN_STATUSES = "'completed','failed','cancelled','interrupted','uncertain'"
const OPEN_TASK_STATUSES = "'queued','running','needs_input','stalled'"
const TERMINAL_TASK_STATUSES = "'done','failed','cancelled'"

/** Task chats whose task is over: a plan waiting in one is the task's deliverable, nobody can approve it any more. */
function finishedTaskChatIds(sqlite: Sqlite, chatIds: readonly string[]): Set<string> {
  if (chatIds.length === 0) return new Set()
  const rows = sqlite.prepare(`SELECT task_chat_id AS id FROM project_tasks WHERE status IN (${TERMINAL_TASK_STATUSES})`).all() as Array<{ id: string | null }>
  const wanted = new Set(chatIds)
  return new Set(rows.flatMap((row) => (row.id && wanted.has(row.id) ? [row.id] : [])))
}

interface Row {
  id: string
  projectId: string
  worktreePath: string | null
  branch: string | null
  lastAt: number
}

/** Helpers' task chats in the board's «Готово» state by what the tables say, with the time they have been quiet (one query). */
function doneChatRows(sqlite: Sqlite): Row[] {
  return sqlite
    .prepare(
      `SELECT c.id AS id, c.project_id AS projectId, c.worktree_path AS worktreePath, c.branch AS branch,
        MAX(COALESCE(c.updated_at, c.created_at, 0) * 1000,
            COALESCE((SELECT MAX(s.updated_at) FROM sub_chats s WHERE s.chat_id = c.id), 0) * 1000,
            COALESCE(lr.lastRunAt, 0)) AS lastAt
       FROM chats c
       LEFT JOIN (SELECT chat_id, MAX(updated_at) AS lastRunAt FROM runs GROUP BY chat_id) lr ON lr.chat_id = c.id
       WHERE c.kind = 'workspace' AND c.archived_at IS NULL AND c.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM project_tasks t WHERE t.task_chat_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM project_tasks t WHERE t.orchestrator_chat_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM project_tasks t WHERE t.task_chat_id = c.id AND t.status IN (${OPEN_TASK_STATUSES}))
         AND c.id NOT IN (SELECT chat_id FROM runs WHERE chat_id IS NOT NULL AND status NOT IN (${TERMINAL_RUN_STATUSES}))`,
    )
    .all() as Row[]
}

export interface ArchiveSelection {
  /** Quiet long enough and clear of every protection: archive these. */
  due: ArchiveCandidate[]
  /** Clear of every protection that needs no git, not yet quiet long enough (the board's «Ещё N уйдут в архив»). */
  upcoming: ArchiveCandidate[]
  /** Chats that were quiet long enough but are held, by reason (for the log). */
  held: { waitingResult: number; dirty: number; openVersion: number }
  /** Due chats whose result card was still waiting (stale rule): logged so the owner can find them in the archive. */
  staleWaiting: string[]
}

/**
 * Pick the chats the job archives. `checkGit` = false skips the two git reads (uncommitted files, unaccepted version):
 * the preview counts with it off, the job runs with it on and only for the chats that are due.
 */
export async function selectAutoArchive(options: {
  days: number
  now?: number
  pinned: ReadonlySet<string>
  /** Quiet time counts from here (ms); before it nothing counts. */
  since?: number
  /** Projects left alone. */
  off?: ReadonlySet<string>
  signals?: ArchiveSignals
  checkGit?: boolean
  sqlite?: Sqlite
}): Promise<ArchiveSelection> {
  const sqlite = options.sqlite ?? getSqlite()
  const now = options.now ?? Date.now()
  const signals = options.signals ?? defaultSignals()
  const quietFor = options.days * DAY_MS
  const busy = signals.busyChatIds()
  const waiting = signals.waitingResultChatIds()

  const off = options.off ?? new Set<string>()
  const liveOff = new Set(signals.autoApplyOff?.() ?? [])
  const byHandMs = Math.max(options.days, STALE_HOLD_DAYS) * DAY_MS
  const held = { waitingResult: 0, dirty: 0, openVersion: 0 }
  // A waiting result card holds a chat only until it is stale. With auto-apply on nothing asks the owner to decide, and
  // the work auto-apply cannot take (partial, cancelled, blocked by unsaved edits) never settles: stale = the setting
  const isStale = (row: Row) => now - row.lastAt >= (signals.autoApplyOn?.(row.projectId) ? quietFor : byHandMs)
  // A failed or cancelled task did not finish: it stays on the board until the owner archives or dismisses it
  const ended = endedUnfinishedTasks(sqlite)
  const dismissed = dismissedTaskIds(ended.map((task) => task.id), sqlite)
  const unfinished = new Set(ended.filter((task) => !dismissed.has(task.id)).map((task) => task.taskChatId))
  let rows = doneChatRows(sqlite).filter((row) => {
    if (options.pinned.has(row.id) || off.has(row.projectId) || liveOff.has(row.projectId) || busy.has(row.id) || unfinished.has(row.id)) return false
    if (waiting.has(row.id) && !isStale(row)) {
      if (now - row.lastAt >= quietFor) held.waitingResult++
      return false
    }
    return true
  })
  if (rows.length === 0) return { due: [], upcoming: [], held, staleWaiting: [] }
  const planChats = await signals.pendingPlanChatIds(subChatIdsOfChats(sqlite, rows.map((row) => row.id)))
  const finishedTasks = planChats.size > 0 ? finishedTaskChatIds(sqlite, [...planChats]) : new Set<string>()
  rows = rows.filter((row) => !planChats.has(row.id) || finishedTasks.has(row.id))

  const candidates: ArchiveCandidate[] = rows.map((row) => ({
    id: row.id,
    projectId: row.projectId,
    worktreePath: row.worktreePath,
    branch: row.branch,
    lastActivityAt: row.lastAt,
    eligibleAt: Math.max(row.lastAt, options.since ?? 0) + quietFor,
    // Only a waiting card that auto-apply left unsettled is let go at the setting without the git checks; any other chat
    // (an unmerged version or tracked changes with no card, auto-apply still retrying) keeps them until the long limit.
    stale: waiting.has(row.id) ? isStale(row) : now - row.lastAt >= byHandMs,
  }))
  const dueCheap = candidates.filter((candidate) => candidate.eligibleAt <= now)
  const upcoming = candidates.filter((candidate) => candidate.eligibleAt > now)
  if (options.checkGit === false) return { due: dueCheap, upcoming, held, staleWaiting: dueCheap.filter((c) => c.stale && waiting.has(c.id)).map((c) => c.id) }

  const due: ArchiveCandidate[] = []
  for (const candidate of dueCheap) {
    if (candidate.stale) {
      due.push(candidate)
      continue
    }
    if (await signals.isDirty(candidate)) {
      held.dirty++
      continue
    }
    if (candidate.worktreePath && (await signals.hasOpenVersion(candidate.id))) {
      held.openVersion++
      continue
    }
    due.push(candidate)
  }
  return { due, upcoming, held, staleWaiting: due.filter((c) => c.stale && waiting.has(c.id)).map((c) => c.id) }
}

export interface AutoArchiveStatus {
  days: number | null
  last: LastAutoArchive | null
  /** Chats that go to the archive once they have been quiet long enough: how many, and when the first goes (ms). */
  upcoming: { count: number; at: number } | null
  /** A desktop has reported its pins: the job runs. */
  active: boolean
  /** Everything auto-archive has archived so far. */
  total: number
}

export async function autoArchiveStatus(options: { now?: number; signals?: ArchiveSignals; sqlite?: Sqlite } = {}): Promise<AutoArchiveStatus> {
  const sqlite = options.sqlite ?? getSqlite()
  const config = readAutoArchiveConfig(sqlite, options.now)
  const days = config.days
  const pins = readPinnedChats(sqlite)
  const last = readRecentAutoArchive(options.now ?? Date.now(), sqlite)
  const total = readAutoArchiveTotal(sqlite)
  if (days === null) return { days, last, upcoming: null, active: false, total }
  const selection = await selectAutoArchive({
    days,
    now: options.now,
    pinned: pins.ids,
    since: config.since,
    off: new Set(config.off),
    signals: options.signals,
    checkGit: false,
    sqlite,
  })
  // Chats already due wait for the next pass (or hold something the pass will keep); only the coming ones are announced.
  const coming = selection.upcoming
  const upcoming = coming.length > 0 ? { count: coming.length, at: Math.min(...coming.map((candidate) => candidate.eligibleAt)) } : null
  return { days, last, upcoming, active: pins.synced, total }
}

/** The apply errors of chats that are archived, trashed or gone: nothing will retry them, they only fill the store. */
function clearErrorsOfArchivedChats(sqlite: Sqlite): void {
  try {
    const stored = getJson<Record<string, unknown>>("results.applyErrors", sqlite) ?? {}
    for (const chatId of Object.keys(stored)) {
      const row = sqlite.prepare("SELECT archived_at AS archivedAt, deleted_at AS deletedAt FROM chats WHERE id = ?").get(chatId) as { archivedAt: number | null; deletedAt: number | null } | undefined
      if (!row || row.archivedAt !== null || row.deletedAt !== null) setApplyError(chatId, null)
    }
  } catch (error) {
    console.warn("[kanban] auto-archive: apply errors not cleaned:", error instanceof Error ? error.message : error)
  }
}

/** One line per project's main chat: which chats went to the archive with work that was not added to the site. */
function noteArchivedWithWork(sqlite: Sqlite, chatIds: string[]): void {
  try {
    const byMain = new Map<string, string[]>()
    for (const chatId of chatIds) {
      const row = sqlite
        .prepare("SELECT t.orchestrator_chat_id AS main, c.name AS name FROM project_tasks t JOIN chats c ON c.id = t.task_chat_id WHERE t.task_chat_id = ?")
        .get(chatId) as { main: string | null; name: string | null } | undefined
      if (!row?.main) continue
      byMain.set(row.main, [...(byMain.get(row.main) ?? []), row.name?.trim() || chatId])
    }
    for (const [main, names] of byMain) {
      postOrchestratorStatus(main, tm("srvMisc.orchestrator.archivedWithWork", { count: names.length, names: names.slice(0, 5).map((name) => `«${name}»`).join(", ") }))
    }
  } catch {
    /* a courtesy line */
  }
}

let running = false

/** One pass: archive what is due. Returns the archived chat ids. */
export async function autoArchivePass(options: { now?: number; signals?: ArchiveSignals; archive?: (chatId: string) => void; sqlite?: Sqlite } = {}): Promise<string[]> {
  if (running) return []
  const sqlite = options.sqlite ?? getSqlite()
  const now = options.now ?? Date.now()
  const config = readAutoArchiveConfig(sqlite, now)
  const days = config.days
  const pins = readPinnedChats(sqlite)
  if (days === null || !pins.synced) return []
  running = true
  try {
    const { due, held, staleWaiting } = await selectAutoArchive({
      days,
      now,
      pinned: pins.ids,
      since: config.since,
      off: new Set(config.off),
      signals: options.signals,
      checkGit: true,
      sqlite,
    })
    const archive = options.archive ?? ((chatId: string) => void archiveWorkspaceChat(chatId, { deleteWorktree: false }))
    const archived: string[] = []
    for (const candidate of due) {
      try {
        archive(candidate.id)
        archived.push(candidate.id)
      } catch (error) {
        console.warn(`[kanban] auto-archive: ${candidate.id} was not archived:`, error)
      }
    }
    if (archived.length > 0) {
      setJson(LAST_KEY, { at: now, count: archived.length, chatIds: archived.slice(0, MAX_LAST_IDS) } satisfies LastAutoArchive, sqlite)
      setJson(LOG_KEY, [...readLog(sqlite).filter((entry) => now - entry.at < LOG_KEEP_MS), { at: now, count: archived.length, chatIds: archived.slice(0, MAX_LAST_IDS) }], sqlite)
      setJson(TOTAL_KEY, { count: readAutoArchiveTotal(sqlite) + archived.length }, sqlite)
      console.log(`[kanban] auto-archive: ${archived.length} finished chat(s) quiet for ${days} day(s) archived`)
    }
    clearErrorsOfArchivedChats(sqlite)
    if (staleWaiting.length > 0) {
      noteArchivedWithWork(sqlite, staleWaiting.filter((id) => archived.includes(id)))
      console.log(`[kanban] auto-archive: archived with a result card still waiting (restore from Архив): ${staleWaiting.join(", ")}`)
    }
    if (held.waitingResult + held.dirty + held.openVersion > 0) {
      console.log(`[kanban] auto-archive: held ${held.waitingResult} (result card waiting), ${held.dirty} (uncommitted files), ${held.openVersion} (unaccepted version)`)
    }
    return archived
  } finally {
    running = false
  }
}

let started = false

/** The server's job: a pass shortly after start, then every 30 minutes. */
export function startAutoArchive(): void {
  if (started) return
  started = true
  const pass = () => void autoArchivePass().catch((error) => console.warn("[kanban] auto-archive pass failed:", error))
  setTimeout(pass, START_DELAY_MS).unref?.()
  setInterval(pass, AUTO_ARCHIVE_SWEEP_MS).unref?.()
}
