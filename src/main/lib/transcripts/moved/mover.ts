/**
 * Moving transcripts, one chat at a time, and the way back.
 *
 * `gora-core` reads the row from agents.db itself and writes its copy to the disk, verified by hash against the row.
 * Only then, in one transaction of agents.db and only if the row did not change meanwhile, the chat is marked and the
 * row emptied. Anything that stops it before that leaves the chat where it was, and the copy is removed: it is noted as
 * a `drop` before it is made, and the mark takes the note back.
 */
import { existsSync } from "node:fs"
import { emptied, ensureMovedTables, movedMark, movedTables, replicaPath } from "./mark"
import { closeReplicas, replica, withView } from "./replica"
import { IMPORT_TIMEOUT_MS, type TranscriptsLink } from "./sidecar"

/** Chats looked up per pass; a chat that could not be moved is tried again after this. */
const BATCH = 50
const RETRY_MS = 60 * 60_000
/** A chat written during its copy is being used: not copied again at its very next write. */
const BUSY_RETRY_MS = 60_000

export type MoveResult = "moved" | "checked" | "changed" | "unreadable" | "gone"

/** Moves under way: a second copy of one chat would replace the first one's under its mark. */
const moving = new Map<string, Promise<MoveResult>>()

/** `dryRun`: copy and verify only (switch `shadow`); the chat stays where it is. */
export function moveTranscript(link: TranscriptsLink, subChatId: string, dryRun = false): Promise<MoveResult> {
  let move = moving.get(subChatId)
  if (!move) {
    move = copyAndMark(link, subChatId, dryRun).finally(() => moving.delete(subChatId))
    moving.set(subChatId, move)
  }
  return move
}

async function copyAndMark(link: TranscriptsLink, subChatId: string, dryRun: boolean): Promise<MoveResult> {
  const db = link.db
  ensureMovedTables(db)
  const marked = () => db.prepare("SELECT 1 FROM transcript_moved WHERE sub_chat_id = ?").get(subChatId) !== undefined
  if (marked()) return "moved"
  // A delete left over from an earlier life of this id must not reach the new copy.
  db.prepare("DELETE FROM transcript_ops WHERE sub_chat_id = ? AND kind NOT IN ('append', 'replace')").run(subChatId)
  await link.settled(subChatId)
  const note = db.prepare("INSERT INTO transcript_ops (sub_chat_id, revision, kind, payload, at) VALUES (?, 0, 'drop', '', ?)").run(subChatId, Date.now()).lastInsertRowid
  const forget = () => db.prepare("DELETE FROM transcript_ops WHERE seq = ?").run(note)
  let kept = false
  link.copying.add(subChatId)
  try {
    const { value } = await link.call("transcripts.import", { id: subChatId, agents: db.name }, undefined, IMPORT_TIMEOUT_MS)
    if (!value.found) return "gone"
    if (!value.readable) return "unreadable"
    if (dryRun) return "checked"
    kept = db.transaction(() => {
      if (marked()) return true
      // Taken by another process meanwhile: the copy may be gone.
      if (!db.prepare("SELECT 1 FROM transcript_ops WHERE seq = ? AND kind = 'drop'").get(note)) return false
      const row = db.prepare("SELECT message_revision AS revision, octet_length(messages) AS octets FROM sub_chats WHERE id = ?").get(subChatId) as
        | { revision: number; octets: number }
        | undefined
      if (!row || row.revision !== value.revision || row.octets !== value.octets) return false
      db.prepare("INSERT INTO transcript_moved (sub_chat_id, count, bytes) VALUES (?, ?, ?)").run(subChatId, value.count, value.bytes)
      db.prepare("UPDATE sub_chats SET messages = ? WHERE id = ?").run(emptied(value.count), subChatId)
      forget()
      return true
    }).immediate()
    return kept ? "moved" : "changed"
  } finally {
    link.copying.delete(subChatId)
    if (!kept && db.open && !marked()) {
      // Due now; at once when the process answers, else the pump delivers it.
      db.prepare("UPDATE transcript_ops SET at = 0 WHERE seq = ?").run(note)
      try {
        await link.call("transcripts.apply", { id: subChatId, revision: 0, kind: "delete" })
        forget()
      } catch {
        link.kick()
      }
    } else if (db.open) forget()
  }
}

