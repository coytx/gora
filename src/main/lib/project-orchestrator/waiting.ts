/**
 * Durable waiting (task lifecycle). A task that has to wait for something long (other tasks, a background run, a
 * delay) says so with `task_report {status: "waiting", wake: {...}}`, or ends its turn with a ScheduleWakeup call.
 * The turn ends, the task is parked (`needs_input`, never `done`, so nothing that depends on it starts and nothing is
 * merged), and Gora wakes it with a message when a wake condition holds. The record lives in the profile database.
 * Pure helpers: the runner owns the I/O.
 */
import { DURABLE_WAIT_MAX_MS, type TaskWaiting, type TaskWakeConditions } from "./attention-marks"
import type { TaskReport } from "./types"

/** The shortest and longest a ScheduleWakeup delay is taken as. */
export const WAKEUP_MIN_MS = 60_000
/** An untilPid wake is believed only after this long (a sandbox pid looks exited at once). */
export const PID_WAKE_MIN_MS = 120_000
/** «My background job finished» is believed only after this long: the follow-up turn of a job that just reported back is starting. */
export const BACKGROUND_WAKE_GRACE_MS = 30_000
/** A task that just declared «waiting for my subagents» gets this long before an empty child list counts as «finished» (it may not have started them yet). */
export const SUBAGENT_WAKE_GRACE_MS = 60_000
/** After this many wakes in a row by a subagent / background condition alone, the conditions stop waking that task (time and task conditions still do). */
export const MAX_CONDITION_WAKES = 3

/** The message of Gora's one automatic nudge after a turn that ended without task_report (model-facing). */
// i18n-ignore: text for the agent
export const NO_REPORT_NUDGE =
  "[Gora] Your turn ended without a task_report, so the task is not finished. If the work is done, call task_report now (status completed, partial or blocked). " +
  "If you are waiting for something (other tasks, a long background run, a delay), call task_report with status \"waiting\" and wake: {tasks: [task ids that must report done], subagents: true (your sub-agents finished), backgroundJob: true (your background job finished), releaseLock: <target> (a release lock another task holds is free), afterMinutes, untilFile, untilPid}: Gora wakes you with a message when it holds. " +
  "Do not end a turn with ScheduleWakeup or a plain \"I am waiting\" line instead. " +
  "If the work is finished and only the owner has to look at it, that is not a wait: report status completed (with screenshots or the result), or status waiting with wake {owner: true}, never a long afterMinutes timer."

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000))

/** A wait that is only a timer (no task, subagent, background job, file or pid to watch) is clamped to this: nobody but the clock ends it. */
export const TIMER_WAIT_MAX_MINUTES = 60
/** A timer-only wait longer than this, or none at all, is taken as «waiting for the owner's look», not as a wait for work. */
export const OWNER_REVIEW_TIMER_MINUTES = 120

type WaitingReport = Pick<TaskReport, "summary" | "wake"> & { status?: TaskReport["status"]; nextSteps?: readonly string[] }

/** Whether the wake names something that really ends (tasks, sub-agents, a background job, a file, a pid). */
export function hasWorkWake(wake: TaskReport["wake"] | undefined): boolean {
  return Boolean(wake && (wake.tasks?.length || wake.subagents || wake.backgroundJob || wake.untilFile || wake.untilPid !== undefined || wake.releaseLock))
}

