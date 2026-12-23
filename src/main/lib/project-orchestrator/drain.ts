/**
 * Deploy drain: a mode the server enters before it is recreated, so a restart no longer cuts work in half.
 *
 * While it is on (in memory only: a new process starts without it, which is how it ends on a deploy):
 *  - the runner tells every running task to save its work (a WIP commit) and stop at a safe point, and the turn of
 *    the project's main agent that is still going is stopped after a short wait;
 *  - no new turn starts: the task queue holds, the main agent's inbox keeps what arrives (it is a table), a message
 *    to a task is stored and delivered after the drain, an automation or a reminder reports "busy" and tries again;
 *  - open questions stay open (a stopped turn orphans its question: it can still be answered, as a message);
 *  - `drainStatus` says when no run is active any more.
 *
 * A task that stopped because of the drain goes back to the queue with a note (`setAutoResume`); the start after the
 * restart queues it and runs it ONCE with that note. The note is consumed when the turn starts, so nothing loops.
 * A drain that nobody ends (a deploy that died) ends itself after its TTL and the held work resumes.
 */
import { kv } from "../db/kv"

export const DRAIN_DEFAULT_TTL_MS = 20 * 60_000
export const DRAIN_MAX_TTL_MS = 2 * 60 * 60_000
/** A running tool call (a build, a test run) gets this long to finish before its turn is stopped anyway. */
export const DRAIN_TOOL_WAIT_MS = 30_000
/** The main agent's turn gets this long before it is stopped. */
export const DRAIN_ORCHESTRATOR_WAIT_MS = 45_000

// i18n-ignore: text for the agent
export const DRAIN_MESSAGE =
  "[Server update in progress] Save your work now: in your worktree run `git add -A && git commit -m \"WIP: <what is done, what is next>\"` " +
  "(skip it only if there is nothing to commit), then end your turn with one short line. Do not start anything new and do not call task_report " +
  "unless the task is really finished. Questions you asked stay open. Gora continues this task by itself after the update."

// i18n-ignore: text for the agent
export const DRAIN_RESUME_NOTE =
  "The server was updated and restarted, and this task was paused for it. Continue from where you stopped: your WIP commit is in the worktree " +
  "(check `git status` and `git log -3` first). Questions you asked are still open: do not ask them again. When finished, call task_report."

// i18n-ignore: text for the agent
export const UNCERTAIN_RESUME_NOTE =
  "The server restarted in the middle of your last tool call, so its result is unknown. Before you repeat anything, check what it left behind " +
  "(`git status`, `git log -3`, running processes, files it should have written); do not re-run a command blindly. Then continue the task. " +
  "Questions you asked are still open: do not ask them again. If the call started a sub-agent (Task), that sub-agent was lost with the restart: look at its worktree and transcript, then redo or continue its part yourself. When finished, call task_report."

export interface DrainState {
  since: number
  expiresAt: number
  reason: string | null
}

let state: DrainState | null = null

export function drainState(now = Date.now()): DrainState | null {
  if (state && now >= state.expiresAt) state = null
  return state
}

export function isDraining(now = Date.now()): boolean {
  return drainState(now) !== null
}

/** Enter (or extend) the drain. `ttlMs` is clamped to a sane range. */
export function beginDrain(input: { reason?: string | null; ttlMs?: number; now?: number } = {}): DrainState {
  const now = input.now ?? Date.now()
  const ttl = Math.min(Math.max(input.ttlMs ?? DRAIN_DEFAULT_TTL_MS, 30_000), DRAIN_MAX_TTL_MS)
  const current = drainState(now)
  state = { since: current?.since ?? now, expiresAt: now + ttl, reason: input.reason?.slice(0, 200) ?? current?.reason ?? null }
  return state
}

/** Leave the drain. Returns whether one was on. */
export function endDrainState(): boolean {
  const was = state !== null
  state = null
  return was
}

export function resetDrainForTests(): void {
  state = null
  stopping = false
}

let stopping = false
/** The process goes down: runs that end as cancelled from now on were cut, nobody stopped them. */
export function markServerStopping(): void { stopping = true }
export function isServerStopping(): boolean { return stopping }

// ── the note a task resumes with ─────────────────────────────────────────────

const resumeKey = (taskId: string) => `task_auto_resume:${taskId}`

/** The next turn of the task is an automatic continuation: it starts with `note` and keeps the task's open questions. */
export function setAutoResume(taskId: string, note: string | null): void {
  try { kv.set(resumeKey(taskId), JSON.stringify({ note })) } catch { /* best effort: the task still resumes from its transcript */ }
}

/** Read and clear the note: an automatic continuation happens once. `undefined`: this is not one. */
export function takeAutoResume(taskId: string): { note: string | null } | undefined {
  try {
    const raw = kv.get(resumeKey(taskId))
    if (!raw) return undefined
    kv.set(resumeKey(taskId), null)
    const parsed = JSON.parse(raw) as { note?: unknown }
    return { note: typeof parsed.note === "string" && parsed.note ? parsed.note : null }
  } catch { return undefined }
}

