/**
 * Feature `events`: the run events in `events.db` of `gora-core` (event-log-remote.ts) behind its switch.
 *
 * Until the switch is first `on`, the log is the one of the profile database, untouched. Once `events.db` exists it is
 * read (both ways of the switch) until `restore` takes its events back; the switch only says where new events go. A
 * process that fails does not send them back: they wait for it. Reading needs no process: with the switch off, or when
 * it does not answer, `events.db` is read here.
 */
import Database from "better-sqlite3"
import { existsSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { kv } from "../db/kv"
import { nativeAvailable, nativeCall, nativeCore, nativeMode, nativeModeFor } from "../native"
import { NativeError } from "../native/client"
import { patientCall } from "../native/patient"
import { setRunEventLog, type AppendRunEvent, type Awaitable, type LiveStepQuery, type LiveStepRows, type RunEventLog, type RunEventPage, type RunEventSweep, type RunToolEvents } from "./event-log"
import { createRemoteRunEventLog, newerStep, type EventsClient, type RemoteRunEventLogOptions } from "./event-log-remote"
import { SqliteRunEventLog } from "./event-log-sqlite"
import type { RunUsage } from "./run-usage"
import type { TaskStep } from "./tool-step"

export const EVENTS_FILE = "events.db"
/** A batch waits this long in all for a process that restarts before the run is told it is lost. */
const RETRY_DELAYS_MS = [100, 200, 400, 800, 1_600, 3_200, 6_400, 12_000, 30_000]

export interface NativeRunEvents {
  /** Everything written is stored; for the shutdown. */
  flushed(): Promise<void>
  /**
   * The way back, to be able to start a Gora without this: the events of `events.db` go into `run_events` again and the
   * file is removed. Needs the switch off, and no `gora-core`.
   */
  restore(db: Database.Database): Promise<{ restored: number }>
  stop(): void
}

export interface NativeRunEventsOptions {
  dataDir: string
  /** Tests. */
  client?: EventsClient
  remote?: Partial<RemoteRunEventLogOptions>
}

/** Events copied per turn of the event loop on the way back. */
const RESTORE_ROWS = 500
let restoring = false

const sidecar: EventsClient = {
  // an append is sent again by the queue itself (event-log-remote.ts), which opens the file first; a read has the file
  // to fall back to, so it waits no longer than a restart takes
  call: (method, params, body) => {
    if (restoring) return Promise.reject(new NativeError("UNAVAILABLE", "the events are being taken back"))
    return patientCall(method, params, { body, timeoutMs: 25_000, waitMs: method === "events.append" || !nativeAvailable() ? 0 : method === "events.open" ? 2_000 : 5_000 })
  },
}

/** `events.db` read by this process, with the queries of the profile database: the table is the same. */
function fileReader(path: string) {
  let held: { db: Database.Database; ino: number; log: SqliteRunEventLog } | null = null
  const close = () => {
    held?.db.close()
    held = null
  }
  const read = (): SqliteRunEventLog | null => {
    const file = statSync(path, { throwIfNoEntry: false })
    if (held && held.ino !== file?.ino) close()
    if (!held && file?.size) {
      try {
        const db = new Database(path, { readonly: true, fileMustExist: true })
        db.pragma("busy_timeout = 5000")
        db.prepare("SELECT 1 FROM run_events LIMIT 1").get()
        held = { db, ino: file.ino, log: new SqliteRunEventLog(db) }
      } catch (error) {
        // As gora-core treats a file it cannot read: the events are replay data, and nothing may hang on them.
        if (!/^SQLITE_(CORRUPT|NOTADB)/.test((error as { code?: string }).code ?? "")) throw error
        console.warn("[runs] events.db cannot be read:", error)
      }
    }
    return held?.log ?? null
  }
  return { read, close }
}

/** What this process installed, for the owner's route. */
let running: NativeRunEvents | null = null
export const nativeRunEvents = (): NativeRunEvents | null => running

/** Before `recoverRunsOnStartup`. */
export function installNativeRunEvents(options: NativeRunEventsOptions): NativeRunEvents {
  const path = join(options.dataDir, EVENTS_FILE)
  let used = existsSync(path)
  let prepared = false
  let last: Database.Database | null = null
  const file = fileReader(path)

  /** Where a new event goes now. */
  const writesRemote = (): boolean => {
    const on = used ? nativeMode("events") === "on" : nativeModeFor("events", "events.append") === "on"
    if (on) used = true
    return on
  }

  const remote = createRemoteRunEventLog({
    client: options.client ?? sidecar, path, retryDelaysMs: RETRY_DELAYS_MS,
    file: file.read,
    direct: () => !writesRemote(),
    reachable: () => Boolean(options.client) || writesRemote() || nativeAvailable("events.append"),
    ...options.remote,
  })

  setRunEventLog((db) => {
    const local = new SqliteRunEventLog(db)
    if (!used && !writesRemote()) return local
    last = db
    const moved = remote.forDatabase(db)
    const log = new SwitchedRunEventLog(local, moved, writesRemote, async (now) => {
      prepared = true
      await moved.prepare(now)
    })
    // Switched on while the server runs: the log still has to watch for deleted runs.
    if (!prepared) queueMicrotask(() => { if (!prepared && db.open) void Promise.resolve(log.prepare(Date.now())).catch((error) => console.warn("[runs] the event log could not be prepared:", error)) })
    return log
  })

  const restore = async (db: Database.Database): Promise<{ restored: number }> => {
    const refuseIfOn = () => {
      if (nativeMode("events") === "on") throw new Error("Switch events off first: new events would go to events.db again")
    }
    refuseIfOn()
    if (!existsSync(path)) return { restored: 0 }
    // What is still on its way to the file is stored there first.
    await remote.forDatabase(db).flushed()
    const source = new Database(path, { readonly: true, fileMustExist: true })
    let restored = 0
    try {
      source.pragma("busy_timeout = 5000")
      const page = source.prepare("SELECT rowid AS id, run_id, seq, type, payload, created_at FROM run_events WHERE rowid > ? ORDER BY rowid LIMIT ?")
      // Events of runs that were deleted stay behind, and go with the file.
      const insert = db.prepare(
        `INSERT OR IGNORE INTO run_events (run_id, seq, type, payload, created_at)
           SELECT @run_id, @seq, @type, @payload, @created_at WHERE EXISTS (SELECT 1 FROM runs WHERE id = @run_id)`,
      )
      for (let after = 0; ;) {
        const rows = page.all(after, RESTORE_ROWS) as Array<{ id: number; run_id: string; seq: number; type: string; payload: string; created_at: number }>
        if (!rows.length) break
        db.transaction(() => { for (const { id: _, ...row } of rows) restored += insert.run(row).changes }).immediate()
        after = rows.at(-1)!.id
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    } finally {
      source.close()
    }
    restoring = true
    try {
      // The process lets go of the file; one that does not run holds nothing.
      if (!options.client && nativeCore().state().running) await nativeCall("events.close", {}, { timeoutMs: 60_000 })
      refuseIfOn()
      // On the disk before the only other copy goes: a commit that syncs takes everything before it along.
      db.pragma("synchronous = FULL")
      try {
        kv.set("native.eventsRestored", String(Date.now()), db)
      } finally {
        db.pragma("synchronous = NORMAL")
      }
      file.close()
      for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true })
      used = false
      prepared = false
    } finally {
      restoring = false
    }
    return { restored }
  }

  running = {
    flushed: async () => {
      if (used && last?.open) await remote.forDatabase(last).flushed()
    },
    restore,
    stop: () => {
      remote.stop()
      file.close()
      setRunEventLog(null)
      running = null
    },
  }
  return running
}

