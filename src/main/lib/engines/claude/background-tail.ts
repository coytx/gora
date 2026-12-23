/**
 * What is left of a Claude turn after it ended.
 *
 * A turn ends at the SDK `result`, but the CLI process can outlive it: a
 * `run_in_background` shell, a Monitor or a workflow keeps it alive, and when
 * that job ends (or something the model scheduled comes due) the CLI starts a
 * turn of its own in the same stream. That turn is not usable: the SDK closes
 * the CLI's stdin after the first result, so in-process MCP tools
 * (project_tasks, task_report, subagents) and questions to the owner get no
 * answer in it — and Gora's run, the sub-chat slot and the transcript save used
 * to wait for it, for as long as the job lived.
 *
 * Only the main loop's tasks count: a task a subagent started (`owned_by_subagent` on its
 * `task_started`, as for each shell of an agent inside a workflow) reports to that subagent, so its
 * notification neither wakes the tail nor stops the process the workflow runs in.
 *
 * So the turn ends with the result and the still-open stream becomes a tail that
 * only watches. When the process reports back, the engine starts an ordinary follow-up
 * turn of the chat with what it reported. That turn resumes the session in a new process,
 * so the old process is stopped first, and every background job still running in it dies.
 *
 * Therefore the tail does not stop the process while other jobs of the main loop still run
 * (`liveTasks`). It keeps collecting notices, lets the CLI finish any turn it starts on its
 * own in reaction (that turn is read to its `result`, its text is kept in `cliReply` of the
 * first notice, and the session file has all of it for the resumed turn), and wakes once,
 * when no job is left, when the wait cap runs out, or when the hold cap (`holdMs`) runs out.
 * Adopting the CLI's own turn as the follow-up run is not possible: its stdin is closed, so
 * in-process MCP tools (task_report, project_tasks) and questions get no answer in it.
 *
 * The engine decides what the run does meanwhile (adapter.ts): a chat's run
 * ends at once (`watchClaudeTail`), a project task's run stays open, because a
 * task whose job still runs is not finished (`awaitClaudeTailWake`).
 *
 * While a tail is alive its process still writes to the session file it was
 * started on, so a turn that resumes that session meanwhile forks it
 * (`hasLiveClaudeTail`).
 */
import { getRedactorForAll } from "../../secrets/redactor"
import type { Logger } from "../../log"
import { recordClaudeRateLimitEvent } from "../../usage-limits/runtime"

/** A background task's end, as the follow-up turn is told about it and as its `BackgroundTask` part shows it. */
export interface BackgroundTaskNotice {
  taskId: string
  status: "completed" | "failed" | "stopped"
  summary: string
  outputFile?: string
  description?: string
  /** What the CLI answered, in turns it started on its own while other jobs were still running (set on the first notice). */
  cliReply?: string
}

/** Background tasks started and not yet reported finished, by task id. */
export type ClaudeLiveTasks = Map<string, { description?: string }>

/** The open SDK stream of a turn that has ended. */
export interface ClaudeStreamTail {
  iterator: AsyncIterator<any>
  /** The read that was already in flight when the turn ended. */
  pending: Promise<IteratorResult<any>>
  liveTasks: ClaudeLiveTasks
  /** Tasks that belong to a subagent (`owned_by_subagent`): their notices go to that subagent and never wake the tail. */
  nestedTaskIds: Set<string>
  /**
   * Lets the SDK close the CLI's stdin. The stream keeps it open while background work lives (the
   * work's hook callbacks and tool permissions are answered over it); the tail calls this when it ends.
   */
  release?: () => void
}

export interface ClaudeTailWatch extends ClaudeStreamTail {
  subChatId: string
  /** The CLI session the process writes to. */
  sessionId: string | null
  /** End the CLI process (and with it whatever it still runs in the background). */
  stop(): void
  log: Logger
  /** How long notifications that arrive together are collected before the process is stopped. */
  settleMs?: number
  /** How long the stopped process gets to exit before the follow-up starts anyway. */
  stopWaitMs?: number
  /**
   * Give up after this long without a sign of life: the process is stopped and its live tasks
   * come back as `STOPPED_AFTER_WAIT_SUMMARY` notices. Unset: wait for as long as the process lives.
   */
  maxWaitMs?: number
  /**
   * How long reported notices are held back while other background jobs still run (default `taskTailWaitMs()`):
   * a job that never ends (a dev server) must not keep the others' news from the model for ever. When it runs out
   * the process is stopped as before and the jobs still running come back as stopped.
   */
  holdMs?: number
  /** Called once when the watch is over; `shutdown` = the server is going down with the work still open. */
  onClosed?: (reason: "over" | "shutdown") => void
  /** Called when `maxWaitMs` ran out (before the process is stopped). */
  onWaitExpired?: () => void
}

