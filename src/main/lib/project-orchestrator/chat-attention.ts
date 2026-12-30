import { isEngineAnswer } from "../../../shared/service-jobs"
import { eq, inArray } from "drizzle-orm"
import { chats, getDatabase, getSqlite, subChats } from "../db"
import { isSubChatStreaming } from "../sub-chat-streaming"
import { createTranscriptCache } from "../sub-chat-transcript-cache"
import { transcripts, transcriptsSync } from "../transcripts/store"
import { markChatAttentionResolved, resolvedChatAttention } from "./attention-marks"

interface StoredMessage {
  id?: string
  role?: string
  parts?: Array<{ type?: string; output?: unknown }>
}

function parse(raw: string | null | undefined): StoredMessage[] {
  try {
    const value = JSON.parse(raw ?? "[]")
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function messageKey(message: StoredMessage, index: number): string {
  return typeof message.id === "string" && message.id ? message.id : `#${index}`
}

/** Key of the newest assistant message (what «Отметить решённым» records). */
export function lastAssistantMessageKey(messages: readonly StoredMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isEngineAnswer(messages[index])) return messageKey(messages[index], index)
  }
  return null
}

/**
 * The chat waits for the owner to approve a plan only when its newest message
 * is an assistant turn that ended in a completed ExitPlanMode. A later user
 * message (the plan was answered) or a later assistant turn without one (the
 * work went on) clears it — an old plan deep in history never does.
 * Returns that message's key, or null.
 */
export function pendingPlanMessageKey(messages: readonly StoredMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message) continue
    if (message.role === "user") return null
    if (!isEngineAnswer(message)) continue
    const plan = message.parts?.some((part) => part?.type === "tool-ExitPlanMode" && part.output !== undefined)
    return plan ? messageKey(message, index) : null
  }
  return null
}

/** Pending plan approvals among `rows`, minus those the owner marked resolved. */
export function pendingPlanApprovals(
  rows: ReadonlyArray<{ chatId: string | null; subChatId: string | null; mode: string | null; messages: string | null }>,
): Array<{ subChatId: string; chatId: string }> {
  const candidates = rows.filter((row): row is { chatId: string; subChatId: string; mode: string | null; messages: string | null } =>
    Boolean(row.chatId && row.subChatId) && row.mode !== "agent")
  const resolved = resolvedChatAttention(candidates.map((row) => row.subChatId))
  const pending: Array<{ subChatId: string; chatId: string }> = []
  for (const row of candidates) {
    const key = pendingPlanMessageKey(parse(row.messages))
    if (!key || resolved.get(row.subChatId) === key) continue
    pending.push({ subChatId: row.subChatId, chatId: row.chatId })
  }
  return pending
}

/**
 * Key of the plan a transcript waits on, per (sub-chat, message revision). A
 * transcript without an ExitPlanMode part cannot wait on one and is not parsed.
 */
export const pendingPlanKeyCache = createTranscriptCache<string | null>({
  derive: (messagesJson) =>
    messagesJson.includes("tool-ExitPlanMode") ? pendingPlanMessageKey(parse(messagesJson)) : null,
  native: "planKey",
  // A streaming transcript changes on every revision; its key is recomputed every 30 s and when the stream ends.
  isStreaming: isSubChatStreaming,
})

/**
 * `pendingPlanApprovals` for the sidebar's poll: only sub-chats outside agent
 * mode are looked at, and a transcript is read only when its message revision
 * changed since the last call (sub-chat-transcript-cache.ts). The owner's
 * «resolved» marks are read on every call.
 */
/** Sub-chats that belong to a project task which is over. */
function finishedTaskSubChats(sqlite: ReturnType<typeof getSqlite>, subChatIds: readonly string[]): Set<string> {
  try {
    const rows = sqlite.prepare(`
      SELECT task_sub_chat_id AS id FROM project_tasks
      WHERE status IN ('done', 'failed', 'cancelled') AND task_sub_chat_id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(subChatIds)) as Array<{ id: string }>
    return new Set(rows.map((row) => row.id))
  } catch {
    return new Set()
  }
}

export async function pendingPlanApprovalsOfSubChats(
  subChatIds: readonly string[],
): Promise<Array<{ subChatId: string; chatId: string }>> {
  if (subChatIds.length === 0) return []
  const finished = finishedTaskSubChats(getSqlite(), subChatIds)
  // A task that is over (done, failed, cancelled) asks nothing: its plan card would hang on the board for days.
  const candidates = (await transcripts().heads(subChatIds)).filter((head) => head.mode !== "agent" && !finished.has(head.id))
  if (candidates.length === 0) return []
  const keys = await transcripts().derive(pendingPlanKeyCache, candidates)
  const resolved = resolvedChatAttention(candidates.map((head) => head.id))
  const pending: Array<{ subChatId: string; chatId: string }> = []
  for (const head of candidates) {
    const key = keys.get(head.id)
    if (!key || resolved.get(head.id) === key) continue
    pending.push({ subChatId: head.id, chatId: head.chatId })
  }
  return pending
}

/**
 * «Отметить решённым» on a chat: record the newest assistant message of each
 * of its sub-chats (and, for a project's Main chat, of its child chats) as
 * resolved. Returns the sub-chat ids marked.
 */
export function resolveChatAttention(chatId: string, options: { includeChildren?: boolean } = {}): string[] {
  const db = getDatabase()
  const chatIds = options.includeChildren
    ? [chatId, ...db.select({ id: chats.id }).from(chats).where(eq(chats.parentChatId, chatId)).all().map((row) => row.id)]
    : [chatId]
  const rows = db
    .select({ id: subChats.id })
    .from(subChats)
    .where(inArray(subChats.chatId, chatIds))
    .all()
  const marked: string[] = []
  for (const row of rows) {
    // The key `lastAssistantMessageKey` gives, found from the end.
    const key = transcriptsSync().findLast(row.id, (message, index) => (isEngineAnswer(message) ? messageKey(message as StoredMessage, index) : undefined))
    if (!key) continue
    markChatAttentionResolved(row.id, key)
    marked.push(row.id)
  }
  return marked
}
