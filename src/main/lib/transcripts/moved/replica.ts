/**
 * The synchronous reads of a moved chat: `transcripts.db` opened read-only (`gora-core` is its one writer) plus the
 * writes still waiting in `transcript_ops`. Messages come as their stored JSON, one at a time, so that a tail or a
 * newest match never touches the rest. Pages, parts and totals are asked of `gora-core` instead (store.ts).
 */
import Database from "better-sqlite3"
import { statSync } from "node:fs"
import { messageId } from "../../workspace-intelligence/sub-chat-messages"
import { replicaPath } from "./mark"

const opened = new Map<string, { db: Database.Database; ino: number }>()

export function replica(agents: Database.Database): Database.Database {
  const path = replicaPath(agents)
  const file = statSync(path, { throwIfNoEntry: false })
  let held = opened.get(path)
  // A file put in its place (a restored backup) is read, not the one that is gone.
  if (held && (!file || held.ino !== file.ino)) {
    held.db.close()
    opened.delete(path)
    held = undefined
  }
  if (!held) {
    if (!file?.size) throw new Error(`${path} is missing while chats are moved into it: restore it from the backup`)
    const db = new Database(path, { readonly: true, fileMustExist: true })
    db.pragma("busy_timeout = 5000")
    opened.set(path, (held = { db, ino: file.ino }))
  }
  return held.db
}

export function closeReplicas(): void {
  for (const { db } of opened.values()) db.close()
  opened.clear()
}

interface Op {
  revision: number
  kind: string
  payload: string
}

const escaped = (id: string): string => JSON.stringify(id).slice(1, -1)

/** `read` sees one state of the copy, however `gora-core` writes to it meanwhile. */
export function withView<T>(agents: Database.Database, subChatId: string, read: (view: TranscriptView) => T): T {
  return replica(agents).transaction(() => read(new TranscriptView(agents, subChatId)))()
}

class TranscriptView {
  /** Writes the copy does not have yet, oldest first. */
  private readonly ops: Op[]
  private readonly copy: Database.Database

  constructor(agents: Database.Database, readonly subChatId: string) {
    // Ops first: one delivered between the two reads is then skipped by its revision, never missed.
    const waiting = agents
      .prepare("SELECT revision, kind, payload FROM transcript_ops WHERE sub_chat_id = ? AND kind IN ('append', 'replace') ORDER BY seq")
      .all(subChatId) as Op[]
    this.copy = replica(agents)
    const head = this.copy.prepare("SELECT revision FROM chats WHERE id = ?").get(subChatId) as { revision: number } | undefined
    // Never an empty answer for a transcript that should be there.
    if (!head) throw new Error(`The moved transcript of ${subChatId} is not in ${replicaPath(agents)}`)
    this.ops = waiting.filter((op) => op.revision > head.revision)
  }

  private *baseRaws(newestFirst: boolean): Generator<string> {
    const rows = this.copy
      .prepare(`SELECT b.raw FROM msg m JOIN body b ON b.id = m.id WHERE m.chat = ? ORDER BY m.ord ${newestFirst ? "DESC" : "ASC"}`)
      .pluck()
      .iterate(this.subChatId) as Iterable<string>
    yield* rows
  }

  private inBase(message: unknown, raw: string): boolean {
    const id = messageId(message)
    return id !== null
      ? this.copy.prepare("SELECT 1 FROM msg WHERE chat = ? AND mid = ?").get(this.subChatId, escaped(id)) !== undefined
      : this.copy.prepare("SELECT 1 FROM msg m JOIN body b ON b.id = m.id WHERE m.chat = ? AND m.mid IS NULL AND b.raw = ?").get(this.subChatId, raw) !== undefined
  }

