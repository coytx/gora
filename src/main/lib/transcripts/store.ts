/**
 * The one door to a sub-chat's transcript: `sub_chats.messages`, `message_revision` and `stream_id`.
 * Nothing else reads or writes these columns, so the storage can move (another database, another process).
 *
 * `TranscriptStore` is the contract any implementation must keep (contract.ts checks it).
 * `TranscriptSync` is for callers that cannot yield: those inside a database transaction and those whose own
 * result is synchronous today. Only the SQLite implementation can offer it; each use of `transcriptsSync` is a
 * place to change before the transcripts leave this process.
 *
 * A chat whose transcript moved to `transcripts.db` is answered by moved/ (feature `transcripts`).
 *
 * The SQLite implementation is sqlite.ts over the modules that already held the code
 * (workspace-intelligence/sub-chat-messages.ts, transcript-slice.ts, parsed-transcript-cache.ts,
 * sub-chat-transcript-cache.ts). Import them from here only.
 */
import type { subChats } from "../db/schema"
import type { SliceField, TextSlice } from "../transcript-compact"
import type { SubChatHead, TranscriptCache } from "../sub-chat-transcript-cache"
import type { TranscriptHead } from "../transcript-slice"
import type { SubChatMessageState } from "../workspace-intelligence/sub-chat-messages"
import type { WorkspaceIntelligenceDatabase } from "../workspace-intelligence/activity"
import { withMoved } from "./moved/store"
import { createSqliteTranscripts, type OrmHandle } from "./sqlite"

export {
  SubChatMessageRevisionConflictError,
  isEmptyAssistantMessage,
  stampCreatedAt,
} from "../workspace-intelligence/sub-chat-messages"
export { TranscriptBusyError } from "../transcript-slice"
export { subChatColumns, transcriptWhere } from "./columns"
export type { SubChatHead, TranscriptHead, OrmHandle }
export type TranscriptState = SubChatMessageState

export type SubChatRow = typeof subChats.$inferSelect
export type NewSubChat = typeof subChats.$inferInsert

export interface AppendInput {
  subChatId: string
  /** Added by stable identity: a message already there is not added twice. */
  messages: unknown[]
  sessionId?: string | null
  streamId?: string | null
  /** The run saving its answer: its stream id goes in the same write (not with `streamId`). */
  releaseStreamId?: string
  updatedAt?: Date
  maxAttempts?: number
  /** `false`: only `appended` and `revision` are needed; `messages` may come back empty. */
  returnMessages?: boolean
}

export type AppendResult = TranscriptState & { appended: number }

export interface ReplaceInput {
  subChatId: string
  /** The write happens only at this revision, else `SubChatMessageRevisionConflictError`. */
  expectedRevision: number
  messages: unknown[]
  updatedAt?: Date
}

/** The transcript as stored: the JSON text. */
export interface StoredTranscript {
  messages: string | null
  revision: number
}

/** The stored JSON of the last three messages, newest first; absent ones are null. */
export interface LastStored {
  id: string
  last?: string | null
  prev?: string | null
  prev2?: string | null
}

export interface PageQuery {
  /** The page ends just before this index (default: the end). */
  before?: number
  limit: number
  compact?: boolean
  maxBytes?: number
}

export interface TranscriptPage {
  messages: unknown[]
  start: number
  total: number
  hasMore: boolean
  nextBefore: number
  revision: number
}

/** One part (`partIndex` alone), or a slice of one field (`field`, `offset` or `length` given). */
export interface PartQuery {
  messageIndex: number
  partIndex?: number
  field?: SliceField
  offset?: number
  length?: number
}

export type PartAnswer =
  | { part: unknown; truncated: boolean }
  | (TextSlice & { field: SliceField; revision: number })

/** `undefined` goes on to the older message, anything else (null too) is the answer. */
export type Picker<T> = (message: any, index: number) => T | undefined

export type RowOrder = "created" | "stored"

export interface TranscriptStore {
  append(input: AppendInput): Promise<AppendResult>
  replaceCas(input: ReplaceInput): Promise<TranscriptState>
  /** A new sub-chat, with its first transcript when `values.messages` is given. */
  create(values: NewSubChat): Promise<SubChatRow>
  /** The sub-chat and its transcript; false when there was none. */
  remove(subChatId: string): Promise<boolean>
  removeAll(): Promise<void>
  claimStream(subChatId: string, streamId: string): Promise<void>
  /** Clears the stream id if it still is `streamId`; how many rows changed. */
  releaseStream(subChatId: string, streamId: string): Promise<number>
  /** The `headless:<subChatId>` stream id of a turn run without a viewer. */
  setHeadlessStream(subChatId: string, active: boolean): Promise<void>

