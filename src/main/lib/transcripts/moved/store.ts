/**
 * The transcript store when chats may have moved to `transcripts.db`: each operation asks the mark and goes to the
 * SQLite implementation for a chat that did not move. Reads that need the whole transcript or a small part of its end
 * are answered here from the copy (replica.ts); pages, parts and totals by `gora-core`, off this thread.
 */
import type Database from "better-sqlite3"
import { TranscriptBusyError, type TranscriptHead } from "../../transcript-slice"
import type { SubChatHead, TranscriptCache, TranscriptCacheStats } from "../../sub-chat-transcript-cache"
import type { WorkspaceIntelligenceDatabase } from "../../workspace-intelligence/activity"
import type { LastStored, Picker, SubChatRow, TranscriptStore, TranscriptSync } from "../store"
import { MOVED_REFUSAL, movedMark, movedTables, profileDatabase, type MovedMark } from "./mark"
import { withView } from "./replica"
import { transcriptsLink, type TranscriptsLink } from "./sidecar"
import { appendMoved, replaceMoved } from "./write"
import { noteWritten } from "./written"

interface Pair {
  store: TranscriptStore
  sync: TranscriptSync
}

type Ids = readonly string[]

/** The ids of \`ids\` whose transcript moved. */
export function movedOf(db: Database.Database | null, ids: Ids): Set<string> {
  if (!movedTables(db) || ids.length === 0) return new Set()
  const rows = db.prepare("SELECT sub_chat_id AS id FROM transcript_moved WHERE sub_chat_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(ids)) as Array<{ id: string }>
  return new Set(rows.map((row) => row.id))
}

function linkOf(db: Database.Database): TranscriptsLink {
  const link = transcriptsLink(db)
  // A moved transcript is read by gora-core only: never from somewhere else.
  if (!link) throw new TranscriptBusyError()
  return link
}

/** A call about a moved chat once its writes are there. A process that is away reads as «busy», to be asked again. */
async function ask(db: Database.Database, subChatId: string, method: string, params: Record<string, unknown>): Promise<{ value: any; body?: Buffer }> {
  const link = linkOf(db)
  await link.flushed(subChatId)
  try {
    return await link.call(method, params)
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === "UNAVAILABLE" || code === "CRASHED" || code === "TIMEOUT") throw new TranscriptBusyError()
    throw error
  }
}

const derived = new WeakMap<object, Map<string, { revision: number; value: unknown }>>()
const MAX_DERIVED = 5_000

/** Totals of moved chats: asked of \`gora-core\` for those that changed. */
async function deriveMoved<T>(db: Database.Database, cache: TranscriptCache<T>, heads: readonly SubChatHead[]): Promise<Map<string, T>> {
  let known = derived.get(cache) as Map<string, { revision: number; value: T }> | undefined
  if (!known) derived.set(cache, (known = new Map()))
  const values = new Map<string, T>()
  const changed = heads.filter((head) => {
    const hit = known.get(head.id)
    if (hit?.revision === head.revision) values.set(head.id, hit.value)
    return hit?.revision !== head.revision
  })
  const stats = cache.stats as TranscriptCacheStats
  stats.hits += heads.length - changed.length
  stats.reads += changed.length
  if (changed.length === 0) return values
  let found: T[]
  if (cache.native) {
    const link = linkOf(db)
    await Promise.all(changed.map((head) => link.flushed(head.id)))
    const ids = changed.map((head) => head.id)
    const { value } = await link.call(cache.native === "fileStats" ? "transcripts.fileStats" : "transcripts.planKeys", { ids })
    found = (cache.native === "fileStats" ? value.stats : value.keys) as T[]
  } else {
    found = changed.map((head) => cache.derive(withView(db, head.id, (view) => view.text())))
  }
  changed.forEach((head, index) => {
    values.set(head.id, found[index]!)
    known.delete(head.id)
    known.set(head.id, { revision: head.revision, value: found[index]! })
    if (known.size > MAX_DERIVED) known.delete(known.keys().next().value as string)
  })
  return values
}

/** \`messages\` of a moved row, read when somebody asks for it. */
function filled<R extends SubChatRow | undefined>(db: Database.Database | null, row: R): R {
  if (!db || !row || !movedMark(db, row.id)) return row
  let text: string | null = null
  Object.defineProperty(row, "messages", {
    enumerable: true,
    configurable: true,
    get: () => (text ??= withView(db, row.id, (view) => view.text())),
  })
  return row
}

