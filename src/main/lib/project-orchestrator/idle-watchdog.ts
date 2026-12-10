/**
 * The idle watchdog (a tick of the runner's stall sweep). The stall watchdog only looks at tasks with a live turn;
 * this one looks at tasks that have NO turn: a task nobody woke up again lies there until the main agent or the
 * owner happens to write to it (a two-week project had 269 h of such gaps). A task with no active turn for IDLE_AFTER_MS that
 * waits for nothing gets one automatic nudge and a `stalled` row in the main agent's inbox; a task that waits for
 * input for more than a day is told to the owner. Pure: the runner passes a snapshot and acts on the answer.
 */
import { TASK_UPDATE_PREFIX } from "./brief"

/** A task with no active turn this long, and no wait of any kind, is idle. */
export const IDLE_AFTER_MS = 15 * 60_000
/** A task parked in needs_input this long is shown to the owner. */
export const OWNER_WAIT_ALERT_MS = 24 * 3_600_000
/** A result that waits for the owner's look is told to them after each of these silences (then once a day). */
export const OWNER_REVIEW_REMIND_AT_MS = [30 * 60_000, 2 * 3_600_000, 6 * 3_600_000] as const
/** After this many nudges that brought no result the task is the main agent's decision, not Gora's. */
export const IDLE_MAX_NUDGES = 3
/** Minimum gap between two nudges of one task (a nudge turn needs time to show progress). */
export const IDLE_NUDGE_GAP_MS = 15 * 60_000
/** A finding that stays true is told again after these gaps, one per time it was already told (the last one repeats). */
export const IDLE_RENOTIFY_STEPS_MS = [60 * 60_000, 6 * 3_600_000, 24 * 3_600_000] as const
/** The owner alert repeats at most this seldom after the first backoff steps (24 h, 48 h, 96 h, then this). */
export const OWNER_ALERT_CAP_MS = 7 * 24 * 3_600_000
/** Kept for callers that read the first gap. */
export const IDLE_RENOTIFY_MS = IDLE_RENOTIFY_STEPS_MS[0]

/** The wait before the next repeat of a finding told `times` times already. */
export const renotifyGapMs = (times: number): number => IDLE_RENOTIFY_STEPS_MS[Math.min(Math.max(times, 0), IDLE_RENOTIFY_STEPS_MS.length - 1)]!
export const ownerAlertGapMs = (times: number): number => Math.min(OWNER_WAIT_ALERT_MS * 2 ** Math.max(times, 0), OWNER_ALERT_CAP_MS)

export interface IdleTask {
  id: string
  title: string
  provider: string
  status: "running" | "stalled" | "needs_input"
  /** Epoch ms of the task's last sign of life (its newest activity). */
  idleSince: number
  /** A turn of the task (its own, a subagent's, one started outside the runner) is live or being started. */
  activeRun: boolean
  /** A durable wait (ScheduleWakeup, task_report waiting): Gora wakes the task itself. */
  durableWait: boolean
  /** The task parked with a finished result that only waits for the owner's look (a `waiting` report that is a review, not a wait for work). */
  ownerReview?: boolean
  /** A question of the task is unanswered (asked of the main agent or of the owner). */
  openQuestion: boolean
  /** The agent said it is blocked or partial: the main agent decides what comes next. */
  reportedBlocked: boolean
  /** A restart cut the task and Gora decided not to continue it by itself (it may be what takes the server down). */
  parkedByRestart: boolean
  /** How many nudges Gora already sent since the task last made progress. */
  nudges: number
  /** Epoch ms of the last nudge (0: none). */
  lastNudgeAt?: number
}

export interface IdleSnapshot {
  now: number
  tasks: readonly IdleTask[]
  /** Findings already told: key -> when. */
  told: ReadonlyMap<string, number>
  /** How many times each finding was told (absent: 0). Drives the backoff. */
  toldCount?: ReadonlyMap<string, number>
}

export type IdleAction =
  | { kind: "nudge"; taskId: string; message: string }
  /** A row for the main agent's inbox. `decision`: worth a turn of the main agent. */
  | { kind: "inbox"; key: string; /** Coalescing key of the inbox row (default: `key`). */ dedupeKey?: string; taskId: string; text: string; decision: boolean }
  /** A line for the owner, in the project's main chat. */
  | { kind: "owner"; key: string; taskId: string; text: string }

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000))
const hours = (ms: number) => Math.max(1, Math.round(ms / 3_600_000))