const ASKS_OWNER = /\b(?:owner|user|reviewer)\b[^.\n]{0,30}\b(?:review|look|approv\w*|confirm\w*|decid\w*|feedback|verdict|sign[- ]?off)\b|\b(?:review|look|approval|feedback|sign[- ]?off)\b[^.\n]{0,40}\b(?:by|from|of)\s+(?:the\s+)?(?:owner|user)\b|\bawaiting\s+(?:the\s+)?(?:owner|user|approval|review|feedback)\b|\bready\s+for\s+(?:the\s+)?(?:owner'?s?\s+|your\s+)?(?:review|look|approval)\b|жд(?:ёт|ём|ем|ут)\s+(?:ваш|владельц|ответ|проверк|ревью)|на\s+(?:ваш\s+(?:взгляд|просмотр)|ревью|проверку)/i // i18n-ignore: pattern over what agents write, not UI

/**
 * A `waiting` report that is really «the result is ready, the owner has to look»: `wake.owner`, or no work to wait for and
 * no timer, or a long timer with words that ask the owner. Such a task is told to the main chat and reminded, not left to a
 * timer (a finished result once waited 8 h for a 24 h timer nobody was told about).
 */
export function isOwnerReviewWait(report: WaitingReport | null | undefined): boolean {
  if (!report || report.status !== "waiting") return false
  if ((report.wake as { owner?: boolean } | undefined)?.owner === true) return true
  if (hasWorkWake(report.wake)) return false
  const timer = report.wake?.afterMinutes
  // No timer and nothing to wait for: only the owner can end it. A short explicit timer is a clock wait whatever the text says.
  if (timer === undefined) return true
  if (timer <= OWNER_REVIEW_TIMER_MINUTES) return false
  // A long timer (a quota reset, a scheduled slot) is the owner's look only when the text says so.
  return ASKS_OWNER.test([report.summary, ...(report.nextSteps ?? [])].join("\n"))
}

/** The durable record a `waiting` report declares. */
export function waitingFromReport(report: WaitingReport, now: number): TaskWaiting {
  const wake: TaskWakeConditions = {}
  const input = report.wake
  if (input?.tasks?.length) wake.tasks = [...new Set(input.tasks)].slice(0, 50)
  // A timer nothing else ends is short: the task wakes, sees there is nothing left to do and reports. An owner-review wait
  // has no timer at all (an hourly wake of a finished task is a model turn per hour and a new notice each time): only the
  // owner's message, a new action on the task or the longest wait ends it, and the idle watchdog reminds the main chat.
  const ownerReview = isOwnerReviewWait(report)
  const timerOnly = !hasWorkWake(input) && !ownerReview && input?.afterMinutes !== undefined
  // A clock wait is never dropped: it wakes the task at the clamp at the latest (a quota reset is checked hourly, not left to the 24 h cap).
  const minutesToWait = timerOnly ? Math.min(input?.afterMinutes ?? TIMER_WAIT_MAX_MINUTES, TIMER_WAIT_MAX_MINUTES) : ownerReview && !hasWorkWake(input) ? undefined : input?.afterMinutes
  if (minutesToWait) wake.at = now + Math.min(minutesToWait * 60_000, DURABLE_WAIT_MAX_MS)
  if (input?.untilFile) wake.untilFile = input.untilFile
  if (input?.untilPid) wake.untilPid = input.untilPid
  if (input?.subagents) wake.subagents = true
  if (input?.backgroundJob) wake.backgroundJob = true
  if (input?.releaseLock) wake.releaseLock = input.releaseLock
  // No condition at all, or only slow ones: it is woken at the latest after the cap, to decide what to do.
  const until = Math.min(wake.at ?? now + DURABLE_WAIT_MAX_MS, now + DURABLE_WAIT_MAX_MS)
  return { reason: report.summary.trim().slice(0, 300), until, durable: true, since: now, ...(Object.keys(wake).length ? { wake } : {}) }
}

/** The durable record of a turn that ended on a ScheduleWakeup call. */
export function waitingFromWakeup(wakeup: { delayMs: number; reason: string }, now: number): TaskWaiting {
  const delay = Math.min(Math.max(wakeup.delayMs, WAKEUP_MIN_MS), DURABLE_WAIT_MAX_MS)
  return { reason: wakeup.reason, until: now + delay, durable: true, since: now, wake: { at: now + delay } }
}

type Part = { type?: string; text?: string; toolName?: string; input?: Record<string, unknown> }

const toolNameOf = (part: Part): string | null => {
  if (part.type === "dynamic-tool") return part.toolName ?? null
  return typeof part.type === "string" && part.type.startsWith("tool-") ? part.type.slice(5) : null
}

/**
 * The ScheduleWakeup call a turn ended with: the last tool call of the newest assistant message (after the last user
 * message) is ScheduleWakeup. Later text does not matter (the agent says goodbye after it); a later tool call does.
 */
export function trailingScheduleWakeup(messages: unknown[]): { delayMs: number; reason: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: string; parts?: Part[] }
    if (message?.role === "user") return null
    if (message?.role !== "assistant" || !Array.isArray(message.parts)) continue
    let last: Part | null = null
    for (const part of message.parts) if (toolNameOf(part)) last = part
    if (!last) continue
    const name = toolNameOf(last)
    if (!name || !/ScheduleWakeup$/i.test(name)) return null
    const input = last.input ?? {}
    const seconds = Number(input.delaySeconds ?? input.delay_seconds ?? NaN)
    const delayMs = Number.isFinite(seconds) && seconds > 0
      ? seconds * 1000
      : Number.isFinite(Number(input.delayMinutes)) && Number(input.delayMinutes) > 0 ? Number(input.delayMinutes) * 60_000 : 20 * 60_000
    const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 300) : "ScheduleWakeup"
    return { delayMs, reason }
  }
  return null
}

export interface WakeProbe {
  /** A task's status; null when it no longer exists. */
  taskStatus(taskId: string): string | null
  fileExists(path: string): boolean
  /** True while the process still runs. */
  pidAlive(pid: number): boolean
  /** True while a sub-agent (child run) of the waiting task is still running. */
  subagentsRunning?(): boolean
  /** True while background work of the waiting task is alive (a live background process, or a run of its chat). */
  backgroundJobsRunning?(): boolean
  /** False when the task's engine has no readable background jobs (only Claude's tail is known): `backgroundJob` is then ignored. */
  backgroundSupported?: boolean
  /** The task was already woken MAX_CONDITION_WAKES times by subagent / background conditions without progress: those conditions are ignored. */
  ignoreConditionWakes?: boolean
  /** True when the release lock on `target` is this task's to take (free, and it is first in line). */
  lockFree?(target: string): boolean
}