  /** The messages among `messages` that are not there (by id, else by their JSON), as their JSON. */
  additions(messages: readonly unknown[]): string[] {
    const identity = (message: unknown, raw: string) => messageId(message) !== null ? `i${messageId(message)}` : `j${raw}`
    const replaced = this.replaced()
    const seen = new Set<string>()
    for (const raw of replaced ?? []) {
      const message = JSON.parse(raw) as unknown
      seen.add(identity(message, raw))
    }
    if (!replaced) {
      for (const raw of this.appended()) seen.add(identity(JSON.parse(raw), raw))
    }
    const added: string[] = []
    for (const message of messages) {
      const raw = JSON.stringify(message)
      const key = identity(message, raw)
      if (seen.has(key) || (!replaced && this.inBase(message, raw))) continue
      seen.add(key)
      added.push(raw)
    }
    return added
  }

  /** What the waiting appends add to the copy. */
  private appended(): string[] {
    const added: string[] = []
    const seen = new Set<string>()
    for (const op of this.ops) {
      for (const message of JSON.parse(op.payload) as unknown[]) {
        const raw = JSON.stringify(message)
        const key = messageId(message) !== null ? `i${messageId(message)}` : `j${raw}`
        if (seen.has(key) || this.inBase(message, raw)) continue
        seen.add(key)
        added.push(raw)
      }
    }
    return added
  }

  /** The whole list when a replacement is waiting, else null. */
  private replaced(): string[] | null {
    if (!this.ops.some((op) => op.kind === "replace")) return null
    let list = [...this.baseRaws(false)]
    const seen = (raw: string) => {
      const id = messageId(JSON.parse(raw))
      return id !== null ? `i${id}` : `j${raw}`
    }
    let keys: Set<string> | null = null
    for (const op of this.ops) {
      const items = JSON.parse(op.payload) as unknown[]
      if (op.kind === "replace") {
        list = items.map((item) => (typeof item === "number" ? list[item]! : JSON.stringify((item as { m: unknown }).m)))
        keys = null
        continue
      }
      keys ??= new Set(list.map(seen))
      for (const message of items) {
        const raw = JSON.stringify(message)
        const key = seen(raw)
        if (keys.has(key)) continue
        keys.add(key)
        list.push(raw)
      }
    }
    return list
  }

  *newestFirst(): Generator<string> {
    const replaced = this.ops.length ? this.replaced() : null
    if (replaced) {
      for (let index = replaced.length - 1; index >= 0; index--) yield replaced[index]!
      return
    }
    const added = this.ops.length ? this.appended() : []
    for (let index = added.length - 1; index >= 0; index--) yield added[index]!
    yield* this.baseRaws(true)
  }

  *oldestFirst(): Generator<string> {
    const replaced = this.ops.length ? this.replaced() : null
    if (replaced) {
      yield* replaced
      return
    }
    const added = this.ops.length ? this.appended() : []
    yield* this.baseRaws(false)
    yield* added
  }

  all(): string[] {
    return [...this.oldestFirst()]
  }

  /** `metadata.model` of the newest user message of `provider`, without walking a transcript that has none. */
  modelNamed(provider: string): unknown {
    if (!this.ops.length) {
      const row = this.copy.prepare(
        `SELECT json_extract(b.raw, '$.metadata.model') AS model FROM msg m JOIN body b ON b.id = m.id
          WHERE m.chat = ? AND m.provider = ? AND json_extract(b.raw, '$.role') = 'user' ORDER BY m.ord DESC LIMIT 1`,
      ).get(this.subChatId, escaped(provider)) as { model: unknown } | undefined
      return row?.model
    }
    for (const json of this.newestFirst()) {
      const message = JSON.parse(json) as { role?: unknown; metadata?: { provider?: unknown; model?: unknown } } | null
      if (message?.role === "user" && message.metadata?.provider === provider) return message.metadata.model
    }
    return undefined
  }

  /** The whole transcript as `JSON.stringify` writes it. */
  text(): string {
    if (this.ops.length) return `[${this.all().join(",")}]`
    // Joined by SQLite: one string is made for the whole list, not one for every message first.
    const joined = this.copy
      .prepare(`SELECT group_concat(raw, ',') FROM (SELECT b.raw AS raw FROM msg m JOIN body b ON b.id = m.id WHERE m.chat = ? ORDER BY m.ord)`)
      .pluck()
      .get(this.subChatId) as string | null
    return `[${joined ?? ""}]`
  }
}
