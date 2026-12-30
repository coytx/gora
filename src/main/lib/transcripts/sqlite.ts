/**
 * The transcript store over `sub_chats` in agents.db. Each operation runs the query its callers ran before the
 * store existed, on the same handle (raw better-sqlite3 or drizzle).
 */
import type Database from "better-sqlite3"
import { and, asc, desc, eq, sql } from "drizzle-orm"
import { getDatabase, getSqlite } from "../db"
import { subChats } from "../db/schema"
import { readSubChatHeads } from "../sub-chat-transcript-cache"
import { workspaceStatement, type WorkspaceIntelligenceDatabase } from "../workspace-intelligence/activity"
import {
  appendSubChatMessages,
  readSubChatMessageState,
  replaceSubChatMessagesCas,
} from "../workspace-intelligence/sub-chat-messages"
import { readTranscriptHead } from "../transcript-slice"
import { readPage, readPart } from "./sqlite-pages"
import { subChatColumns } from "./columns"
import type { LastStored, Picker, TranscriptStore, TranscriptSync } from "./store"

export type OrmHandle = ReturnType<typeof getDatabase>

/**
 * SQLite parses the whole transcript to find the model (seconds for a huge one, on the server's only JS thread),
 * so the answer is kept until the transcript or the run's provider changes.
 */
const namedModels = new WeakMap<OrmHandle, Map<string, { key: string; model: string | null }>>()

/** The model (the picker id, e.g. "opus") the newest user message names for `provider`. */
function modelNamedFor(subChatId: string, provider: string, db: OrmHandle): string | null {
  const head = db.get<{ revision: number | null } | undefined>(sql`SELECT message_revision AS revision FROM sub_chats WHERE id = ${subChatId}`)
  const key = `${head?.revision ?? 0}\0${provider}`
  let known = namedModels.get(db)
  if (!known) namedModels.set(db, (known = new Map()))
  const hit = known.get(subChatId)
  if (hit?.key === key) return hit.model
  const message = db.get<{ model: unknown } | undefined>(sql`
    SELECT json_extract(m.value, '$.metadata.model') AS model
    FROM sub_chats s, json_each(CASE WHEN json_valid(s.messages) THEN s.messages ELSE '[]' END) m
    WHERE s.id = ${subChatId}
      AND json_extract(m.value, '$.role') = 'user'
      AND json_extract(m.value, '$.metadata.provider') = ${provider}
    ORDER BY CAST(m.key AS INTEGER) DESC LIMIT 1`)
  const model = typeof message?.model === "string" && message.model ? message.model : null
  known.set(subChatId, { key, model })
  return model
}