/** The summary of a task that was still running when its process had to be stopped. */
export const STOPPED_WITH_SESSION_SUMMARY = "Stopped: the session continued in a new turn"

/** The summary of a task that was still running when the wait for it ran out. */
export const STOPPED_AFTER_WAIT_SUMMARY = "Stopped: it was still running when the wait for background work ran out"

/**
 * How long a project task's run is held open for its background jobs (default 45 min;
 * GORA_TASK_TAIL_WAIT_MS overrides). A job that never ends (a dev server, `tail -f`, a Monitor)
 * must not keep the task running for ever.
 */
export function taskTailWaitMs(): number {
  const value = Number(process.env.GORA_TASK_TAIL_WAIT_MS)
  return process.env.GORA_TASK_TAIL_WAIT_MS?.trim() && Number.isFinite(value) && value >= 0 ? value : 45 * 60_000
}

/**
 * What a project task's turn left running when it ended without a task_report (see `waitingFromBackgroundExit`):
 * the adapter records it, the runner takes it once when it judges the turn.
 */
const backgroundExits = new Map<string, { jobs: string[]; expired: boolean; followUp: boolean }>()

export function noteBackgroundExit(subChatId: string, exit: { jobs: string[]; expired: boolean; followUp: boolean }): void {
  backgroundExits.set(subChatId, exit)
}

/** The recorded exit of the sub-chat's last turn, once. */
export function takeBackgroundExit(subChatId: string): { jobs: string[]; expired: boolean; followUp: boolean } | null {
  const exit = backgroundExits.get(subChatId) ?? null
  backgroundExits.delete(subChatId)
  return exit
}

/** A follow-up turn Gora started for background work that reported back. */
export interface BackgroundFollowUpStart { chatId: string; subChatId: string; runId: string }
const followUpObservers = new Set<(event: BackgroundFollowUpStart) => void>()

/** Hear about follow-up turns started for background work (the project runner keeps the task's status in step). Returns the unsubscribe. */
export function onBackgroundFollowUpStarted(observer: (event: BackgroundFollowUpStart) => void): () => void {
  followUpObservers.add(observer)
  return () => { followUpObservers.delete(observer) }
}

export function notifyBackgroundFollowUpStarted(event: BackgroundFollowUpStart): void {
  for (const observer of [...followUpObservers]) {
    try { observer(event) } catch (error) { console.warn('[background-tail] follow-up observer failed:', error) }
  }
}

const NOTICE_SETTLE_MS = 1_500
const STOP_WAIT_MS = 10_000

interface LiveTail {
  sessionId: string | null
  stop(): void
  /** Stop without a follow-up turn: the runtime shuts down, or the owner of the chat stopped the work. */
  discarded: boolean
  shutdown?: boolean
}

const tails = new Map<string, Set<LiveTail>>()

/** True while an earlier turn's CLI process of this sub-chat is still alive on `sessionId`. */
export function hasLiveClaudeTail(subChatId: string, sessionId: string): boolean {
  for (const tail of tails.get(subChatId) ?? []) if (tail.sessionId === sessionId) return true
  return false
}

/** True while any earlier turn's CLI process of this sub-chat is still alive (a Workflow or shell keeps running in it). */
export function hasAnyLiveClaudeTail(subChatId: string): boolean {
  return (tails.get(subChatId)?.size ?? 0) > 0
}

/** Chats whose ended turns still have background work in a live process: a restart would cut it, though no run is active. */
export function chatsWithLiveBackground(): string[] {
  return [...tails].filter(([, set]) => set.size > 0).map(([subChatId]) => subChatId)
}

/** Runtime shutdown: end every lingering CLI process; nothing is delivered. */
export function stopClaudeTails(): number {
  let stopped = 0
  for (const set of tails.values()) {
    for (const tail of set) {
      tail.discarded = true
      tail.shutdown = true
      tail.stop()
      stopped += 1
    }
  }
  tails.clear()
  return stopped
}

/**
 * End the lingering CLI processes of one sub-chat (a task that waited for its background job and was woken some other way,
 * or hit the wait cap): nothing is delivered. Returns how many were stopped.
 */