export interface MoverOptions {
  link: TranscriptsLink
  mode: () => "off" | "shadow" | "on"
  log?: (line: string) => void
  /** Waits between two moves at least this long. */
  pauseMs?: number
  /** How late the event loop is now; a late one pauses the moving. */
  lagMs?: () => Promise<number>
}

const eventLoopLag = () => new Promise<number>((resolve) => {
  const began = Date.now()
  setTimeout(() => resolve(Date.now() - began - 50), 50).unref?.()
})

const BUSY_LAG_MS = 50
const BUSY_PAUSE_MS = 5_000
const IDLE_PAUSE_MS = 60_000

export class TranscriptMover {
  private readonly written = new Set<string>()
  private queue: string[] = []
  private readonly left = new Map<string, number>()
  /** Looked at in shadow: not again in shadow, moved like any other once the switch is `on`. */
  private readonly checked = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private moving: Promise<unknown> | null = null
  private stopped = false

  constructor(private readonly options: MoverOptions) {
    this.later(options.pauseMs ?? BUSY_PAUSE_MS)
  }

  private log(line: string): void {
    (this.options.log ?? ((text: string) => console.log(`[transcripts] ${text}`)))(line)
  }

  /** A chat written while still in the profile database goes first. */
  note(subChatId: string): void {
    if (this.options.mode() === "on") this.written.add(subChatId)
  }

  private later(ms: number): void {
    if (this.stopped) return
    this.timer = setTimeout(() => void this.tick(), ms)
    this.timer.unref?.()
  }

  private next(mode: "shadow" | "on"): string | undefined {
    const now = Date.now()
    const due = (id: string) => (this.left.get(id) ?? 0) <= now && !(mode === "shadow" && this.checked.has(id))
    for (const id of this.written) {
      this.written.delete(id)
      if (due(id)) return id
    }
    if (!this.queue.length) {
      const db = this.options.link.db
      const notMoved = movedTables(db) ? "AND NOT EXISTS (SELECT 1 FROM transcript_moved m WHERE m.sub_chat_id = s.id)" : ""
      // Smallest first; a chat with a turn running and an empty one wait for their next write.
      const rows = db.prepare(
        `SELECT s.id FROM sub_chats s WHERE s.stream_id IS NULL AND octet_length(s.messages) > 2 ${notMoved}
           AND s.id NOT IN (SELECT value FROM json_each(?))
          ORDER BY octet_length(s.messages) LIMIT ${BATCH}`,
      ).all(JSON.stringify([...new Set([...this.left.keys(), ...this.checked])].filter((id) => !due(id)))) as Array<{ id: string }>
      this.queue = rows.map((row) => row.id)
    }
    return this.queue.shift()
  }

  /** Move one chat if there is one to move; says how it went. */
  async step(): Promise<MoveResult | "idle" | "off"> {
    const mode = this.options.mode()
    if (mode === "off") return "off"
    ensureMovedTables(this.options.link.db)
    const id = this.next(mode)
    if (!id) return "idle"
    const began = Date.now()
    try {
      const result = await moveTranscript(this.options.link, id, mode === "shadow")
      // What cannot be moved now is tried later.
      if (result === "checked") this.checked.add(id)
      else if (result === "unreadable") this.left.set(id, Date.now() + RETRY_MS)
      else if (result === "changed") this.left.set(id, Date.now() + BUSY_RETRY_MS)
      this.log(`${result} ${id.slice(-8)} in ${Date.now() - began} ms`)
      return result
    } catch (error) {
      this.left.set(id, Date.now() + RETRY_MS)
      this.log(`could not move ${id.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`)
      return "changed"
    }
  }

  private async tick(): Promise<void> {
    let pause = this.options.pauseMs ?? 250
    try {
      if (this.options.mode() === "off") pause = BUSY_PAUSE_MS
      else if ((await (this.options.lagMs ?? eventLoopLag)()) > BUSY_LAG_MS) pause = BUSY_PAUSE_MS
      else if (this.options.link.db.open) {
        const began = Date.now()
        this.moving = this.step()
        const result = await this.moving
        // The disk gets at least as long to itself as the move took it.
        pause = result === "idle" ? IDLE_PAUSE_MS : Math.max(pause, 2 * (Date.now() - began))
      }
    } catch (error) {
      this.log(`the mover failed: ${error instanceof Error ? error.message : String(error)}`)
      pause = IDLE_PAUSE_MS
    }
    this.later(pause)
  }

