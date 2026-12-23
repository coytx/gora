/**
 * Background work that must outlive a restart of the server.
 *
 * A chat's turn can end while its helpers, a workflow or a shell go on working in the CLI process (background-tail.ts). That was known
 * only in memory: a restart in such a pause (no run is active then) would kill the work without the agent being told, and the chat
 * would stay silent. So the open work is written down when the turn ends and struck out when it reports; what is
 * still there at the next start was cut, and its chat gets one follow-up turn about it.
 */
import { kv, type Kv } from "../../db/kv"
import type { RunTarget } from "../../runs/registry"
import type { BackgroundTaskNotice } from "./background-tail"

const PREFIX = "background_open:"
/** Work cut longer ago than this is history: the chat is not woken for it. */
export const OPEN_BACKGROUND_MAX_AGE_MS = 24 * 60 * 60_000

/** The summary of a task the restart of the server cut. */
export const STOPPED_BY_RESTART_SUMMARY = "Stopped: the server restarted while it was running"

export interface OpenBackground {
  runId: string
  subChatId: string
  chatId: string
  cwd: string
  target: RunTarget
  /** The engine options of the ended turn: the follow-up runs the same way. */
  input: Record<string, unknown>
  tasks: Array<{ id: string; description?: string }>
  at: number
}

const keyOf = (subChatId: string, runId: string): string => `${PREFIX}${subChatId}:${runId}`

/** Never throws: without the note the work is only as safe as it was before. */
export function noteOpenBackground(open: OpenBackground, store: Kv = kv): void {
  try { store.setJson(keyOf(open.subChatId, open.runId), open) } catch (error) { console.warn("[background-open] not noted:", error instanceof Error ? error.message : error) }
}

export function closeOpenBackground(subChatId: string, runId: string, store: Kv = kv): void {
  try { store.remove(keyOf(subChatId, runId)) } catch { /* the database is closed: the start decides */ }
}

/** A new turn of the chat hears from the CLI itself what was cut: nothing is left to tell. */
export function forgetOpenBackground(subChatId: string, store: Kv = kv): void {
  try { for (const { key } of store.listPrefix(`${PREFIX}${subChatId}:`)) store.remove(key) } catch { /* as above */ }
}

/** What the last process left open, one entry per chat (its newest options, all its tasks). Read once: the notes are removed. */
export function takeOpenBackgrounds(now = Date.now(), store: Kv = kv): OpenBackground[] {
  const byChat = new Map<string, OpenBackground>()
  for (const { key, value } of store.listPrefix(PREFIX)) {
    store.remove(key)
    let open: OpenBackground
    try { open = JSON.parse(value ?? "") as OpenBackground } catch { continue }
    if (!open?.subChatId || !open.chatId || !open.cwd || !Array.isArray(open.tasks) || !(now - open.at < OPEN_BACKGROUND_MAX_AGE_MS)) continue
    const other = byChat.get(open.subChatId)
    const newest = other && other.at > open.at ? other : open
    byChat.set(open.subChatId, { ...newest, tasks: [...(other?.tasks ?? []), ...open.tasks] })
  }
  return [...byChat.values()]
}

export const restartNotices = (open: Pick<OpenBackground, "tasks">): BackgroundTaskNotice[] =>
  open.tasks.map((task) => ({ taskId: task.id, status: "stopped", summary: STOPPED_BY_RESTART_SUMMARY, ...(task.description ? { description: task.description } : {}) }))

/** The prompt of the turn that follows a restart. */
export function restartFollowUpPrompt(open: Pick<OpenBackground, "tasks">): string {
  // i18n-ignore: instructions for the model
  return [
    "[Background task update from Gora. This is not a message from the owner.]",
    "The server was restarted while background work of your earlier turn was still running, so that work was cut and nothing will bring it back by itself:",
    open.tasks.slice(0, 30).map((task) => `- ${task.description ? `"${task.description}" ` : ""}(${task.id})`).join("\n") || "- background work without a name",
    "First look at what it had already produced (files, commits, the canvas, reports) and continue only with what is missing; do not start finished parts again. " +
      "A workflow is started again with `resumeFromRunId` of its run, so agents that had finished are not run twice. If nothing is missing, say so.",
    "Then go on with the task and tell the owner what happened.",
  ].join("\n\n")
}