export type WakeDecision = { due: false } | { due: true; why: string; /** Woken by a subagent / background condition (counted against MAX_CONDITION_WAKES). */ condition?: boolean }

/** Whether a durable wait is over, and the line the task is woken with. */
export function evaluateWake(waiting: TaskWaiting, now: number, probe: WakeProbe): WakeDecision {
  const wake = waiting.wake
  if (wake?.tasks?.length) {
    const states = wake.tasks.map((id) => ({ id, status: probe.taskStatus(id) ?? "cancelled" }))
    const ended = states.filter((item) => item.status === "failed" || item.status === "cancelled")
    if (ended.length) {
      return { due: true, why: `${ended.map((item) => `${item.id} ${item.status}`).join(", ")} ended without a result; the other tasks you waited for may still run` }
    }
    if (states.every((item) => item.status === "done")) return { due: true, why: `the tasks you waited for are done (${states.map((item) => item.id).join(", ")})` }
  }
  const conditions = !probe.ignoreConditionWakes
  if (conditions && wake?.subagents && probe.subagentsRunning && now - (waiting.since ?? now) >= SUBAGENT_WAKE_GRACE_MS && !probe.subagentsRunning()) return { due: true, why: "your sub-agents have finished", condition: true }
  if (conditions && wake?.backgroundJob && probe.backgroundSupported !== false && probe.backgroundJobsRunning && now - (waiting.since ?? now) >= BACKGROUND_WAKE_GRACE_MS && !probe.backgroundJobsRunning()) return { due: true, why: "your background job has finished (or was stopped)", condition: true }
  if (wake?.releaseLock && probe.lockFree?.(wake.releaseLock)) return { due: true, why: `the release lock "${wake.releaseLock}" is free now: take it with release_lock acquire, then bring your work onto what is live before you deploy` }
  if (wake?.untilFile && probe.fileExists(wake.untilFile)) return { due: true, why: `the file ${wake.untilFile} exists now` }
  // Host pids only: a pid from an agent's sandbox or docker is not visible here, so a "gone" pid in the first minutes is not believed.
  if (wake?.untilPid !== undefined && now - (waiting.since ?? now) >= PID_WAKE_MIN_MS && !probe.pidAlive(wake.untilPid)) return { due: true, why: `process ${wake.untilPid} has exited` }
  if (wake?.at !== undefined && now >= wake.at) return { due: true, why: `the ${minutes(wake.at - (waiting.since ?? wake.at))} minute delay you asked for passed` }
  if (now >= waiting.until) {
    const ignored = wake?.backgroundJob && probe.backgroundSupported === false ? " (the backgroundJob condition is not supported on this engine, so it was ignored: wait with a delay, a file, a pid or tasks instead)" : ""
    return { due: true, why: `the longest wait (24 hours) passed without any wake condition holding${ignored}` }
  }
  return { due: false }
}

/** The message that wakes a waiting task. */
// i18n-ignore: text for the agent
export function wakeMessage(why: string, reason: string): string {
  return `[Gora] Your wait is over: ${why}. You were waiting for: ${reason || "(no reason given)"}. Continue the task from where you stopped; when finished, call task_report.`
}

/** What a task-role turn left behind when it ended with background jobs: judged here instead of as «done without a report». */
export interface BackgroundExit {
  /** What the jobs were (their descriptions or ids). */
  jobs: string[]
  /** The process was stopped after the longest wait; the jobs are gone. */
  expired: boolean
  /** A follow-up turn already started for the jobs that reported back. */
  followUp: boolean
}

/** The longest a wait on an ended turn's background work lasts before the task is woken anyway. */
export const BACKGROUND_EXIT_WAIT_MS = 60 * 60_000

/**
 * A turn that ended with background jobs and no task_report is not finished and not abandoned: the task waits for the
 * job (its end wakes it), nobody is asked to decide anything and the main agent is not told «done without report».
 */
export function waitingFromBackgroundExit(exit: BackgroundExit, now: number): TaskWaiting {
  const what = exit.jobs.length ? exit.jobs.slice(0, 5).join(", ") : "background work"
  const reason = exit.expired
    ? `The turn ended while ${what} was still running; it was stopped after the longest wait. Check what it produced.`
    : `The turn ended while ${what} was running; the task continues when it reports back.`
  return { reason: reason.slice(0, 300), until: now + BACKGROUND_EXIT_WAIT_MS, durable: true, since: now, wake: { backgroundJob: true } }
}
