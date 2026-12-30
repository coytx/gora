/**
 * Finished work goes into the main site by itself (owner, 2026-11-26: the accept buttons were work for nothing).
 *
 * What is taken: a task that reports done (completed; a later turn typed in its chat counts as a new finish), or a chat
 * with its own copy whose turn ended well, with changes
 * the main site does not have, in a project that has not kept the manual way. It is added once its «Было/Стало»
 * pictures are taken (the desktop takes them), or PICTURE_WAIT_MS after it finished when nothing takes them (the card
 * then has no pictures). Only work finished after this came is taken (`since`): older versions keep «Добавить в сайт».
 *
 * Every addition is a merge commit, so «Отменить» reverts exactly it. An overlap goes back to the task's own agent,
 * once per state of its work. A main folder with unsaved edits does not stop it: the merge is made beside them (the
 * files the owner is editing are never touched); only when the work changes those very files does it wait for the next
 * look. Either way the project's main chat is told once.
 *
 * What is held back says why on its card and in the main chat: made-up facts the owner has not decided on yet, and a task
 * closed with a partial report or by hand. A merge that failed for another reason is tried again a few times, further apart.
 */
import { getSqlite } from "../db"
import { getRuntime } from "../../runtime"
import { RUN_STATUS_CHANGED_CHANNEL, type RunStatusChangedPayload } from "../../../shared/run-status-events"
import { acceptVersion, chatVersionTarget, gitRootOf, inspectVersion, kvVersionStore, MAIN_MOVED, RECENT_EDITS, revertApplied, type AcceptResult } from "../preview-version"
import { agentIsWorking, includedChats, invalidateResultCaches, latestCardFor, markFinal, markUndone, pendingMadeUpForChat, rescanCard, saveCapture } from "./index"
import { isApplyHeld } from "../project-workspace/settings"
import { firstTelling, appliedFor, autoShotsOn, errorRecordFor, readAutoApply, saveApplied, setApplyError, type AutoApplyConfig } from "./apply-state"

/** How long a finished version waits for its pictures before it goes in without them. */
export const PICTURE_WAIT_MS = 90_000
const SWEEP_MS = 60_000
/** Unsaved edits in the main folder that have blocked the same work this long are retried less often... */
const MAIN_DIRTY_SLOW_AFTER_MS = 10 * 60_000
const MAIN_DIRTY_SLOW_RETRY_MS = 10 * 60_000
/** ...and after this long the project's main agent is woken once to settle them (commit or discard). */
const MAIN_DIRTY_WAKE_AFTER_MS = 30 * 60_000
const KICK_DELAY_MS = 3_000
/** A failed merge (git lock, timeout, no branch) is tried again after these waits, then left to the owner. */
const FAILED_RETRY_DELAYS_MS = [1, 5, 15, 60].map((minutes) => minutes * 60_000)
/** Older finished work is never taken by itself (unless its card already said it waits and goes in by itself). */
const MAX_AGE_MS = 7 * 24 * 3_600_000
const DEPENDENCY_FILE = /(^|\/)(package\.json|pnpm-lock\.yaml|yarn\.lock|package-lock\.json|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock)$/

// One addition (or undo) at a time per project: two merges into one folder must not overlap.
const queues = new Map<string, Promise<unknown>>()
function inProject<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(projectId) ?? Promise.resolve()
  const next = previous.then(work, work)
  queues.set(projectId, next.catch(() => undefined))
  return next
}

