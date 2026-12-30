/**
 * The running link to the `transcripts.*` methods of `gora-core` for one profile database: delivers the waiting writes
 * in order, and lets a read wait for the writes before it. A write stays in `transcript_ops` until it is answered, and
 * one sent twice is applied once (by its revision), so a process or a server that dies loses and doubles nothing.
 */
import type Database from "better-sqlite3"
import { existsSync } from "node:fs"
import { nativeCore } from "../../native"
import { watched } from "../../native/heartbeat"
import { patientCall } from "../../native/patient"
import { TranscriptBusyError } from "../../transcript-slice"
import { ensureMovedTables, replicaPath } from "./mark"

export interface TranscriptsClient {
  call(method: string, params: unknown, body?: Buffer, timeoutMs?: number): Promise<{ value: any; body?: Buffer }>
}

export const sidecarClient: TranscriptsClient = {
  // watched: a write or a copy may take minutes, and a hung process must not hold it (and every later write) that long
  call: (method, params, body, timeoutMs) =>
    watched(nativeCore(), () => patientCall(method, params, { body, timeoutMs, waitMs: method === "transcripts.apply" ? 0 : 30_000 })),
}

/** A deleted chat's copy stays this long: a backup takes agents.db first and `transcripts.db` after it. */
export const DELETE_AFTER_MS = 30 * 60_000
export const IMPORT_TIMEOUT_MS = 10 * 60_000
/** A `drop` whose maker says nothing for this long is delivered: the copy was being made no longer. */
const DROP_AFTER_MS = IMPORT_TIMEOUT_MS + 60_000
/** Writes applied before one `fsync` of `transcripts.db` lets them leave agents.db. */
const SYNC_EVERY = 64
/** Writes of another process of this profile are looked for this often. */
const LOOK_MS = 2_000
/** Opening the file makes `gora-core` remove what a killed one left in it, also when nothing else is asked of it. */
const OPEN_EVERY_MS = 60_000
const APPLY_TIMEOUT_MS = 10 * 60_000
const READ_TIMEOUT_MS = 60_000
const FLUSH_MS = 30_000

interface Op {
  seq: number
  subChatId: string
  revision: number
  kind: string
  payload: string
  at: number
}

export interface TranscriptsLinkOptions {
  db: Database.Database
  client?: TranscriptsClient
  log?: (line: string) => void
  /** How long a read waits for the writes before it. */
  flushMs?: number
}

export class TranscriptsLink {
  private readonly client: TranscriptsClient
  private readonly log: (line: string) => void
  private opening: Promise<unknown> | null = null
  private pumping: Promise<void> | null = null
  /** Kicked while the pump was running, maybe after its last look. */
  private kicked = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly failing = new Map<string, { times: number; until: number }>()
  private sending: { subChatId: string; done: Promise<unknown> } | null = null
  private waiters: Array<{ subChatId: string; upTo: number; resolve: () => void }> = []
  /** Chats being copied by this process: their `drop` waits. */
  readonly copying = new Set<string>()
  /** In `transcripts.db`, not yet known to be on its disk. */
  private readonly delivered = new Set<number>()
  private stopped = false
  private openedAt = 0

  constructor(private readonly options: TranscriptsLinkOptions) {
    this.client = options.client ?? sidecarClient
    this.log = options.log ?? ((line) => console.warn(`[transcripts] ${line}`))
    ensureMovedTables(options.db)
    this.later(0)
  }

  get db(): Database.Database {
    return this.options.db
  }

  /** A call of `gora-core` with `transcripts.db` open; after a restart of the process it is opened again. */
  async call(method: string, params: unknown, body?: Buffer, timeoutMs = READ_TIMEOUT_MS): Promise<{ value: any; body?: Buffer }> {
    for (let lost: unknown; ; ) {
      this.opening ??= this.client.call("transcripts.open", { path: replicaPath(this.db), agents: this.db.name }).catch((error) => {
        this.opening = null
        throw error
      })
      await this.opening
      // A write and its sync are not repeated here: the pump sends again, in its order.
      if (lost && (method === "transcripts.apply" || method === "transcripts.sync")) throw lost
      try {
        return await this.client.call(method, params, body, timeoutMs)
      } catch (error) {
        if (lost || (error as { code?: string }).code !== "TRANSCRIPTS_NOT_OPEN") throw error
        lost = error
        this.opening = null
        // It may be another file that is opened now: what was applied and not synced is sent again.
        this.delivered.clear()
      }
    }
  }

