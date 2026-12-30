/**
 * Feature `transcripts`: chats moved to `transcripts.db` of `gora-core`.
 *
 * The switch says whether chats are moved (`on`), only copied and verified (`shadow`) or left alone. A moved chat does
 * not come back because the switch is off or the process fails: its writes wait for `gora-core`, and only
 * `restoreTranscripts` moves it back.
 */
import type Database from "better-sqlite3"
import { nativeMode, nativeModeFor } from "../../native"
import { ensureMovedTables, movedTables } from "./mark"
import { TranscriptMover, reconcileMoved, restoreTranscripts } from "./mover"
import { closeReplicas } from "./replica"
import { TranscriptsLink, setTranscriptsLink, type TranscriptsClient } from "./sidecar"
import { onWritten } from "./written"

/** A switch turned on later is noticed within this. */
const WATCH_MS = 5_000

export interface NativeTranscripts {
  /** Delivers the waiting writes (what it cannot, stays in agents.db) and stops. */
  stop(): Promise<void>
  restore(subChatId?: string): Promise<{ restored: number; failed: string[] }>
}

export interface NativeTranscriptsOptions {
  db: Database.Database
  /** Tests. */
  client?: TranscriptsClient
  mode?: () => "off" | "shadow" | "on"
  pauseMs?: number
  lagMs?: () => Promise<number>
  log?: (line: string) => void
}

let running: NativeTranscripts | null = null

/** Before `recoverRunsOnStartup`, which writes transcripts. */
export function startNativeTranscripts(options: NativeTranscriptsOptions): NativeTranscripts {
  const { db } = options
  const mode = options.mode ?? (() => nativeModeFor("transcripts", "transcripts.import"))
  let link: TranscriptsLink | null = null
  let mover: TranscriptMover | null = null

  const start = () => {
    if (link || db.name === ":memory:" || (!movedTables(db) && mode() === "off")) return
    ensureMovedTables(db)
    // Copies a killed server was making and never marked: removed at once.
    db.prepare("UPDATE transcript_ops SET at = 0 WHERE kind = 'drop'").run()
    link = new TranscriptsLink({ db, client: options.client, log: options.log })
    setTranscriptsLink(link)
    mover = new TranscriptMover({ link, mode, log: options.log, pauseMs: options.pauseMs, lagMs: options.lagMs })
    onWritten((id) => mover!.note(id))
    try {
      reconcileMoved(link)
    } catch (error) {
      // Missing or unreadable: a moved chat then says so at its read, and nothing is created in its place.
      console.warn("[transcripts] transcripts.db cannot be read:", error)
    }
  }
  start()
  const watch = setInterval(() => { if (!link && db.open) start() }, WATCH_MS)
  watch.unref?.()

  running = {
    stop: async () => {
      clearInterval(watch)
      onWritten(null)
      await mover?.stop()
      await link?.stop()
      setTranscriptsLink(null)
      closeReplicas()
      link = null
      mover = null
      running = null
    },
    restore: async (subChatId) => {
      start()
      // The switch itself: a process that is away for the moment would come back and move them again.
      if ((options.mode?.() ?? nativeMode("transcripts")) === "on") throw new Error("Switch transcripts off first: the chats would be moved again")
      return link ? restoreTranscripts(link, subChatId) : { restored: 0, failed: [] }
    },
  }
  return running
}

/** What this process started, for the owner's route. */
export const nativeTranscripts = (): NativeTranscripts | null => running