export function clearAutoResume(taskId: string): void {
  try { if (kv.get(resumeKey(taskId))) kv.set(resumeKey(taskId), null) } catch { /* best effort */ }
}

// i18n-ignore: text for the agent
export const DRAIN_FOLLOWUP_NOTE =
  "The server was updated and restarted while you were answering the last message of this chat, and that answer was cut off. " +
  "Answer it again briefly. Your finished work is unchanged: do not redo it and do not file a second report unless asked."

// i18n-ignore: text for the agent
export const DRAIN_ORCHESTRATOR_CUT_NOTE =
  "[Your previous turn was cut by a server update, so you may have already acted on part of these updates. Before you send a message " +
  "to a task or start a task, check the task list and the last messages: do not repeat what is already done.]"

const cutKey = (chatId: string) => `orchestrator_drain_cut:${chatId}`

/** Remember (persisted: a restart follows) that a drain cut the main agent's turn in this chat. */
export function markOrchestratorCut(chatId: string, cut: boolean): void {
  try { kv.set(cutKey(chatId), cut ? "1" : null) } catch { /* best effort */ }
}

/** Read and clear the mark: the note goes into the next prompt once. */
export function takeOrchestratorCut(chatId: string): boolean {
  try {
    if (!kv.get(cutKey(chatId))) return false
    kv.set(cutKey(chatId), null)
    return true
  } catch { return false }
}

// ── helpers (child runs) stopped together with their task ─────────────────────

/** The reason a helper (subagent, workflow agent, API-agent child) is cancelled with when the drain stops its task. */
export const DRAIN_CHILD_REASON = "Stopped by a server update"

/** A run that belongs to a parent turn: a subagent, or any run recorded under a parent run. */
export function isChildRun(run: { target: string; parentRunId?: string | null }): boolean {
  return run.target === "subagent" || Boolean(run.parentRunId)
}

export interface DrainStoppedChild {
  id: string
  label: string
}

const childrenKey = (taskId: string) => `task_drain_children:${taskId}`

/** Remember (persisted: a restart follows) that the drain stopped this helper of the task. */
export function addDrainStoppedChild(taskId: string, child: DrainStoppedChild): void {
  try {
    const list = readDrainStoppedChildren(taskId).filter((item) => item.id !== child.id)
    list.push({ id: child.id, label: child.label.slice(0, 120) })
    kv.set(childrenKey(taskId), JSON.stringify(list.slice(-20)))
  } catch { /* best effort: the task still resumes, just without the list */ }
}

function readDrainStoppedChildren(taskId: string): DrainStoppedChild[] {
  try {
    const raw = kv.get(childrenKey(taskId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is DrainStoppedChild => Boolean(item) && typeof (item as DrainStoppedChild).id === "string")
  } catch { return [] }
}

/** Read and clear the list: the note goes into the task's next prompt once. */
export function takeDrainStoppedChildren(taskId: string): DrainStoppedChild[] {
  const list = readDrainStoppedChildren(taskId)
  if (list.length) { try { kv.set(childrenKey(taskId), null) } catch { /* best effort */ } }
  return list
}

const chatChildrenKey = (chatId: string) => `orchestrator_drain_children:${chatId}`

/** Remember (persisted) that the drain stopped this helper of a project chat (the main agent's own background helper). */
export function addDrainStoppedChatChild(chatId: string, child: DrainStoppedChild): void {
  try {
    const raw = kv.get(chatChildrenKey(chatId))
    const old = raw ? (JSON.parse(raw) as DrainStoppedChild[]) : []
    const list = (Array.isArray(old) ? old : []).filter((item) => item && typeof item.id === "string" && item.id !== child.id)
    list.push({ id: child.id, label: child.label.slice(0, 120) })
    kv.set(chatChildrenKey(chatId), JSON.stringify(list.slice(-20)))
  } catch { /* best effort */ }
}

/** Read and clear the project chat's list: the note goes into the main agent's next prompt once. */
export function takeDrainStoppedChatChildren(chatId: string): DrainStoppedChild[] {
  try {
    const raw = kv.get(chatChildrenKey(chatId))
    if (!raw) return []
    kv.set(chatChildrenKey(chatId), null)
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is DrainStoppedChild => Boolean(item) && typeof (item as DrainStoppedChild).id === "string") : []
  } catch { return [] }
}

export function clearDrainStoppedChildren(taskId: string): void {
  try { if (kv.get(childrenKey(taskId))) kv.set(childrenKey(taskId), null) } catch { /* best effort */ }
}

// i18n-ignore: text for the agent
export function drainChildrenNote(children: readonly DrainStoppedChild[]): string {
  const lines = children.map((child) => `- ${child.label || "helper"} (${child.id})`).join("\n")
  return "Your helpers (subagents) were stopped by the server update and their results are lost, even if they looked finished:\n" +
    `${lines}\nLook at what they left behind (their worktrees, files, \`subagent_status {runId}\`) and start them again if their part is still needed.`
}