/** Resolves when no addition or undo is running for the project (a rollout waits for it after setting a hold). */
export async function waitForProjectIdle(projectId: string, timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  // The queue only holds merges already started; a pass that is still checking a candidate has not entered it yet.
  // With the hold set, that pass can no longer merge (applyChat re-checks inside the queue), so waiting for the queue
  // to drain, then for the pass to leave its current candidate, is enough.
  for (;;) {
    const pending = queues.get(projectId)
    if (pending) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); timer.unref?.() })
      const done = pending.then(() => true as const, () => true as const)
      try {
        if (!(await Promise.race([done, timeout]))) return false
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    if (!passRunning) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

type AppliedEvent = { projectId: string; chatId: string; dependencies: boolean; undo: boolean }
const listeners = new Set<(event: AppliedEvent) => void>()

/** The main site moved (work added or taken back): the server reinstalls a running main preview when dependencies changed. */
export function onApplied(listener: (event: AppliedEvent) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function tell(event: AppliedEvent): void {
  for (const listener of listeners) {
    try {
      listener(event)
    } catch {
      /* a listener's trouble is its own */
    }
  }
  try {
    getRuntime().events.publish("results:applied", { projectId: event.projectId, chatId: event.chatId, undo: event.undo })
  } catch {
    /* no runtime in tests */
  }
}

function chatName(chatId: string): string | null {
  try {
    const row = getSqlite().prepare("select name from chats where id = ?").get(chatId) as { name: string | null } | undefined
    return row?.name?.trim() || null
  } catch {
    return null
  }
}

/** A one-line status for the main chat of the project the chat's task belongs to (no turn is started for it). */
async function tellMainChat(chatId: string, text: string, key: string): Promise<void> {
  try {
    const row = getSqlite().prepare("select id, orchestrator_chat_id as orchestratorChatId from project_tasks where task_chat_id = ?").get(chatId) as { id: string; orchestratorChatId: string | null } | undefined
    if (!row?.orchestratorChatId) return
    if (!firstTelling(key)) return
    const { projectTaskRunner } = await import("../project-orchestrator/runner")
    projectTaskRunner.notifyOrchestrator(row.orchestratorChatId, text, { decision: false, status: text, dedupeKey: `apply:${key}` })
  } catch {
    /* the notice is a courtesy: the merge stands without it */
  }
}

/**
 * Finished work stays blocked by unsaved edits in the project's main folder: say it to the main agent in a message that
 * starts a turn (one per set of files), so it commits or discards them, or asks the owner when it is unsure.
 */
async function wakeMainAboutBlock(projectId: string, chatId: string, name: string | null, files: string[]): Promise<boolean> {
  try {
    const row = getSqlite().prepare("select orchestrator_chat_id as orchestratorChatId from project_tasks where task_chat_id = ?").get(chatId) as { orchestratorChatId: string | null } | undefined
    if (!row?.orchestratorChatId) return false
    const { projectTaskRunner } = await import("../project-orchestrator/runner")
    const list = [...files].sort().slice(0, 10).join(", ")
    // i18n-ignore: a message for the project's main agent
    const text = `Finished work (for example "${name ?? chatId}") has been blocked from reaching the main site for more than 30 minutes by uncommitted edits in the project's main folder, in these files: ${list}. Look at them (git status/diff in the main folder): commit them if they are real work, discard them if they are leftovers, and if you are not sure ask the owner with ask_owner. Gora adds the finished work by itself on the next look.`
    projectTaskRunner.notifyOrchestrator(row.orchestratorChatId, text, { decision: true, dedupeKey: `apply-blocked:${projectId}:${[...files].sort().join("|")}` })
    return true
  } catch {
    return false
  }
}

/**
 * Add a chat's work to the main site («Принять в сайт» by hand, or by itself): the merge, the cards of the chat and of
 * the chats inside it settled, the commit kept for «Отменить», a failure kept for the card and the preview.
 */
export async function applyChat(chatId: string, options: { auto: boolean; now?: () => number; recentEditMs?: number }): Promise<AcceptResult> {
  const target = chatVersionTarget(chatId)
  if (!target?.worktreePath) return { ok: false, code: "no-copy" }
  const now = options.now ?? Date.now
  return inProject(target.projectId, async () => {
    // The hold may have been set while the pass was busy with its checks: nothing automatic goes in during a rollout
    if (options.auto && isApplyHeld(target.projectId, now())) return { ok: false, code: "nothing", message: "held" } as AcceptResult
    const included = await includedChats(chatId).catch(() => [] as string[])
    const before = await inspectVersion(target, kvVersionStore())
    const name = chatName(chatId)
    // Taken back before: the earlier work is still in the chat's copy and goes in again with the new
    const earlier = appliedFor(chatId)
    const takenBack = earlier?.undoneAt ? earlier.commit : undefined
    // A follow-up may have started during the pass's checks or the wait in this queue: adding by itself would then commit
    // the agent's half-written files. The end of its turn brings the next look.
    const busy = options.auto ? () => agentIsWorking(chatId) : undefined
    const result = await acceptVersion(target, kvVersionStore(), { ...(name ? { message: `Gora: ${name}` } : {}), now, aroundUnsaved: options.auto, ...(options.recentEditMs !== undefined ? { recentEditMs: options.recentEditMs } : {}), ...(takenBack ? { takenBack } : {}), ...(busy ? { busy } : {}) })
    if (result.ok) {
      markFinal(chatId, "accepted")
      for (const other of included) {
        markFinal(other, "accepted")
        setApplyError(other, null)
      }
      if (result.commit) saveApplied({ chatId, projectId: target.projectId, commit: result.commit, at: now(), auto: options.auto, included })
      setApplyError(chatId, null)
      // Work that was taken back is not in the file list: whether it changed dependencies is not known, so assume it did
      tell({ projectId: target.projectId, chatId, dependencies: Boolean(takenBack) || before.fileList.some((file) => DEPENDENCY_FILE.test(file)), undo: false })
      // i18n-ignore: a status line for the project's main chat
      if (result.withUnsavedEdits) await tellMainChat(chatId, `Влив «${name ?? chatId}» выполнен, в основной папке были несохранённые правки: они не тронуты.`, `done:${chatId}:${before.fingerprint}`)
    } else if (result.code === "conflict" || result.code === "main-dirty" || result.code === "failed") {
      const previous = errorRecordFor(chatId)
      // The state after the attempt: it may have committed the copy's files before failing, and the same work must match next time
      const { fingerprint } = await inspectVersion(target, kvVersionStore()).catch(() => before)
      const waitingForEdits = result.code === "main-dirty" && options.auto && !(previous?.code === "main-dirty" && previous.fingerprint === fingerprint)
      // i18n-ignore: a status line for the project's main chat
      if (waitingForEdits) {
        const text = result.message === MAIN_MOVED
          ? `Влив «${name ?? chatId}» повторится: основная ветка сдвинулась, пока он готовился (с правками в папке всё в порядке).` // i18n-ignore: a status line for the project's main chat
          : result.message === RECENT_EDITS
            ? `Влив «${name ?? chatId}» ждёт: в основной папке только что менялись файлы. Он пройдёт сам, когда правки на пару минут затихнут.` // i18n-ignore: a status line for the project's main chat
            : `Влив «${name ?? chatId}» ждёт: в основной папке есть несохранённые правки${result.conflicts?.length ? ` в тех же файлах (${result.conflicts.slice(0, 5).join(", ")})` : ""}. Он пройдёт сам, когда правки будут сохранены.` // i18n-ignore: a status line for the project's main chat
        await tellMainChat(chatId, text, `wait:${chatId}:${fingerprint}`)
      }
      const same = previous?.fingerprint === fingerprint && previous.code === result.code
      // Only Gora's own attempts count towards giving up; a hand-pressed add leaves the count as it was
      const tries = (same ? (previous.tries ?? 0) : 0) + (options.auto && result.code === "failed" ? 1 : 0)
      const gaveUp = result.code === "failed" && tries > FAILED_RETRY_DELAYS_MS.length
      if (result.code === "failed" && options.auto && (tries === 1 || gaveUp)) {
        const reason = result.message ? ` (${result.message.slice(0, 200)})` : ""
        const text = gaveUp
          ? `Влив «${name ?? chatId}» не прошёл${reason}, повторы закончились. Устраните причину и нажмите «Добавить в сайт» на карточке результата.` // i18n-ignore: a status line for the project's main chat
          : `Влив «${name ?? chatId}» не прошёл${reason}. Gora повторит его ещё несколько раз.` // i18n-ignore: a status line for the project's main chat
        await tellMainChat(chatId, text, `failed:${chatId}:${fingerprint}:${gaveUp}`)
      }
      const firstAt = same ? (previous.firstAt ?? previous.at) : now()
      let mainWoken = same ? Boolean(previous.mainWoken) : false
      if (options.auto && result.code === "main-dirty" && !mainWoken && result.conflicts?.length && now() - firstAt >= MAIN_DIRTY_WAKE_AFTER_MS) {
        mainWoken = await wakeMainAboutBlock(target.projectId, chatId, name, result.conflicts)
      }
      setApplyError(chatId, {
        code: result.code,
        conflicts: result.conflicts ?? [],
        ...(result.message ? { message: result.message.slice(0, 300) } : {}),
        at: now(),
        fingerprint,
        agentAsked: previous?.fingerprint === fingerprint ? previous.agentAsked : false,
        firstAt,
        mainWoken,
        ...(tries ? { tries } : {}),
        ...(gaveUp ? { gaveUp } : {}),
      })
    }
    invalidateResultCaches()
    return result
  })
}

export type UndoResult = { ok: true } | { ok: false; code: "not-applied" | "main-dirty" | "conflict" | "failed"; conflicts?: string[] }

/** «Отменить»: the merge that brought the chat's work in is reverted by a new commit; the chats inside it read taken back too. */
export async function undoApplied(chatId: string, now: () => number = Date.now): Promise<UndoResult> {
  const record = appliedFor(chatId)
  if (!record || record.undoneAt) return { ok: false, code: "not-applied" }
  const target = chatVersionTarget(chatId)
  if (!target) return { ok: false, code: "not-applied" }
  return inProject(record.projectId, async (): Promise<UndoResult> => {
    // Undone (or added anew) while this one waited for its turn
    const current = appliedFor(chatId)
    if (!current || current.undoneAt || current.commit !== record.commit) return { ok: false, code: "not-applied" }
    // i18n-ignore: a commit message in the owner's repository
    const result = await revertApplied(gitRootOf(target), record.commit, `Gora: отменено «${chatName(chatId) ?? chatId}»`)
    if (!result.ok) return { ok: false, code: result.code, ...(result.conflicts ? { conflicts: result.conflicts } : {}) }
    saveApplied({ ...record, undoneAt: now() })
    markUndone(chatId, now())
    for (const other of record.included) markUndone(other, now())
    invalidateResultCaches()
    tell({ projectId: record.projectId, chatId, dependencies: true, undo: true })
    return { ok: true }
  })
}

interface Candidate {
  chatId: string
  projectId: string
  /** When the work was finished (ms). */
  doneAt: number
  taskId: string | null
  /** A task that reads done without a completed report (partial, or marked resolved): shown as not added, never merged by itself. */
  unfinished?: boolean
}

/**
 * When the last turn of a task chat ended, if it ended well: a follow-up typed there does not move the task's own
 * finish time. A turn Gora woke by itself is not a follow-up.
 */
function lastTurnEndedAt(chatId: string): number {
  const run = getSqlite()
    .prepare(
      `select status, finished_at as finishedAt from runs
       where chat_id = ? and parent_run_id is null and target in ('workspace', 'project-task')
         and coalesce(json_extract(input_json, '$.input.backgroundWake'), 0) not in (1, 'true')
       order by accepted_at desc, created_at desc limit 1`,
    )
    .get(chatId) as { status?: string; finishedAt?: number | null } | undefined
  return run?.status === "completed" ? (run.finishedAt ?? 0) : 0
}

/** Finished work after `since` in projects that take it by themselves: done tasks, and other copies' completed turns. */
function candidates(config: AutoApplyConfig): Candidate[] {
  const sqlite = getSqlite()
  const off = new Set(config.off)
  const out = new Map<string, Candidate>()
  const tasks = sqlite
    .prepare(
      `select id, task_chat_id as chatId, project_id as projectId, finished_at as finishedAt, json_extract(report, '$.status') as report from project_tasks
       where status = 'done' and finished_at >= ?
         -- an archived or trashed chat is put away: its error records are cleaned (kanban/auto-archive), so it would be reported for ever
         and not exists (select 1 from chats c where c.id = project_tasks.task_chat_id and (c.archived_at is not null or c.deleted_at is not null))`,
    )
    .all(Math.floor(config.since / 1000)) as Array<{ id: string; chatId: string; projectId: string; finishedAt: number; report: string | null }>
  for (const task of tasks) {
    if (off.has(task.projectId)) continue
    const unfinished = task.report !== "completed"
    const doneAt = unfinished ? task.finishedAt * 1000 : Math.max(task.finishedAt * 1000, lastTurnEndedAt(task.chatId))
    out.set(task.chatId, { chatId: task.chatId, projectId: task.projectId, doneAt, taskId: task.id, ...(unfinished ? { unfinished } : {}) })
  }
  const turns = sqlite
    .prepare(
      `select r.chat_id as chatId, c.project_id as projectId, max(r.finished_at) as finishedAt from runs r
       join chats c on c.id = r.chat_id
       where r.target = 'workspace' and r.status = 'completed' and r.finished_at >= ? and c.kind = 'workspace'
         and c.deleted_at is null and c.archived_at is null and c.worktree_path is not null
         and not exists (select 1 from project_tasks t where t.task_chat_id = c.id)
       group by r.chat_id`,
    )
    .all(config.since) as Array<{ chatId: string; projectId: string; finishedAt: number }>
  for (const turn of turns) {
    if (off.has(turn.projectId) || out.has(turn.chatId)) continue
    out.set(turn.chatId, { chatId: turn.chatId, projectId: turn.projectId, doneAt: turn.finishedAt, taskId: null })
  }
  return [...out.values()].sort((a, b) => a.doneAt - b.doneAt)
}

/** Ask a task's agent to bring the main site into its copy and settle the overlap; Gora adds it again by itself. */
async function askTaskAgent(taskId: string, conflicts: string[], takenBack: boolean): Promise<boolean> {
  try {
    const { projectTaskRunner } = await import("../project-orchestrator/runner")
    const files = conflicts.length ? ` Files that overlap: ${conflicts.slice(0, 20).join(", ")}.` : ""
    // i18n-ignore: instructions for the model
    const undone = takenBack ? " An earlier addition of your work was taken back from the main site, so merging that branch removes it from your copy too: bring back what this task still needs." : ""
    // i18n-ignore: instructions for the model
    const message = `Gora could not add your finished work to the main site: it overlaps with changes that reached the main site meanwhile.${files}${undone} Merge the main site's current branch into your copy, resolve every overlap keeping the intent of both sides, run the checks, commit, and report done again. Gora then adds it to the site by itself. Do not ask the owner about it.`
    await projectTaskRunner.sendToTask(taskId, message, "after_turn")
    return true
  } catch {
    return false
  }
}

async function askOnce(chatId: string, taskId: string | null): Promise<void> {
  const error = errorRecordFor(chatId)
  if (!taskId || !error || error.code !== "conflict" || error.agentAsked) return
  if (await askTaskAgent(taskId, error.conflicts, Boolean(appliedFor(chatId)?.undoneAt))) setApplyError(chatId, { ...error, agentAsked: true })
}

/** The chat whose made-up facts still wait for the owner: this one, or an earlier one of the chain that would go in with it. */
async function madeUpWaiting(chatId: string): Promise<string | null> {
  for (const id of [chatId, ...(await includedChats(chatId).catch(() => [] as string[]))]) {
    if (pendingMadeUpForChat(id) > 0) return id
  }
  return null
}

/** Finished work that does not go in by itself: keep why for the card and tell the main chat, once per state of the work. */
async function holdBack(chatId: string, code: "made-up" | "unfinished", fingerprint: string, now: number, other?: string): Promise<void> {
  const previous = errorRecordFor(chatId)
  const message = other && other !== chatId ? (chatName(other) ?? other) : undefined
  if (previous?.code === code && previous.fingerprint === fingerprint && previous.message === message) return
  setApplyError(chatId, { code, conflicts: [], ...(message ? { message } : {}), at: now, fingerprint, agentAsked: false, firstAt: now })
  invalidateResultCaches()
  const name = chatName(chatId) ?? chatId
  const text = code === "made-up"
    ? `Влив «${name}» ждёт: есть придуманные данные без подтверждения${message ? ` (в чате «${message}»)` : ""}. Подтвердите, замените или оставьте их на карточке результата, после этого он пройдёт сам.` // i18n-ignore: a status line for the project's main chat
    : `«${name}» не добавлено в сайт: задача закрыта вручную или отчёт о ней неполный. Проверьте и нажмите «Добавить в сайт» на карточке результата или попросите агента задачи доделать и отчитаться о готовности.` // i18n-ignore: a status line for the project's main chat
  await tellMainChat(chatId, text, `${code}:${chatId}:${fingerprint}`)
}

let passRunning = false
let passAgain = false

/** One look at everything that may go in now. */
export async function autoApplyPass(now = Date.now()): Promise<void> {
  if (passRunning) {
    passAgain = true
    return
  }
  passRunning = true
  try {
    const config = readAutoApply(now)
    for (const candidate of candidates(config)) {
      // Too old, unless its card already said it waits and goes in by itself: that holds for the state it was said about
      const waiting = errorRecordFor(candidate.chatId)
      // A hold on unsaved edits is rewritten while it is being retried: one left untouched for longer than that had already
      // expired (before this exemption) and must not go in out of the blue
      const promised = waiting?.code === "made-up" || (waiting?.code === "main-dirty" && now - waiting.at < MAX_AGE_MS) ? waiting.fingerprint : null
      const old = now - candidate.doneAt > MAX_AGE_MS
      if (old && !promised) continue
      // A rollout holds the project: finished work waits (it goes in after the hold ends or is released)
      if (isApplyHeld(candidate.projectId)) continue
      // Added after it was finished (or added and taken back): nothing new until the chat finishes again
      const applied = appliedFor(candidate.chatId)
      if (applied && applied.at >= candidate.doneAt) continue
      if (agentIsWorking(candidate.chatId)) continue
      const target = chatVersionTarget(candidate.chatId)
      if (!target?.worktreePath) continue
      const info = await inspectVersion(target, kvVersionStore())
      if (info.state !== "version") continue
      if (old && info.fingerprint !== promised) continue
      const error = errorRecordFor(candidate.chatId)
      const sameState = error?.fingerprint === info.fingerprint ? error : null
      // Already said why for this state (and a failed hand-pressed add keeps its own reason)
      if (candidate.unfinished && sameState && sameState.code !== "made-up") continue
      // An overlap is for the task's agent; the same state is not merged again
      if (sameState?.code === "conflict") {
        await askOnce(candidate.chatId, candidate.taskId)
        continue
      }
      // A failure of another kind may pass by itself: a few more tries, further apart
      if (sameState?.code === "failed") {
        const tries = sameState.tries ?? 1
        if (tries > FAILED_RETRY_DELAYS_MS.length || now - sameState.at < FAILED_RETRY_DELAYS_MS[tries - 1]!) continue
      }
      // ...and not every minute for ever: blocked for a while, look again every few minutes
      if (error?.code === "main-dirty" && error.fingerprint === info.fingerprint && now - (error.firstAt ?? error.at) >= MAIN_DIRTY_SLOW_AFTER_MS && now - error.at < MAIN_DIRTY_SLOW_RETRY_MS) continue
      // The pictures first: «Было» must be the site before this work came in
      const card = latestCardFor(candidate.chatId)
      const open = Boolean(card && !card.final)
      const pictured = open && card!.fingerprint === info.fingerprint
      if (!pictured) {
        // Pictures switched off: nothing is coming, no waiting
        if (autoShotsOn() && now - candidate.doneAt < PICTURE_WAIT_MS) {
          // Look again the moment the wait is over, not at the next sweep
          scheduleKick(candidate.doneAt + PICTURE_WAIT_MS - now + 500)
          continue
        }
        // A card without pictures only where there is no card at all (an older card keeps its pictures)
        if (!open) {
          const saved = await saveCapture({ chatId: candidate.chatId, fingerprint: info.fingerprint, mainHead: null, cardId: null, failed: true, shots: {}, regions: {} }).catch(() => null)
          // Without a card nothing was looked at for made-up facts: the next look tries again
          if (saved && !saved.ok) continue
        } else await rescanCard(candidate.chatId)
      }
      if (candidate.unfinished) {
        await holdBack(candidate.chatId, "unfinished", info.fingerprint, now)
        continue
      }
      const madeUp = await madeUpWaiting(candidate.chatId)
      if (madeUp) {
        await holdBack(candidate.chatId, "made-up", info.fingerprint, now, madeUp)
        continue
      }
      const result = await applyChat(candidate.chatId, { auto: true })
      // Only an overlap found now is for the agent: a pass that stepped back (held, or it is working) asks nothing
      if (!result.ok && result.code === "conflict" && !isApplyHeld(candidate.projectId)) await askOnce(candidate.chatId, candidate.taskId)
    }
  } catch (error) {
    console.warn("[auto-apply] pass failed:", error instanceof Error ? error.message : error)
  } finally {
    passRunning = false
    if (passAgain) {
      passAgain = false
      kickAutoApply()
    }
  }
}

let kickTimer: ReturnType<typeof setTimeout> | null = null

function scheduleKick(delayMs: number): void {
  if (kickTimer) return
  kickTimer = setTimeout(() => {
    kickTimer = null
    void autoApplyPass()
  }, Math.max(delayMs, KICK_DELAY_MS))
  kickTimer.unref?.()
}

/** Look again in a moment (a finished turn, a task done, the switch turned on). */
export function kickAutoApply(): void {
  scheduleKick(KICK_DELAY_MS)
}

let started = false

/** Watch finished turns and tasks, and look again every minute (pictures arriving, a restart, a missed event). */
export function startAutoApply(): void {
  if (started) return
  started = true
  readAutoApply()
  try {
    getRuntime().events.subscribe((event) => {
      if (event.channel !== RUN_STATUS_CHANGED_CHANNEL) return
      if ((event.payload as RunStatusChangedPayload | undefined)?.status === "completed") kickAutoApply()
    })
  } catch {
    /* no runtime: the sweep still runs */
  }
  void import("../project-orchestrator/runner")
    .then(({ projectOrchestratorEvents }) =>
      projectOrchestratorEvents.on("event", (event: { type?: string }) => {
        if (event?.type === "tasks-changed") kickAutoApply()
      }),
    )
    .catch(() => undefined)
  const timer = setInterval(() => void autoApplyPass(), SWEEP_MS)
  timer.unref?.()
  kickAutoApply()
}