// i18n-ignore: text for the agent
export function idleNudgeMessage(idleMs: number): string {
  return `[Gora] This task has had no active turn for ${minutes(idleMs)} minutes and is not waiting for anything. ` +
    "Continue the work from where you stopped. If you are blocked, call task_report with status \"blocked\" and say exactly what you need. " +
    "If the work is done, call task_report now. If you wait for something long (other tasks, a background run, a delay), call task_report with status \"waiting\" and a wake condition."
}

export function watchIdleTasks(snapshot: IdleSnapshot): IdleAction[] {
  const { now } = snapshot
  const out: IdleAction[] = []
  const fresh = (key: string, ms: number) => {
    const last = snapshot.told.get(key)
    return last === undefined || now - last >= ms
  }
  const count = (key: string) => snapshot.toldCount?.get(key) ?? 0
  for (const task of snapshot.tasks) {
    if (task.activeRun) continue
    const idleMs = now - task.idleSince
    const who = `"${task.title}" (${task.id}, ${task.provider})`
    // Parked for a day: the owner is told, whoever it waits for (an open question, a blocked report, nobody).
    if (task.status === "needs_input" && !task.durableWait && idleMs >= OWNER_WAIT_ALERT_MS && fresh(`owner-wait:${task.id}`, ownerAlertGapMs(count(`owner-wait:${task.id}`)))) {
      // i18n-ignore: text for the owner's chat
      out.push({ kind: "owner", key: `owner-wait:${task.id}`, taskId: task.id, text: `The task ${who} has been waiting for input for ${hours(idleMs)} h. Answer it, or tell the main agent to continue or stop it.` })
    }
    // A finished result waits for the owner's look: a durable timer does not hide it (a finished result once sat 8 h unseen).
    if (task.ownerReview && task.status === "needs_input") {
      const key = `owner-review:${task.id}`
      const times = count(key)
      const due = times < OWNER_REVIEW_REMIND_AT_MS.length ? idleMs >= OWNER_REVIEW_REMIND_AT_MS[times]! : fresh(key, OWNER_WAIT_ALERT_MS)
      // i18n-ignore: text for the owner's chat
      if (due) out.push({ kind: "owner", key, taskId: task.id, text: `The result of ${who} has been ready for your look for ${idleMs >= 2 * 3_600_000 ? `${hours(idleMs)} h` : `${minutes(idleMs)} min`}. Open the task, or tell the main agent what to change or to finish it.` })
    }
    if (task.durableWait || task.openQuestion || idleMs < IDLE_AFTER_MS) continue
    const canNudge = !task.reportedBlocked && !task.parkedByRestart && task.nudges < IDLE_MAX_NUDGES
    const gapOpen = !task.lastNudgeAt || now - task.lastNudgeAt >= IDLE_NUDGE_GAP_MS
    if (canNudge) {
      if (!gapOpen) continue
      out.push({ kind: "nudge", taskId: task.id, message: idleNudgeMessage(idleMs) })
      out.push({
        kind: "inbox", key: `stalled:${task.id}`, taskId: task.id, decision: false,
        // i18n-ignore: text for the main agent
        text: `${TASK_UPDATE_PREFIX} [Stalled] ${who} had no active turn for ${minutes(idleMs)} min (${task.status}). Gora nudged it (${task.nudges + 1} of ${IDLE_MAX_NUDGES}) to continue or report its blocker; nothing is needed from you unless it stays silent.`,
      })
    } else if (gapOpen && fresh(`stalled-again:${task.id}`, renotifyGapMs(count(`stalled-again:${task.id}`)))) {
      // The first repeat is worth a turn of the main agent; later ones only join its next turn (a task that waits for days must not cost a turn an hour).
      const first = count(`stalled-again:${task.id}`) === 0
      const why = task.parkedByRestart ? "a server restart cut it and Gora did not continue it by itself"
        : task.reportedBlocked ? "it reported that it is blocked or partial"
          : `${task.nudges} nudge(s) brought no result`
      out.push({
        kind: "inbox", key: `stalled-again:${task.id}`, dedupeKey: `stalled:${task.id}`, taskId: task.id, decision: first,
        // i18n-ignore: text for the main agent
        text: `${TASK_UPDATE_PREFIX} [Stalled] ${who} has had no active turn for ${minutes(idleMs)} min (${task.status}): ${why}. ` +
          "Look at it (project_tasks action=get); continue it with action=send, reassign it, or tell the owner what needs their decision.",
      })
    }
  }
  return out
}