class SwitchedRunEventLog implements RunEventLog {
  constructor(
    private readonly local: SqliteRunEventLog,
    private readonly moved: RunEventLog,
    private readonly writesRemote: () => boolean,
    private readonly prepareMoved: (now: number) => Promise<void>,
  ) {}

  /** Reads may be promises either way: `events.db` is read with the rows of the profile database. */
  get shared(): boolean {
    return false
  }

  write<T>(changes: (append: AppendRunEvent) => T, onLost?: () => void): T {
    return this.writesRemote() ? this.moved.write(changes, onLost) : this.local.write(changes)
  }

  flushed(): Promise<void> | null {
    return this.moved.flushed()
  }

  prepare(now: number): Awaitable<void> {
    return this.prepareMoved(now)
  }

  replayPage(runId: string, afterSeq: number, limit: number): Awaitable<RunEventPage> {
    return this.moved.replayPage(runId, afterSeq, limit)
  }

  payloads(runId: string): Awaitable<Iterable<string>> {
    return this.moved.payloads(runId)
  }

  toolEvents(runId: string): Awaitable<RunToolEvents> {
    return this.moved.toolEvents(runId)
  }

  toolStepReader(): ((runId: string) => TaskStep | null) | null {
    const moved = this.moved.toolStepReader()
    if (this.writesRemote()) return moved
    // Switched off again: the newest step may be in either.
    const local = this.local.toolStepReader()
    if (!moved || !local) return moved ?? local
    return (runId) => newerStep(moved(runId), local(runId))
  }

  liveStepRows(query: LiveStepQuery): Awaitable<LiveStepRows> {
    return this.moved.liveStepRows(query)
  }

  usageReader(runIds: readonly string[]): Awaitable<(runId: string) => RunUsage | null> {
    return this.moved.usageReader(runIds)
  }

  sweep(cutoff: number): RunEventSweep {
    return this.moved.sweep(cutoff)
  }
}
