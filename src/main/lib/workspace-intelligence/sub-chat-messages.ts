import { externalizeInlineImages } from "../chat-images"
import { capToolOutputsInMessages } from "../tool-output-cap"
import { redactMessagesForSubChat } from "../secrets/transcript"
import { guardVoiceAssistantMessage, isVoiceSubChat } from "../voice/voice-turns"
import { announceMessagesChanged } from "./messages-changed"
import {
  workspaceStatement,
  type WorkspaceIntelligenceDatabase,
} from "./activity"

export class SubChatMessageRevisionConflictError extends Error {
  constructor(
    readonly subChatId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `Sub-chat message revision conflict for ${subChatId}: expected ${expectedRevision}, actual ${actualRevision}`,
    )
    this.name = "SubChatMessageRevisionConflictError"
  }
}

export interface SubChatMessageState {
  messages: unknown[]
  revision: number
}

type SubChatMessageRow = {
  messages: string
  message_revision: number
}

/** sub_chats.updated_at is a Drizzle mode:"timestamp" (seconds) column. */
export function toUnixSeconds(date: Date | undefined): number {
  return Math.floor((date ?? new Date()).getTime() / 1000)
}

function parseMessages(value: string): unknown[] {
  const parsed = JSON.parse(value)
  if (!Array.isArray(parsed)) {
    throw new Error("Sub-chat messages must be a JSON array")
  }
  return parsed
}

export function readSubChatMessageState(
  database: WorkspaceIntelligenceDatabase,
  subChatId: string,
): SubChatMessageState {
  const row = workspaceStatement(
    database,
    `SELECT messages, message_revision
     FROM sub_chats
     WHERE id = ?`,
  ).get(subChatId) as SubChatMessageRow | null
  if (!row) throw new Error(`Sub-chat not found: ${subChatId}`)
  return {
    messages: parseMessages(row.messages),
    revision: row.message_revision,
  }
}

/** A rewritten transcript as it is stored. */
export function storedForReplace(database: WorkspaceIntelligenceDatabase, subChatId: string, messages: unknown[]): unknown[] {
  // Pasted pictures are kept as assets, not as base64 inside the transcript (chat-images.ts).
  // Vault values never reach the stored transcript (secrets/transcript.ts); redaction runs first so the spilled full
  // text of an oversized tool output (tool-output-cap.ts) never holds a secret either.
  return externalizeInlineImages(capToolOutputsInMessages(redactMessagesForSubChat(database, subChatId, messages), subChatId), subChatId).messages
}

export function replaceSubChatMessagesCas(
  database: WorkspaceIntelligenceDatabase,
  input: {
    subChatId: string
    expectedRevision: number
    messages: unknown[]
    updatedAt?: Date
  },
): SubChatMessageState {
  const stored = storedForReplace(database, input.subChatId, input.messages)
  const result = workspaceStatement(
    database,
    `UPDATE sub_chats
     SET messages = ?, message_revision = message_revision + 1, updated_at = ?
     WHERE id = ? AND message_revision = ?
       AND CASE
         WHEN json_valid(messages) = 0 THEN 0
         WHEN json_type(messages) = 'array' THEN 1
         ELSE 0
       END = 1`,
  ).run(
    JSON.stringify(stored),
    toUnixSeconds(input.updatedAt),
    input.subChatId,
    input.expectedRevision,
  )
  if (Number(result.changes) !== 1) {
    const actual = readSubChatMessageState(database, input.subChatId)
    throw new SubChatMessageRevisionConflictError(
      input.subChatId,
      input.expectedRevision,
      actual.revision,
    )
  }
  announceMessagesChanged(database, input.subChatId, input.expectedRevision + 1)
  return {
    messages: stored,
    revision: input.expectedRevision + 1,
  }
}

export function messageId(message: unknown): string | null {
  if (
    message &&
    typeof message === "object" &&
    typeof (message as { id?: unknown }).id === "string"
  ) {
    return (message as { id: string }).id
  }
  return null
}

function messageIdentity(message: unknown): string {
  const id = messageId(message)
  return id !== null ? `id:${id}` : `json:${JSON.stringify(message)}`
}

/** Parts the chat never shows on their own (the SDK's tool lookup, an empty thinking block). */
const INTERNAL_PARTS = new Set(["step-start", "reasoning", "tool-ToolSearch", "tool-Thinking"])

/**
 * An assistant turn with nothing to show: no text, only internal parts (an
 * interrupted turn that only looked up a tool). Persisting it leaves an empty
 * bubble in the chat.
 */