  async stop(waitMs = 5_000): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    await Promise.race([this.moving?.catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, waitMs).unref?.())])
  }
}

/**
 * The way back: moved transcripts are written into their rows again, one chat per turn of the event loop. It reads the
 * copy itself and needs no `gora-core`. With the switch still `on` the mover would take them again.
 */
export async function restoreTranscripts(link: TranscriptsLink, subChatId?: string): Promise<{ restored: number; failed: string[] }> {
  const db = link.db
  let restored = 0
  const failed: string[] = []
  if (!movedTables(db)) return { restored, failed }
  await Promise.all([...moving.values()].map((move) => move.catch(() => undefined)))
  const rows = (subChatId === undefined
    ? db.prepare("SELECT sub_chat_id AS id FROM transcript_moved").all()
    : db.prepare("SELECT sub_chat_id AS id FROM transcript_moved WHERE sub_chat_id = ?").all(subChatId)) as Array<{ id: string }>
  for (const { id } of rows) {
    try {
      db.transaction(() => {
        const mark = db.prepare("SELECT count FROM transcript_moved WHERE sub_chat_id = ?").get(id) as { count: number } | undefined
        if (!mark) return
        const messages = withView(db, id, (view) => view.all())
        // A copy that lost messages is not put in the place of the mark that knows of them.
        if (messages.length !== mark.count) throw new Error(`${messages.length} messages where ${mark.count} are expected`)
        db.prepare("DELETE FROM transcript_moved WHERE sub_chat_id = ?").run(id)
        db.prepare("UPDATE sub_chats SET messages = ? WHERE id = ?").run(`[${messages.join(",")}]`, id)
        db.prepare("DELETE FROM transcript_ops WHERE sub_chat_id = ?").run(id)
        db.prepare("INSERT INTO transcript_ops (sub_chat_id, revision, kind, payload, at) VALUES (?, 0, 'delete', '', ?)").run(id, Date.now())
        restored += 1
      }).immediate()
    } catch (error) {
      console.warn(`[transcripts] could not restore ${id.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`)
      failed.push(id)
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return { restored, failed }
}

/**
 * After a backup was restored, or a crash: where the copy is at or ahead of agents.db, the revision, the count and the
 * size are the copy's (the revision never goes back). A copy nothing marks is noted to be removed, unless it holds newer
 * writes than the row.
 */
export function reconcileMoved(link: TranscriptsLink): void {
  const db = link.db
  if (!movedTables(db)) return
  ensureMovedTables(db)
  if (!db.prepare("SELECT 1 FROM transcript_moved LIMIT 1").get() && !existsSync(replicaPath(db))) return
  closeReplicas()
  const copies = replica(db).prepare("SELECT id, revision, count, raw_sum FROM chats").all() as Array<{ id: string; revision: number; count: number; raw_sum: number }>
  const revision = db.prepare("SELECT message_revision AS revision FROM sub_chats WHERE id = ?")
  const pending = db.prepare("SELECT 1 FROM transcript_ops WHERE sub_chat_id = ?")
  for (const copy of copies) {
    db.transaction(() => {
      const row = revision.get(copy.id) as { revision: number } | undefined
      if (!movedMark(db, copy.id)) {
        if ((!row || copy.revision <= row.revision) && !pending.get(copy.id)) {
          db.prepare("INSERT INTO transcript_ops (sub_chat_id, revision, kind, payload, at) VALUES (?, 0, 'drop', '', 0)").run(copy.id)
        }
        return
      }
      if (!row || copy.revision < row.revision) return
      const bytes = copy.count === 0 ? 2 : copy.raw_sum + copy.count + 1
      // The mark first: the row is checked against its count.
      db.prepare("UPDATE transcript_moved SET count = ?, bytes = ? WHERE sub_chat_id = ?").run(copy.count, bytes, copy.id)
      db.prepare("UPDATE sub_chats SET message_revision = ?, messages = ? WHERE id = ?").run(copy.revision, emptied(copy.count), copy.id)
    }).immediate()
  }
}
