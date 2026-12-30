/**
 * Column lists and conditions for queries that join or filter sub-chats. They name the transcript columns here,
 * in one place, and are SQL: another storage has to replace each (see store.ts).
 */
import { eq, sql, type SQL, type SQLWrapper } from "drizzle-orm"
import { subChats } from "../db/schema"
import { movedTables, profileDatabase } from "./moved/mark"
import { movedChatsMatching } from "./moved/search"

/** Every column of a sub-chat except the transcript, in schema order. */
const withoutTranscript = {
  id: subChats.id,
  name: subChats.name,
  chatId: subChats.chatId,
  sessionId: subChats.sessionId,
  streamId: subChats.streamId,
  mode: subChats.mode,
  messageRevision: subChats.messageRevision,
  workingDir: subChats.workingDir,
  provider: subChats.provider,
  model: subChats.model,
  createdAt: subChats.createdAt,
  updatedAt: subChats.updatedAt,
}

/** `value` of the mark of a moved transcript (moved/mark.ts), else what the row itself says. */
const moved = <T>(value: string, otherwise: SQL<T>): SQL<T> =>
  movedTables(profileDatabase())
    ? sql<T>`coalesce((select ${sql.raw(value)} from transcript_moved m where m.sub_chat_id = sub_chats.id), ${otherwise})`
    : otherwise

/** The stored size in bytes (`octet_length` reads the row header only). */
const messagesBytes = () => moved("m.bytes", sql<number>`octet_length(${subChats.messages})`)

export const subChatColumns = {
  withoutTranscript,
  /** `messages` is the literal "[]": the column is not read. */
  blankTranscript: { ...withoutTranscript, messages: sql<string>`'[]'` },
  meta: { ...withoutTranscript, get messagesBytes() { return messagesBytes() } },
  /** What can be said of a transcript without parsing a long one. */
  shape: {
    // A long transcript is not parsed: it is surely not empty, and the row's header tells its size.
    get messageCount() {
      return moved("case when m.bytes > 4096 then 1 else m.count end", sql<number | null>`CASE
        WHEN octet_length(${subChats.messages}) > 4096 THEN 1
        WHEN json_valid(${subChats.messages})
          AND json_type(${subChats.messages}) = 'array'
        THEN json_array_length(${subChats.messages})
      END`)
    },
    isBlank: sql<number>`octet_length(${subChats.messages}) <= 4096 AND trim(${subChats.messages}) = ''`,
    get messagesBytes() { return messagesBytes() },
  },
}

export const transcriptWhere = {
  /** A sub-chat whose stored transcript is the empty list. */
  isEmptyList: (): SQL => eq(subChats.messages, "[]"),
  /** The chat has a sub-chat whose stored text is LIKE `needle` (escaped with a backslash). */
  chatMatches: (chatId: SQLWrapper, needle: string): SQL => {
    const stored = sql`exists (select 1 from ${subChats} where ${subChats.chatId} = ${chatId} and ${subChats.messages} like ${needle} escape '\\')`
    const found = movedChatsMatching(profileDatabase(), needle)
    return found.length ? sql`(${stored} or ${chatId} in (select value from json_each(${JSON.stringify(found)})))` : stored
  },
}