export function isEmptyAssistantMessage(message: unknown): boolean {
  const m = message as { role?: unknown; parts?: unknown } | null
  if (!m || m.role !== "assistant" || !Array.isArray(m.parts)) return false
  return m.parts.every((part) => {
    const p = part as { type?: unknown; text?: unknown } | null
    if (!p || typeof p.type !== "string") return true
    if (p.type === "text") return typeof p.text !== "string" || !p.text.trim()
    return INTERNAL_PARTS.has(p.type)
  })
}

/**
 * A message written now carries `metadata.createdAt` (ms since the epoch) so a client can show when it happened
 * (Gora Mobile). Only messages with an id are stamped: those are matched by id, so the stamp cannot change their
 * identity. A message that already has one (a replayed or imported turn) keeps it.
 */
export function stampCreatedAt<T>(message: T, now: number = Date.now()): T {
  if (!message || typeof message !== "object" || messageId(message) === null) return message
  const metadata = (message as { metadata?: unknown }).metadata
  if (metadata !== undefined && (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) return message
  if (typeof (metadata as { createdAt?: unknown } | undefined)?.createdAt === "number") return message
  return { ...message, metadata: { ...(metadata as object | undefined), createdAt: now } }
}

/**
 * `stream_id` cleared if this run still holds it, inside the write that saves its answer. A change of the column's size
 * rewrites the whole row, transcript and all, so clearing it on its own when the run finishes wrote the chat once more.
 */
const RELEASE_STREAM_ID = "stream_id = CASE WHEN stream_id = ? THEN NULL ELSE stream_id END"

/**
 * One message with an id appended without reading the transcript into JS: a single UPDATE with the
 * revision CAS, skipped when a message with that id is already there. Null when it did not apply
 * (a stale revision, a duplicate id, an unreadable transcript): the caller takes the full path.
 */
function appendOneInSqlite(
  database: WorkspaceIntelligenceDatabase,
  input: { subChatId: string; messages: unknown[]; sessionId?: string | null; streamId?: string | null; releaseStreamId?: string; updatedAt?: Date },
): (SubChatMessageState & { appended: number }) | null {
  const message = input.messages[0]
  const id = messageId(message)
  if (id === null) return null
  const head = workspaceStatement(database, "SELECT message_revision FROM sub_chats WHERE id = ?").get(input.subChatId) as
    | { message_revision: number }
    | null
  if (!head) return null
  const assignments = [
    "messages = json_insert(messages, '$[#]', json(?))",
    "message_revision = message_revision + 1",
    "updated_at = ?",
  ]
  const values: unknown[] = [JSON.stringify(message), toUnixSeconds(input.updatedAt)]
  if (Object.prototype.hasOwnProperty.call(input, "sessionId")) {
    assignments.push("session_id = ?")
    values.push(input.sessionId ?? null)
  }
  if (Object.prototype.hasOwnProperty.call(input, "streamId")) {
    assignments.push("stream_id = ?")
    values.push(input.streamId ?? null)
  }
  if (input.releaseStreamId) {
    assignments.push(RELEASE_STREAM_ID)
    values.push(input.releaseStreamId)
  }
  values.push(input.subChatId, head.message_revision, id)
  try {
    const result = workspaceStatement(
      database,
      `UPDATE sub_chats
       SET ${assignments.join(", ")}
       WHERE id = ? AND message_revision = ?
         AND json_valid(messages) = 1 AND json_type(messages) = 'array'
         AND NOT EXISTS (SELECT 1 FROM json_each(sub_chats.messages) WHERE json_extract(value, '$.id') = ?)`,
    ).run(...values)
    if (Number(result.changes) !== 1) return null
  } catch {
    return null
  }
  return { messages: [], revision: head.message_revision + 1, appended: 1 }
}

/** New messages as they are stored: stamped, the spoken and the empty ones seen to, pictures out, secrets masked, outputs cut. */
export function storedForAppend(database: WorkspaceIntelligenceDatabase, subChatId: string, messages: unknown[]): unknown[] {
  let input = { subChatId, messages: messages.map((message) => stampCreatedAt(message)) }
  // Voice turns: an over-long spoken reply keeps two sentences to speak and
  // moves the whole text into its <display> block (any engine).
  if (isVoiceSubChat(input.subChatId)) input = { ...input, messages: input.messages.map(guardVoiceAssistantMessage) }
  // Never an empty assistant bubble (the session id and stream state still update).
  if (input.messages.some(isEmptyAssistantMessage)) input = { ...input, messages: input.messages.filter((m) => !isEmptyAssistantMessage(m)) }
  // Pasted pictures go to the asset store once, before any retry (chat-images.ts); a message without an
  // id is matched by its JSON, which a new asset id would change, so it keeps its payload inline.
  if (input.messages.some((m) => messageId(m) !== null)) {
    input = {
      ...input,
      messages: input.messages.map((m) => (messageId(m) === null ? m : externalizeInlineImages([m], input.subChatId).messages[0])),
    }
  }
  // Vault values never reach the stored transcript (secrets/transcript.ts); then oversized tool output is cut once,
  // before any retry (the full, already redacted text goes to a file; tool-output-cap.ts).
  return capToolOutputsInMessages(redactMessagesForSubChat(database, input.subChatId, input.messages), input.subChatId)
}

/**
 * Append messages with a revision CAS and bounded retry. Concurrent writers
 * are merged by stable message identity, so neither writer can replace turns
 * already persisted by the other.
 */
export function appendSubChatMessages(
  database: WorkspaceIntelligenceDatabase,
  input: Parameters<typeof appendSubChatMessagesUnannounced>[1],
): SubChatMessageState & { appended: number } {
  const result = appendSubChatMessagesUnannounced(database, input)
  // Every client (desktop, phone, Telegram's own view) learns of the new transcript the same way, whoever wrote it.
  if (result.appended > 0) announceMessagesChanged(database, input.subChatId, result.revision)
  return result
}

function appendSubChatMessagesUnannounced(
  database: WorkspaceIntelligenceDatabase,
  input: {
    subChatId: string
    messages: unknown[]
    sessionId?: string | null
    streamId?: string | null
    /** The run saving its answer: its `stream_id` goes in the same write (not with `streamId`). */
    releaseStreamId?: string
    updatedAt?: Date
    maxAttempts?: number
    /**
     * `false`: the caller only needs `appended` / `revision`. One new message with an id is then added inside
     * SQLite (`json_insert`), so a transcript of tens of megabytes is not parsed and re-serialized in the
     * JS heap; `messages` comes back empty. Any other case takes the full path.
     */
    returnMessages?: boolean
  },
): SubChatMessageState & { appended: number } {
  const maxAttempts = Math.max(1, input.maxAttempts ?? 4)
  input = { ...input, messages: storedForAppend(database, input.subChatId, input.messages) }
  if (input.returnMessages === false && input.messages.length === 1) {
    const fast = appendOneInSqlite(database, input)
    if (fast) return fast
  }
  // Only stringify persisted messages for identity when an incoming message
  // has no id; normal transcripts are id-keyed, so this stays O(ids).
  const needsJsonIdentity = input.messages.some(
    (message) => messageId(message) === null,
  )
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const current = readSubChatMessageState(database, input.subChatId)
    const identities = new Set<string>()
    for (const message of current.messages) {
      const id = messageId(message)
      if (id !== null) identities.add(`id:${id}`)
      else if (needsJsonIdentity) identities.add(messageIdentity(message))
    }
    const additions = input.messages.filter((message) => {
      const identity = messageIdentity(message)
      if (identities.has(identity)) return false
      identities.add(identity)
      return true
    })
    const messages =
      additions.length > 0 ? [...current.messages, ...additions] : current.messages
    const assignments = [
      "messages = ?",
      "message_revision = message_revision + 1",
      "updated_at = ?",
    ]
    const values: unknown[] = [
      JSON.stringify(messages),
      toUnixSeconds(input.updatedAt),
    ]
    if (Object.prototype.hasOwnProperty.call(input, "sessionId")) {
      assignments.push("session_id = ?")
      values.push(input.sessionId ?? null)
    }
    if (Object.prototype.hasOwnProperty.call(input, "streamId")) {
      assignments.push("stream_id = ?")
      values.push(input.streamId ?? null)
    }
    if (input.releaseStreamId) {
      assignments.push(RELEASE_STREAM_ID)
      values.push(input.releaseStreamId)
    }
    values.push(input.subChatId, current.revision)
    const result = workspaceStatement(
      database,
      `UPDATE sub_chats
       SET ${assignments.join(", ")}
       WHERE id = ? AND message_revision = ?`,
    ).run(...values)
    if (Number(result.changes) === 1) {
      return {
        messages,
        revision: current.revision + 1,
        appended: additions.length,
      }
    }
  }
  const actual = readSubChatMessageState(database, input.subChatId)
  throw new SubChatMessageRevisionConflictError(
    input.subChatId,
    Math.max(0, actual.revision - 1),
    actual.revision,
  )
}