export function withMoved(base: Pair, database?: WorkspaceIntelligenceDatabase): Pair {
  const found = () => profileDatabase(database)
  /** For what is only asked about a moved chat, where there is a database. */
  const raw = () => found()!
  const mark = (subChatId: string): { db: Database.Database; mark: MovedMark } | null => {
    const db = found()
    const there = movedMark(db, subChatId)
    return there ? { db: db!, mark: there } : null
  }
  /** Walks a moved transcript from the newest message; undefined too when nothing answered. */
  const newest = <T>(db: Database.Database, subChatId: string, pick: Picker<T>): T | undefined =>
    withView(db, subChatId, (view) => {
      let index = movedMark(db, subChatId)!.count
      for (const json of view.newestFirst()) {
        const found = pick(JSON.parse(json), --index)
        if (found !== undefined) return found
      }
      return undefined
    })
  const text = (db: Database.Database, subChatId: string) => withView(db, subChatId, (view) => view.text())
  const revisionOf = (subChatId: string) => base.sync.revision(subChatId)!
  const headOf = (head: TranscriptHead, subChatId: string): TranscriptHead => {
    const there = movedMark(found(), subChatId)
    return there ? { revision: head.revision, bytes: there.bytes } : head
  }

  /** A write goes where the chat is. Its mark is read under the write lock, so that no other process moves the chat between. */
  const write = <T>(subChatId: string, there: (db: Database.Database) => T, here: () => T): T => {
    const db = found()
    if (!movedTables(db)) {
      try {
        const result = here()
        noteWritten(subChatId)
        return result
      } catch (error) {
        // Another process moved the chat between the look and the write; nothing of that write remains.
        if (!String((error as Error)?.message).includes(MOVED_REFUSAL) || !movedTables(db)) throw error
      }
    }
    return db!.transaction(() => {
      if (movedMark(db, subChatId)) return there(db!)
      noteWritten(subChatId)
      return here()
    }).immediate()
  }

  const sync: TranscriptSync = {
    ...base.sync,
    append: (input) => write(input.subChatId, (db) => appendMoved(db, input), () => base.sync.append(input)),
    replaceCas: (input) => write(input.subChatId, (db) => replaceMoved(db, input), () => base.sync.replaceCas(input)),
    read: (id) => {
      const moved = mark(id)
      return moved ? { messages: JSON.parse(text(moved.db, id)) as unknown[], revision: revisionOf(id) } : base.sync.read(id)
    },
    stored: (id) => {
      const moved = mark(id)
      return moved ? { messages: text(moved.db, id), revision: revisionOf(id) } : base.sync.stored(id)
    },
    text: (id) => {
      const moved = mark(id)
      return moved ? text(moved.db, id) : base.sync.text(id)
    },
    head: (id) => {
      const head = base.sync.head(id)
      return head && headOf(head, id)
    },
    heads: (ids) => {
      const heads = base.sync.heads(ids)
      const db = found()
      if (!movedTables(db)) return heads
      return heads.map((head) => {
        const there = movedMark(db, head.id)
        return there ? { ...head, bytes: there.bytes } : head
      })
    },
    lastStored: (id, withMessages) => {
      const moved = withMessages ? mark(id) : null
      if (!moved) return base.sync.lastStored(id, withMessages)
      const last = withView(moved.db, id, (view) => {
        const found: string[] = []
        for (const json of view.newestFirst()) if (found.push(json) === 3) break
        return found
      })
      return { id, last: last[0] ?? null, prev: last[1] ?? null, prev2: last[2] ?? null } satisfies LastStored
    },
    tail: (id, count, keep) => {
      const moved = mark(id)
      if (!moved) return base.sync.tail(id, count, keep)
      const found: unknown[] = []
      if (count > 0) newest(moved.db, id, (message) => {
        if (!keep || keep(message)) found.push(message)
        return found.length === count ? true : undefined
      })
      return found.reverse()
    },
    findLast: <T>(id: string, pick: Picker<T>) => {
      const moved = mark(id)
      return moved ? newest(moved.db, id, pick) : base.sync.findLast(id, pick)
    },
    findFirst: (id, match) => {
      const moved = mark(id)
      if (!moved) return base.sync.findFirst(id, match)
      return withView(moved.db, id, (view) => {
        for (const json of view.oldestFirst()) {
          const message = JSON.parse(json) as unknown
          if (match(message)) return message
        }
        return undefined
      })
    },
    isEmpty: (id) => {
      const moved = mark(id)
      return moved ? moved.mark.count === 0 : base.sync.isEmpty(id)
    },
    modelNamed: (id, provider, db) => {
      if (!mark(id)) return base.sync.modelNamed(id, provider, db)
      const model = withView(raw(), id, (view) => view.modelNamed(provider))
      return typeof model === "string" && model ? model : null
    },
    row: (id) => filled(found(), base.sync.row(id)),
    rowInChat: (id, chatId) => filled(found(), base.sync.rowInChat(id, chatId)),
    latestRowOfChat: (chatId) => filled(found(), base.sync.latestRowOfChat(chatId)),
    rowsOfChat: (chatId, order) => base.sync.rowsOfChat(chatId, order).map((row) => filled(found(), row)!),
  }

  // A read sees one state of agents.db: the mark, the revision and the waiting writes of the same moment. Else a list
  // read before another process's write could come with its newer revision, and replace over it.
  const snapshot = <A extends unknown[], R>(read: (...args: A) => R) => (...args: A): R => {
    const db = found()
    return movedTables(db) ? db.transaction(() => read(...args))() : read(...args)
  }
  for (const name of ["read", "stored", "text", "head", "heads", "lastStored", "tail", "findLast", "findFirst", "isEmpty", "modelNamed", "row", "rowInChat", "latestRowOfChat", "rowsOfChat"] as const) {
    ;(sync as unknown as Record<string, unknown>)[name] = snapshot(sync[name] as (...args: unknown[]) => unknown)
  }

  const store: TranscriptStore = {
    ...base.store,
    append: async (input) => sync.append(input),
    replaceCas: async (input) => sync.replaceCas(input),
    read: async (id) => sync.read(id),
    stored: async (id) => {
      const db = found()
      if (!db || !movedMark(db, id)) return base.store.stored(id)
      if (!transcriptsLink(db)) return sync.stored(id)
      const revision = revisionOf(id)
      const { body } = await ask(db, id, "transcripts.export", { id })
      return { messages: body!.toString("utf8"), revision }
    },
    text: async (id) => (await store.stored(id))?.messages,
    head: async (id) => sync.head(id),
    heads: async (ids) => sync.heads(ids),
    lastStored: async (id, withMessages) => sync.lastStored(id, withMessages),
    tail: async (id, count, keep) => sync.tail(id, count, keep),
    findLast: async (id, pick) => sync.findLast(id, pick),
    findFirst: async (id, match) => sync.findFirst(id, match),
    isEmpty: async (id) => sync.isEmpty(id),
    modelNamed: async (id, provider) => sync.modelNamed(id, provider),
    row: async (id) => sync.row(id),
    rowInChat: async (id, chatId) => sync.rowInChat(id, chatId),
    latestRowOfChat: async (chatId) => sync.latestRowOfChat(chatId),
    rowsOfChat: async (chatId, order) => sync.rowsOfChat(chatId, order),

    page: async (id, query) => {
      if (!mark(id)) {
        const page = await base.store.page(id, query)
        // Moved while this read waited its turn: what it read is the placeholder.
        if (!mark(id)) return page
      }
      const { value, body } = await ask(raw(), id, "transcripts.page", { id, ...query })
      return value.found ? JSON.parse(body!.toString("utf8")) : null
    },
    part: async (id, query) => {
      if (!mark(id)) {
        const part = await base.store.part(id, query)
        if (!mark(id)) return part
      }
      const { value, body } = await ask(raw(), id, "transcripts.part", { id, ...query })
      return value.found ? JSON.parse(body!.toString("utf8")) : null
    },
    derive: async <T>(cache: TranscriptCache<T>, heads: readonly SubChatHead[]) => {
      const db = found()
      const before = movedOf(db, heads.map((head) => head.id))
      const values = await base.store.derive(cache, heads.filter((head) => !before.has(head.id)))
      // Those that moved meanwhile too.
      const moved = movedOf(db, heads.map((head) => head.id))
      if (moved.size) {
        for (const [id, value] of await deriveMoved(db!, cache, heads.filter((head) => moved.has(head.id)))) values.set(id, value)
      }
      return values
    },
  }

  return { store, sync }
}

export interface ChatStats {
  messageCount: number
  userMessageCount: number
  assistantMessageCount: number
  toolCalls: number
  toolUsage: Array<[string, number]>
  totalInputTokens: number
  totalOutputTokens: number
}

/** The counts of the moved sub-chats among \`ids\`, so that nobody parses their transcripts for them; null when none moved. */
export async function movedChatStats(ids: Ids): Promise<{ moved: Set<string>; stats: ChatStats } | null> {
  const db = profileDatabase()
  const moved = movedOf(db, ids)
  if (moved.size === 0) return null
  const link = linkOf(db!)
  await Promise.all([...moved].map((id) => link.flushed(id)))
  const { value } = await link.call("transcripts.chatStats", { ids: [...moved] })
  return { moved, stats: value as ChatStats }
}