  private later(ms: number): void {
    if (this.stopped || this.pumping) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.pump(), ms)
    this.timer.unref?.()
  }

  kick(): void {
    this.kicked = true
    this.later(0)
  }

  /**
   * Only from the pump, with nothing waiting for a sync: a file replaced under `gora-core` is opened anew here, and what
   * went into the old one must not then be taken for synced.
   */
  private async reopen(): Promise<void> {
    if (this.delivered.size || Date.now() - this.openedAt < OPEN_EVERY_MS) return
    this.openedAt = Date.now()
    const path = replicaPath(this.db)
    if (existsSync(path)) await this.client.call("transcripts.open", { path, agents: this.db.name }).catch(() => undefined)
  }

  /** Writes first: nobody waits for a removal, and many may become due at once. */
  private next(): Op | undefined {
    const now = Date.now()
    const held = [...this.failing].filter(([, f]) => f.until > now).map(([id]) => id)
    return this.db
      .prepare(
        `SELECT seq, sub_chat_id AS subChatId, revision, kind, payload, at FROM transcript_ops WHERE seq =
         (SELECT seq FROM transcript_ops
          WHERE (kind NOT IN ('delete', 'drop') OR (kind = 'delete' AND at <= ?)
                 OR (kind = 'drop' AND at <= ? AND sub_chat_id NOT IN (SELECT value FROM json_each(?))))
            AND sub_chat_id NOT IN (SELECT value FROM json_each(?)) AND seq NOT IN (SELECT value FROM json_each(?))
          ORDER BY kind IN ('delete', 'drop', 'dropping'), seq LIMIT 1)`,
      )
      .get(now - DELETE_AFTER_MS, now - DROP_AFTER_MS, JSON.stringify([...this.copying]), JSON.stringify(held), JSON.stringify([...this.delivered])) as Op | undefined
  }

  /**
   * A `drop` is taken before it is sent: the mark is made only while it is still a `drop`, so the copy of a marked chat
   * is never removed. False when the chat was marked after all.
   */
  private claim(op: Op): boolean {
    return this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM transcript_moved WHERE sub_chat_id = ?").get(op.subChatId)) {
        this.db.prepare("DELETE FROM transcript_ops WHERE seq = ?").run(op.seq)
        return false
      }
      this.db.prepare("UPDATE transcript_ops SET kind = 'dropping' WHERE seq = ?").run(op.seq)
      return true
    }).immediate()
  }

  /**
   * The order that keeps an acknowledged message through a power cut: first `transcripts.db` is on its disk, only then
   * does the write leave agents.db. What was not confirmed is sent again, and applied once.
   */
  private async settle(): Promise<void> {
    if (!this.delivered.size) return
    const seqs = [...this.delivered]
    try {
      await this.call("transcripts.sync", {}, undefined, APPLY_TIMEOUT_MS)
      // Not those a read let go of meanwhile: it found the file replaced.
      const synced = seqs.filter((seq) => this.delivered.has(seq))
      if (this.db.open) this.db.prepare("DELETE FROM transcript_ops WHERE seq IN (SELECT value FROM json_each(?))").run(JSON.stringify(synced))
    } finally {
      this.delivered.clear()
    }
  }

  /** Deliver everything that is due. */
  pump(): Promise<void> {
    this.pumping ??= (async () => {
      while (!this.stopped && this.db.open) {
        const op = this.next()
        if (!op || this.delivered.size >= SYNC_EVERY) {
          await this.settle()
          // looked again: the sync takes a while, and a write made meanwhile must not sit out the timer
          this.kicked = false
          if (!op && !this.next()) {
            await this.reopen()
            if (!this.next()) break
          }
          continue
        }
        if (op.kind === "drop" && !this.claim(op)) continue
        try {
          const sent = this.call(
            "transcripts.apply",
            { id: op.subChatId, revision: op.revision, kind: op.kind === "drop" || op.kind === "dropping" ? "delete" : op.kind, now: op.at },
            Buffer.from(op.payload, "utf8"),
            APPLY_TIMEOUT_MS,
          )
          this.sending = { subChatId: op.subChatId, done: sent.catch(() => undefined) }
          await sent
          if (!this.db.open) break
          this.delivered.add(op.seq)
          this.failing.delete(op.subChatId)
          this.wake()
        } catch (error) {
          const times = (this.failing.get(op.subChatId)?.times ?? 0) + 1
          this.failing.set(op.subChatId, { times, until: Date.now() + Math.min(30_000, 100 * 2 ** Math.min(times, 9)) })
          if (times === 1 || times % 20 === 0) {
            this.log(`a write of ${op.subChatId.slice(-8)} waits for gora-core (try ${times}): ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    })().catch((error) => {
      // agents.db or the fsync: the writes stay where they are and are looked at again, after the pause.
      this.kicked = false
      if (this.db.open) this.log(`the waiting writes could not be delivered: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => {
      this.pumping = null
      const retry = [...this.failing.values()].map((f) => f.until - Date.now())
      this.later(this.kicked ? 0 : Math.max(10, Math.min(LOOK_MS, ...retry)))
    })
    return this.pumping
  }

  /** Resolves when no write of this chat is on its way to `gora-core`. */
  async settled(subChatId: string): Promise<void> {
    if (this.sending?.subChatId === subChatId) await this.sending.done
  }

  /** The newest write a reader still has to wait for: one that `transcripts.db` has not applied. */
  private pendingUpTo(subChatId: string): number | null {
    return (this.db
      .prepare("SELECT MAX(seq) AS seq FROM transcript_ops WHERE sub_chat_id = ? AND kind IN ('append', 'replace') AND seq NOT IN (SELECT value FROM json_each(?))")
      .get(subChatId, JSON.stringify([...this.delivered])) as { seq: number | null }).seq
  }

  private wake(): void {
    this.waiters = this.waiters.filter((waiter) => {
      const left = this.db
        .prepare("SELECT 1 FROM transcript_ops WHERE sub_chat_id = ? AND seq <= ? AND kind IN ('append', 'replace') AND seq NOT IN (SELECT value FROM json_each(?))")
        .get(waiter.subChatId, waiter.upTo, JSON.stringify([...this.delivered]))
      if (left) return true
      waiter.resolve()
      return false
    })
  }

  /** Resolves once the writes made so far to this chat are in `transcripts.db`. */
  flushed(subChatId: string, waitMs = this.options.flushMs ?? FLUSH_MS): Promise<void> {
    const upTo = this.pendingUpTo(subChatId)
    if (upTo === null) return Promise.resolve()
    // Somebody waits for it: no point in sitting out the pause after a failure.
    const failed = this.failing.get(subChatId)
    if (failed) failed.until = 0
    return new Promise((resolve, reject) => {
      const waiter = { subChatId, upTo, resolve: () => { clearTimeout(timer); resolve() } }
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((other) => other !== waiter)
        reject(new TranscriptBusyError())
      }, waitMs)
      this.waiters.push(waiter)
      this.kick()
    })
  }

  /** Delivers what it can within `waitMs`; the rest waits in agents.db. */
  async stop(waitMs = 5_000): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    await Promise.race([this.pump(), new Promise<void>((resolve) => setTimeout(resolve, waitMs).unref?.())])
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
  }
}

let running: TranscriptsLink | null = null

export function setTranscriptsLink(link: TranscriptsLink | null): void {
  running = link
}

/** The link of this database, when this process runs one. */
export function transcriptsLink(db: Database.Database): TranscriptsLink | null {
  return running && running.db.name === db.name ? running : null
}

export function kickPump(db: Database.Database): void {
  transcriptsLink(db)?.kick()
}
