/**
 * Small values derived from sub-chat transcripts (file-change totals, a
 * pending plan), kept in memory so the sidebar's polls do not read and parse
 * `sub_chats.messages` on every call. A transcript is megabytes of JSON and
 * better-sqlite3 is synchronous, so each such read stops the process's only
 * JS thread (the server's PTY relay and every other request with it).
 *
 * Two layers:
 *  - heads: (chat id, mode, message_revision, byte size) per sub-chat. Even
 *    this is not free: `message_revision` is stored after `messages`, so
 *    SQLite walks the row's overflow pages to reach it. Heads are therefore
 *    remembered until this connection writes that sub-chat (temporary triggers
 *    say which), or another connection commits anything.
 *  - values: one per sub-chat, valid while (message_revision, byte size) is
 *    unchanged. Every transcript writer bumps the revision
 *    (workspace-intelligence/sub-chat-messages.ts); the size is a second guard.
 */
import type Database from "better-sqlite3"

export interface SubChatHead {
  id: string
  chatId: string
  mode: string
  revision: number
  bytes: number
}

interface HeadMemo {
  dataVersion: string
  heads: Map<string, SubChatHead | null>
}

const headMemos = new WeakMap<Database.Database, HeadMemo>()
const MAX_REMEMBERED_HEADS = 20_000

/**
 * Forget a head when this connection writes its row. Not «any write»: a streaming run writes several times a second,
 * and each forgotten head costs a walk through that sub-chat's transcript. The triggers live in this connection only.
 */
function watchHeadWrites(sqlite: Database.Database, heads: Map<string, SubChatHead | null>): void {
  sqlite.function("gora_forget_sub_chat_head", (id: unknown) => {
    heads.delete(id as string)
    return null
  })
  sqlite.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS gora_sub_chat_head_insert AFTER INSERT ON main.sub_chats
    BEGIN SELECT gora_forget_sub_chat_head(new.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS gora_sub_chat_head_update AFTER UPDATE OF id, chat_id, mode, messages, message_revision ON main.sub_chats
    BEGIN SELECT gora_forget_sub_chat_head(old.id), gora_forget_sub_chat_head(new.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS gora_sub_chat_head_delete AFTER DELETE ON main.sub_chats
    BEGIN SELECT gora_forget_sub_chat_head(old.id); END;
  `)
}

function headMemo(sqlite: Database.Database): HeadMemo {
  // Changes when another connection commits (the triggers do not see its writes).
  const dataVersion = String(sqlite.pragma("data_version", { simple: true }))
  let memo = headMemos.get(sqlite)
  if (!memo) {
    memo = { dataVersion, heads: new Map() }
    watchHeadWrites(sqlite, memo.heads)
    headMemos.set(sqlite, memo)
  } else if (memo.dataVersion !== dataVersion || memo.heads.size > MAX_REMEMBERED_HEADS) {
    memo.dataVersion = dataVersion
    memo.heads.clear()
  }
  return memo
}

/** Heads of the sub-chats among `ids` that exist, in the order given (duplicates dropped). */
export function readSubChatHeads(sqlite: Database.Database, ids: readonly string[]): SubChatHead[] {
  const memo = headMemo(sqlite)
  const wanted = [...new Set(ids)]
  const unknown = wanted.filter((id) => !memo.heads.has(id))
  if (unknown.length > 0) {
    for (const id of unknown) memo.heads.set(id, null)
    const rows = sqlite
      .prepare(
        `SELECT id, chat_id AS chatId, mode, message_revision AS revision, octet_length(messages) AS bytes
         FROM sub_chats WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(unknown)) as SubChatHead[]
    for (const row of rows) memo.heads.set(row.id, row)
  }
  const heads: SubChatHead[] = []
  for (const id of wanted) {
    const head = memo.heads.get(id)
    if (head) heads.push(head)
  }
  return heads
}