function parsedArray(text: string | null | undefined): unknown[] | null {
  if (!text) return null
  try {
    const value = JSON.parse(text)
    return Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

export function createSqliteTranscripts(database?: WorkspaceIntelligenceDatabase): { store: TranscriptStore; sync: TranscriptSync } {
  const raw = (): WorkspaceIntelligenceDatabase => database ?? getSqlite()
  const native = (): Database.Database => raw() as Database.Database
  const orm = (): OrmHandle => getDatabase()

  const sync: TranscriptSync = {
    append: (input) => appendSubChatMessages(raw(), input),
    replaceCas: (input) => replaceSubChatMessagesCas(raw(), input),
    create: (values, tx) => (tx ?? orm()).insert(subChats).values(values).returning().get(),
    remove: (subChatId) => orm().delete(subChats).where(eq(subChats.id, subChatId)).run().changes > 0,
    removeAll: () => {
      orm().delete(subChats).run()
    },
    claimStream: (subChatId, streamId) => {
      native().prepare("UPDATE sub_chats SET stream_id = ? WHERE id = ?").run(streamId, subChatId)
    },
    releaseStream: (subChatId, streamId) =>
      native().prepare("UPDATE sub_chats SET stream_id = NULL WHERE id = ? AND stream_id = ?").run(subChatId, streamId).changes,
    setHeadlessStream: (subChatId, active) => {
      if (active) {
        orm().update(subChats).set({ streamId: `headless:${subChatId}` }).where(eq(subChats.id, subChatId)).run()
      } else {
        orm().update(subChats)
          .set({ streamId: null })
          .where(and(eq(subChats.id, subChatId), eq(subChats.streamId, `headless:${subChatId}`)))
          .run()
      }
    },

    read: (subChatId) => readSubChatMessageState(raw(), subChatId),
    stored: (subChatId) =>
      native().prepare("SELECT messages, message_revision AS revision FROM sub_chats WHERE id = ?").get(subChatId) as
        | { messages: string | null; revision: number }
        | undefined,
    text: (subChatId) => {
      if (database) {
        const stored = native().prepare("SELECT messages FROM sub_chats WHERE id = ?").get(subChatId) as { messages: string | null } | undefined
        return stored ? stored.messages : undefined
      }
      const row = orm().select({ messages: subChats.messages }).from(subChats).where(eq(subChats.id, subChatId)).get()
      return row ? row.messages : undefined
    },
    revision: (subChatId) =>
      (native().prepare("SELECT message_revision AS revision FROM sub_chats WHERE id = ?").get(subChatId) as
        | { revision: number }
        | undefined)?.revision,
    head: (subChatId) => readTranscriptHead(native(), subChatId),
    heads: (subChatIds) => readSubChatHeads(native(), subChatIds),
    // Only the last messages are needed: SQLite extracts them, the transcript is not read into JS.
    // Without them the sub-chat only has to exist: SQLite parses nothing.
    lastStored: (subChatId, withMessages) =>
      native()
        .prepare(
          !withMessages ? "SELECT id FROM sub_chats WHERE id = ?" : `SELECT id, CASE WHEN json_valid(messages) = 1 AND json_type(messages) = 'array'
                          THEN json_extract(messages, '$[#-1]') END AS last,
                 CASE WHEN json_valid(messages) = 1 AND json_type(messages) = 'array'
                          THEN json_extract(messages, '$[#-2]') END AS prev,
                 CASE WHEN json_valid(messages) = 1 AND json_type(messages) = 'array'
                          THEN json_extract(messages, '$[#-3]') END AS prev2
           FROM sub_chats WHERE id = ?`,
        )
        .get(subChatId) as LastStored | undefined,
    tail: (subChatId, count, keep) => {
      const found: unknown[] = []
      if (count > 0) {
        sync.findLast(subChatId, (message) => {
          if (!keep || keep(message)) found.push(message)
          return found.length === count ? true : undefined
        })
      }
      return found.reverse()
    },
    findLast: <T>(subChatId: string, pick: Picker<T>): T | undefined => {
      const messages = parsedArray(sync.text(subChatId))
      if (!messages) return undefined
      for (let index = messages.length - 1; index >= 0; index--) {
        const found = pick(messages[index], index)
        if (found !== undefined) return found
      }
      return undefined
    },
    findFirst: (subChatId, match) => (JSON.parse(sync.text(subChatId) ?? "[]") as unknown[]).find(match),
    isEmpty: (subChatId) => {
      const text = sync.text(subChatId)
      if (!text) return true
      try {
        const value = JSON.parse(text)
        return Array.isArray(value) && value.length === 0
      } catch {
        return false
      }
    },
    sizeOfFirstInChat: (chatId) =>
      orm().select({ id: subChats.id, bytes: subChatColumns.shape.messagesBytes }).from(subChats)
        .where(eq(subChats.chatId, chatId)).orderBy(asc(subChats.createdAt)).limit(1).get(),
    chatHasMessages: (chatId) =>
      Boolean(
        workspaceStatement(
          raw(),
          `SELECT 1 AS one FROM sub_chats
           WHERE chat_id = ?
             AND CASE
               WHEN json_valid(messages) = 0 THEN 1
               WHEN json_type(messages) <> 'array' THEN 1
               WHEN json_array_length(messages) <> 0 THEN 1
               ELSE 0
             END = 1
           LIMIT 1`,
        ).get(chatId),
      ),
    modelNamed: (subChatId, provider, db = orm()) => modelNamedFor(subChatId, provider, db),

    row: (subChatId) => orm().select().from(subChats).where(eq(subChats.id, subChatId)).get(),
    rowInChat: (subChatId, chatId) =>
      orm().select().from(subChats).where(and(eq(subChats.id, subChatId), eq(subChats.chatId, chatId))).get(),
    latestRowOfChat: (chatId) =>
      orm().select().from(subChats).where(eq(subChats.chatId, chatId)).orderBy(desc(subChats.createdAt)).get(),
    rowsOfChat: (chatId, order = "stored") => {
      const rows = orm().select().from(subChats).where(eq(subChats.chatId, chatId))
      return order === "created" ? rows.orderBy(subChats.createdAt).all() : rows.all()
    },
  }

  const store: TranscriptStore = {
    append: async (input) => sync.append(input),
    replaceCas: async (input) => sync.replaceCas(input),
    create: async (values) => sync.create(values),
    remove: async (subChatId) => sync.remove(subChatId),
    removeAll: async () => sync.removeAll(),
    claimStream: async (subChatId, streamId) => sync.claimStream(subChatId, streamId),
    releaseStream: async (subChatId, streamId) => sync.releaseStream(subChatId, streamId),
    setHeadlessStream: async (subChatId, active) => sync.setHeadlessStream(subChatId, active),
    read: async (subChatId) => sync.read(subChatId),
    stored: async (subChatId) => sync.stored(subChatId),
    text: async (subChatId) => sync.text(subChatId),
    revision: async (subChatId) => sync.revision(subChatId),
    head: async (subChatId) => sync.head(subChatId),
    heads: async (subChatIds) => sync.heads(subChatIds),
    lastStored: async (subChatId, withMessages) => sync.lastStored(subChatId, withMessages),
    tail: async (subChatId, count, keep) => sync.tail(subChatId, count, keep),
    findLast: async (subChatId, pick) => sync.findLast(subChatId, pick),
    findFirst: async (subChatId, match) => sync.findFirst(subChatId, match),
    isEmpty: async (subChatId) => sync.isEmpty(subChatId),
    sizeOfFirstInChat: async (chatId) => sync.sizeOfFirstInChat(chatId),
    chatHasMessages: async (chatId) => sync.chatHasMessages(chatId),
    modelNamed: async (subChatId, provider) => sync.modelNamed(subChatId, provider),
    page: (subChatId, query) => readPage(native(), subChatId, query),
    part: (subChatId, query) => readPart(native(), subChatId, query),
    derive: (cache, heads) => cache.resolve(native(), heads),
    row: async (subChatId) => sync.row(subChatId),
    rowInChat: async (subChatId, chatId) => sync.rowInChat(subChatId, chatId),
    latestRowOfChat: async (chatId) => sync.latestRowOfChat(chatId),
    rowsOfChat: async (chatId, order) => sync.rowsOfChat(chatId, order),
  }

  return { store, sync }
}