export function stopClaudeTailsOf(subChatId: string): number {
  const set = tails.get(subChatId)
  if (!set) return 0
  let stopped = 0
  for (const tail of [...set]) {
    tail.discarded = true
    try { tail.stop() } catch { /* already gone */ }
    stopped += 1
  }
  tails.delete(subChatId)
  return stopped
}

/** `promise` if it settles within `ms`, else null (the promise stays pending and still usable). */
function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** Watch the stream of an ended turn in the background; `onWake` gets what to tell the model, if the process reports back. */
export function watchClaudeTail(input: ClaudeTailWatch & { onWake(notices: BackgroundTaskNotice[]): void }): Promise<void> {
  return awaitClaudeTailWake(input).then((notices) => {
    if (notices) input.onWake(notices)
  })
}

/**
 * Watch the stream of an ended turn (see the file header) until its process is gone. Resolves with
 * what to tell the model when the process reported back or began a turn of its own (it is stopped
 * first), and with null when it simply exited or the runtime is shutting down.
 */
export async function awaitClaudeTailWake(input: ClaudeTailWatch): Promise<BackgroundTaskNotice[] | null> {
  const tail: LiveTail = { sessionId: input.sessionId, stop: input.stop, discarded: false }
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  const set = tails.get(input.subChatId) ?? new Set<LiveTail>()
  set.add(tail)
  tails.set(input.subChatId, set)
  const notices: BackgroundTaskNotice[] = []
  let read = input.pending
  let ended = false
  /** The CLI began a turn of its own. */
  let turnStarted = false
  let expired = false
  let held = false
  /** The CLI is inside a turn of its own that is not stopped (other jobs run): read it to its result. */
  let inOwnTurn = false
  let ownText = ""
  const cliReplies: string[] = []
  let holdTimer: ReturnType<typeof setTimeout> | undefined
  let hold: Promise<null> | null = null
  const deadline = input.maxWaitMs === undefined ? null : new Promise<null>((resolve) => {
    deadlineTimer = setTimeout(() => { expired = true; resolve(null) }, input.maxWaitMs)
  })
  const startHold = () => {
    if (hold) return
    hold = new Promise<null>((resolve) => { holdTimer = setTimeout(() => { held = true; resolve(null) }, input.holdMs ?? taskTailWaitMs()) })
  }
  try {
    while (!turnStarted) {
      // Once every job has reported, the CLI's own turn follows at once; a short wait collects the notices that came together.
      // While other jobs still run (or the CLI is inside a turn of its own) nothing is stopped: wait for them, within the caps.
      const settling = notices.length > 0 && input.liveTasks.size === 0 && !inOwnTurn
      const waiters = [deadline, hold].filter((item): item is Promise<null> => item !== null)
      const step = settling
        ? await settledWithin(read, input.settleMs ?? NOTICE_SETTLE_MS)
        : waiters.length ? await Promise.race([read, ...waiters]) : await read
      if (step === null) break
      if (step.done) { ended = true; break }
      const msg = step.value
      if (msg?.type === "rate_limit_event") {
        try { recordClaudeRateLimitEvent(msg.rate_limit_info) } catch { /* limits are informational */ }
      } else if (msg?.type === "system" && msg.subtype === "task_started" && msg.task_id && msg.owned_by_subagent === true) {
        input.nestedTaskIds.add(String(msg.task_id))
      } else if (msg?.type === "system" && msg.subtype === "task_notification" && msg.task_id && input.nestedTaskIds.has(String(msg.task_id))) {
        // A subagent's task ending is the subagent's business (a workflow still runs): not a sign of life.
      } else if (msg?.type === "system" && msg.subtype === "task_started" && msg.task_id) {
        input.liveTasks.set(String(msg.task_id), { description: msg.description })
      } else if (msg?.type === "system" && msg.subtype === "task_notification" && msg.task_id) {
        const taskId = String(msg.task_id)
        notices.push({
          taskId,
          status: msg.status === "failed" || msg.status === "stopped" ? msg.status : "completed",
          summary: typeof msg.summary === "string" ? getRedactorForAll().redact(msg.summary) : "",
          ...(typeof msg.output_file === "string" && msg.output_file ? { outputFile: msg.output_file } : {}),
          ...(input.liveTasks.get(taskId)?.description ? { description: input.liveTasks.get(taskId)!.description } : {}),
        })
        input.liveTasks.delete(taskId)
        if (input.liveTasks.size > 0) startHold()
      } else if (msg?.type === "result") {
        // The CLI's own turn ended: keep what it said, go on waiting for the other jobs.
        if (inOwnTurn) {
          inOwnTurn = false
          if (ownText.trim()) cliReplies.push(ownText.trim())
          ownText = ""
        } else {
          turnStarted = true
          break
        }
      } else if (msg?.type !== "system" || msg.subtype === "init") {
        // The CLI began a turn of its own. With nothing else running there is nothing to protect: stop it and resume in a new process.
        // With other jobs running the turn is read to its end, so they survive.
        if (input.liveTasks.size === 0 && !inOwnTurn) {
          turnStarted = true
          break
        }
        if (input.liveTasks.size > 0) startHold()
        inOwnTurn = true
        if (msg?.type === "assistant" && Array.isArray(msg.message?.content)) {
          for (const block of msg.message.content) if (block?.type === "text" && typeof block.text === "string") ownText += `${ownText ? "\n" : ""}${block.text}`
        }
      }
      read = input.iterator.next()
    }
  } catch (error) {
    // The process died (or was stopped at shutdown): whatever it had reported before is still delivered.
    ended = true
    input.log.debug(`background tail closed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(deadlineTimer)
    clearTimeout(holdTimer)
    input.release?.()
    set.delete(tail)
    if (set.size === 0 && tails.get(input.subChatId) === set) tails.delete(input.subChatId)
    try { input.onClosed?.(tail.shutdown ? "shutdown" : "over") } catch { /* a note only */ }
  }
  if (tail.discarded) return null
  if (ownText.trim()) cliReplies.push(ownText.trim())
  if (cliReplies.length > 0 && notices.length > 0) notices[0].cliReply = getRedactorForAll().redact(cliReplies.join("\n\n")).slice(0, 4000)
  if (ended && notices.length === 0) return null
  if (!ended) {
    if (expired) input.onWaitExpired?.()
    input.stop()
    const drained = (async () => {
      try {
        let step = await read
        while (!step.done) step = await input.iterator.next()
      } catch { /* the stop itself */ }
    })()
    await settledWithin(drained, input.stopWaitMs ?? STOP_WAIT_MS)
    for (const [taskId, task] of input.liveTasks) {
      notices.push({ taskId, status: "stopped", summary: expired ? STOPPED_AFTER_WAIT_SUMMARY : STOPPED_WITH_SESSION_SUMMARY, ...(task.description ? { description: task.description } : {}) })
    }
    input.liveTasks.clear()
  }
  input.log.info(`background tail woke: ${notices.length} task notice(s)${turnStarted ? ", the CLI began a turn of its own" : ""}${held ? ", held notices released after the hold cap" : ""}`)
  return notices
}

const STATUS_WORDS: Record<BackgroundTaskNotice["status"], string> = { completed: "finished", failed: "failed", stopped: "was stopped" }

/** The prompt of the follow-up turn Gora starts when background work of an earlier turn reports back. */
export function backgroundFollowUpPrompt(notices: readonly BackgroundTaskNotice[]): string {
  const lines = ["[Background task update from Gora. This is not a message from the owner.]"]
  if (notices.length === 0) {
    lines.push("Background work you left running at the end of an earlier turn came due. It is no longer running: check what it produced and continue.")
  }
  for (const notice of notices) {
    const name = notice.description ? `"${notice.description}" (${notice.taskId})` : notice.taskId
    if (notice.summary === STOPPED_AFTER_WAIT_SUMMARY) {
      lines.push(`Background task ${name} was still running and had to be stopped. Start it again if it is still needed.`)
      continue
    }
    if (notice.summary === STOPPED_WITH_SESSION_SUMMARY) {
      lines.push(`Background task ${name} was still running and had to be stopped when this turn started. Start it again if it is still needed.`)
      continue
    }
    if (notice.cliReply) lines.push(`While other background work was still running, your session's process answered on its own: ${notice.cliReply}`)
    lines.push(
      `Background task ${name} ${STATUS_WORDS[notice.status]}.` +
        (notice.summary ? ` ${notice.summary}` : "") +
        (notice.outputFile ? `\nOutput file: ${notice.outputFile}` : ""),
    )
  }
  lines.push("Continue from where your earlier turn stopped: check the result and tell the owner what happened.")
  return lines.join("\n\n")
}