/** Ids of every sub-chat of `chatIds` (index and first row page only; no transcript is touched). */
export function subChatIdsOfChats(sqlite: Database.Database, chatIds: readonly string[]): string[] {
  if (chatIds.length === 0) return []
  const rows = sqlite
    .prepare("SELECT id FROM sub_chats WHERE chat_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify([...new Set(chatIds)])) as Array<{ id: string }>
  return rows.map((row) => row.id)
}

export interface TranscriptCacheStats {
  /** Values served without reading a transcript. */
  hits: number
  /** Transcripts read and derived. */
  reads: number
  /** Bytes of `messages` read. */
  bytesRead: number
  /** Stale values served because the sub-chat is streaming and its value is younger than the refresh interval. */
  deferred: number
}

export interface TranscriptCache<T> {
  /**
   * The derived value of each head's sub-chat. A transcript is read only when
   * its head differs from the cached one, one per event-loop turn, so a cold
   * cache costs one transcript's parse at a time rather than their sum.
   */
  resolve(sqlite: Database.Database, heads: readonly SubChatHead[]): Promise<Map<string, T>>
  /** Pure: the value for one transcript, and the answer `gora-core` has for it when the transcript is there. */
  readonly derive: (messagesJson: string) => T
  readonly native?: "fileStats" | "planKey"
  readonly stats: Readonly<TranscriptCacheStats>
  clear(): void
}

interface Entry<T> {
  revision: number
  bytes: number
  value: T
  /** When the value was derived (ms). */
  at: number
}

/** A streaming sub-chat's derived value is recomputed at most this often (and once its stream ends). */
export const STREAMING_REFRESH_MS = 30_000

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

export function createTranscriptCache<T>(options: {
  /** Pure: the value for one transcript (the raw `messages` JSON text). */
  derive: (messagesJson: string) => T
  native?: TranscriptCache<T>["native"]
  maxEntries?: number
  /**
   * Whether a sub-chat is streaming right now. While it is, a stale value younger than
   * `streamingRefreshMs` is served instead of reading and parsing a growing transcript on every
   * revision bump; once the stream ends the next call recomputes.
   */
  isStreaming?: (subChatId: string) => boolean
  streamingRefreshMs?: number
  now?: () => number
}): TranscriptCache<T> {
  const now = options.now ?? Date.now
  const streamingRefreshMs = options.streamingRefreshMs ?? STREAMING_REFRESH_MS
  const maxEntries = options.maxEntries ?? 5_000
  const entries = new Map<string, Entry<T>>()
  const stats: TranscriptCacheStats = { hits: 0, reads: 0, bytesRead: 0, deferred: 0 }

  const fresh = (head: SubChatHead): Entry<T> | undefined => {
    const entry = entries.get(head.id)
    return entry && entry.revision === head.revision && entry.bytes === head.bytes ? entry : undefined
  }

  /** A stale entry that a streaming sub-chat may keep using for now. */
  const deferrable = (head: SubChatHead): Entry<T> | undefined => {
    const entry = entries.get(head.id)
    if (!entry || !options.isStreaming) return undefined
    if (now() - entry.at >= streamingRefreshMs) return undefined
    try {
      return options.isStreaming(head.id) ? entry : undefined
    } catch {
      return undefined
    }
  }

  const read = (sqlite: Database.Database, id: string): Entry<T> | undefined => {
    const row = sqlite
      .prepare("SELECT messages, message_revision AS revision, octet_length(messages) AS bytes FROM sub_chats WHERE id = ?")
      .get(id) as { messages: string | null; revision: number; bytes: number } | undefined
    entries.delete(id)
    if (!row) return undefined
    stats.reads += 1
    stats.bytesRead += row.bytes
    const entry: Entry<T> = { revision: row.revision, bytes: row.bytes, value: options.derive(row.messages ?? ""), at: now() }
    entries.set(id, entry)
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value as string)
    return entry
  }

  return {
    stats,
    derive: options.derive,
    native: options.native,
    clear: () => entries.clear(),
    resolve: async (sqlite, heads) => {
      const values = new Map<string, T>()
      let reads = 0
      for (const head of heads) {
        let entry = fresh(head)
        if (entry) stats.hits += 1
        else if ((entry = deferrable(head))) stats.deferred += 1
        else {
          if (reads++ > 0) {
            await nextTurn()
            // Another request may have read it while this one waited.
            entry = fresh(head)
          }
          entry ??= read(sqlite, head.id)
        }
        if (entry) values.set(head.id, entry.value)
      }
      return values
    },
  }
}