  /** Parsed transcript and revision; throws for a missing sub-chat or a value that is not an array. */
  read(subChatId: string): Promise<TranscriptState>
  stored(subChatId: string): Promise<StoredTranscript | undefined>
  /** The stored JSON text; undefined for a missing sub-chat. */
  text(subChatId: string): Promise<string | null | undefined>
  revision(subChatId: string): Promise<number | undefined>
  /** Revision and stored size, without reading the transcript. */
  head(subChatId: string): Promise<TranscriptHead | null>
  heads(subChatIds: readonly string[]): Promise<SubChatHead[]>
  lastStored(subChatId: string, withMessages: boolean): Promise<LastStored | undefined>
  /** The last `count` messages (of those `keep` lets through); empty for an unreadable transcript. */
  tail(subChatId: string, count: number, keep?: (message: any) => boolean): Promise<unknown[]>
  /** Walks from the newest message; undefined when nothing answered or the transcript is unreadable. */
  findLast<T>(subChatId: string, pick: Picker<T>): Promise<T | undefined>
  /** The oldest message `match` accepts; throws for an unreadable transcript. */
  findFirst(subChatId: string, match: (message: any) => boolean): Promise<unknown>
  /** No text, or an empty array. An unreadable transcript is not empty. */
  isEmpty(subChatId: string): Promise<boolean>
  /** The oldest sub-chat of a chat and the stored size of its transcript. */
  sizeOfFirstInChat(chatId: string): Promise<{ id: string; bytes: number } | undefined>
  /** Some sub-chat of the chat holds messages (or something that is not a message list). */
  chatHasMessages(chatId: string): Promise<boolean>
  /** The model the newest user message names for `provider`. */
  modelNamed(subChatId: string, provider: string): Promise<string | null>
  page(subChatId: string, query: PageQuery): Promise<TranscriptPage | null>
  part(subChatId: string, query: PartQuery): Promise<PartAnswer | null>
  /** Values derived from whole transcripts, recomputed only for the heads that changed. */
  derive<T>(cache: TranscriptCache<T>, heads: readonly SubChatHead[]): Promise<Map<string, T>>

  row(subChatId: string): Promise<SubChatRow | undefined>
  rowInChat(subChatId: string, chatId: string): Promise<SubChatRow | undefined>
  /** The newest sub-chat of a chat. */
  latestRowOfChat(chatId: string): Promise<SubChatRow | undefined>
  /** `stored`: the order the database gives without one. */
  rowsOfChat(chatId: string, order?: RowOrder): Promise<SubChatRow[]>
}

type Synchronous<T> = T extends (...args: infer A) => Promise<infer R> ? (...args: A) => R : never

/** The operations of `TranscriptStore` that run in this process without yielding. */
export interface TranscriptSync {
  append: Synchronous<TranscriptStore["append"]>
  replaceCas: Synchronous<TranscriptStore["replaceCas"]>
  /** `tx`: the transaction the new row belongs to. */
  create(values: NewSubChat, tx?: Pick<OrmHandle, "insert">): SubChatRow
  remove: Synchronous<TranscriptStore["remove"]>
  removeAll: Synchronous<TranscriptStore["removeAll"]>
  claimStream: Synchronous<TranscriptStore["claimStream"]>
  releaseStream: Synchronous<TranscriptStore["releaseStream"]>
  setHeadlessStream: Synchronous<TranscriptStore["setHeadlessStream"]>
  read: Synchronous<TranscriptStore["read"]>
  stored: Synchronous<TranscriptStore["stored"]>
  text: Synchronous<TranscriptStore["text"]>
  revision: Synchronous<TranscriptStore["revision"]>
  head: Synchronous<TranscriptStore["head"]>
  heads: Synchronous<TranscriptStore["heads"]>
  lastStored: Synchronous<TranscriptStore["lastStored"]>
  tail: Synchronous<TranscriptStore["tail"]>
  findLast<T>(subChatId: string, pick: Picker<T>): T | undefined
  findFirst: Synchronous<TranscriptStore["findFirst"]>
  isEmpty: Synchronous<TranscriptStore["isEmpty"]>
  sizeOfFirstInChat: Synchronous<TranscriptStore["sizeOfFirstInChat"]>
  chatHasMessages: Synchronous<TranscriptStore["chatHasMessages"]>
  /** `db`: the connection to read (and to keep the answer for). */
  modelNamed(subChatId: string, provider: string, db?: OrmHandle): string | null
  row: Synchronous<TranscriptStore["row"]>
  rowInChat: Synchronous<TranscriptStore["rowInChat"]>
  latestRowOfChat: Synchronous<TranscriptStore["latestRowOfChat"]>
  rowsOfChat: Synchronous<TranscriptStore["rowsOfChat"]>
}

/** The store of this process; `database` is the connection the raw statements (and then `text`) run on. */
export function transcripts(database?: WorkspaceIntelligenceDatabase): TranscriptStore {
  return withMoved(createSqliteTranscripts(database), database).store
}

export function transcriptsSync(database?: WorkspaceIntelligenceDatabase): TranscriptSync {
  return withMoved(createSqliteTranscripts(database), database).sync
}
