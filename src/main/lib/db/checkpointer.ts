/**
 * WAL checkpoints on a worker thread. SQLite runs them inside the commit that filled the WAL, on the thread that
 * committed: a long chat is one row of tens of megabytes, so every message copied it page by page into the database and
 * waited for the disk, and the whole server stood still meanwhile (up to 18 s on a spinning disk). Here the main connection only
 * appends to the WAL; the worker has its own connection and runs `wal_checkpoint(PASSIVE)`, which never blocks a writer.
 *
 * A complete checkpoint makes the next commit start the WAL over, and that one commit syncs the new header: an fsync on the main thread,
 * which on a busy disk waits for everybody else's writes too (0.4-0.8 s, measured). So a checkpoint every 20 s cost a stall every 20 s,
 * even with a handful of pages written. It now runs once enough pages have gathered, or after a while.
 */
import { Worker } from "node:worker_threads"
import type Database from "better-sqlite3"

export const CHECKPOINT_INTERVAL_MS = 20_000
/**
 * The main connection still checkpoints by itself if the worker falls this far behind (pages; 4 KB each, ~2 GB). At 400 MB two answers in a
 * chat of 100 MB were enough to get there while the worker was still copying, and the server stood still for 20-36 s.
 */
export const SAFETY_AUTOCHECKPOINT_PAGES = 500_000
const DEFAULT_AUTOCHECKPOINT_PAGES = 1_000
/** Pages in the WAL that make a checkpoint worth it (~160 MB; below the safety limit above). */
export const CHECKPOINT_MIN_PAGES = 40_000
/** With fewer pages than that, one after this long. */
export const CHECKPOINT_MAX_AGE_MS = 10 * 60_000

const WORKER_CODE = `
const { createRequire } = require("node:module")
const fs = require("node:fs")
const { parentPort, workerData } = require("node:worker_threads")
const Database = createRequire(workerData.resolveFrom)("better-sqlite3")
const db = new Database(workerData.path, { fileMustExist: true })
db.pragma("synchronous = NORMAL")
db.pragma("wal_autocheckpoint = 0")
let timer = null
let last = Date.now()
let copied = ""
// How many frames of the WAL belong to its present run, told by the salt every frame repeats from the header (the file keeps the
// older frames behind them). Only the -wal file is opened: SQLite holds no locks on it, while closing a second handle of the database
// or of its -shm would drop the locks of this whole process.
const frames = () => {
  let fd
  try { fd = fs.openSync(workerData.path + "-wal", "r") } catch { return { run: "", count: 0 } }
  try {
    const head = Buffer.alloc(32), frame = Buffer.alloc(24)
    if (fs.readSync(fd, head, 0, 32, 0) < 32) return { run: "", count: 0 }
    const size = head.readUInt32BE(8) + 24, salt = head.subarray(16, 24)
    let lo = 0, hi = Math.floor((fs.fstatSync(fd).size - 32) / size)
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (fs.readSync(fd, frame, 0, 24, 32 + mid * size) === 24 && frame.subarray(8, 16).equals(salt)) lo = mid + 1
      else hi = mid
    }
    return { run: salt.toString("hex"), count: lo }
  } finally { fs.closeSync(fd) }
}
const run = () => {
  try {
    const wal = frames()
    const pending = wal.run + ":" + wal.count === copied ? 0 : wal.count
    const due = pending >= workerData.minPages || (pending > 0 && Date.now() - last >= workerData.maxAgeMs)
    if (!due) { timer = setTimeout(run, workerData.intervalMs); return }
    const started = Date.now()
    const row = db.pragma("wal_checkpoint(PASSIVE)")[0]
    last = Date.now()
    copied = row.log === row.checkpointed ? wal.run + ":" + row.log : ""
    parentPort.postMessage({ type: "checkpoint", ms: Date.now() - started, busy: row.busy, log: row.log, done: row.checkpointed })
  } catch (error) { parentPort.postMessage({ type: "error", message: String(error && error.message || error) }) }
  timer = setTimeout(run, workerData.intervalMs)
}
parentPort.on("message", (message) => { if (message === "stop") { clearTimeout(timer); db.close(); parentPort.close() } })
timer = setTimeout(run, workerData.intervalMs)
parentPort.postMessage({ type: "ready" })
`

export interface CheckpointReport { ms: number; busy: number; log: number; done: number }

export interface CheckpointerOptions {
  /** How often the worker looks at the WAL. */
  intervalMs?: number
  minPages?: number
  maxAgeMs?: number
  /** A file next to `node_modules` with better-sqlite3 (the running bundle by default). */
  resolveFrom?: string
  onCheckpoint?: (report: CheckpointReport) => void
  log?: (message: string) => void
}

/** Moves the checkpoints of `sqlite` to a worker. Whenever the worker is not there, SQLite's own checkpoints are back. */
export function startCheckpointer(sqlite: Database.Database, options: CheckpointerOptions = {}): { stop: () => Promise<void>; ready: Promise<boolean> } {
  const log = options.log ?? ((message: string) => console.log(message))
  const inline = () => { if (sqlite.open) sqlite.pragma(`wal_autocheckpoint = ${DEFAULT_AUTOCHECKPOINT_PAGES}`) }
  const none = { stop: async () => {}, ready: Promise.resolve(false) }
  if (sqlite.memory) return none
  let worker: Worker
  try {
    worker = new Worker(WORKER_CODE, {
      eval: true,
      workerData: { path: sqlite.name, resolveFrom: options.resolveFrom ?? process.argv[1] ?? __filename, intervalMs: options.intervalMs ?? CHECKPOINT_INTERVAL_MS, minPages: options.minPages ?? CHECKPOINT_MIN_PAGES, maxAgeMs: options.maxAgeMs ?? CHECKPOINT_MAX_AGE_MS },
    })
  } catch (error) {
    log(`[DB] checkpoint worker did not start: ${error instanceof Error ? error.message : String(error)}`)
    return none
  }
  worker.unref()
  let settle: (ok: boolean) => void = () => {}
  const ready = new Promise<boolean>((resolve) => { settle = resolve })
  worker.on("message", (message: { type: string; message?: string } & CheckpointReport) => {
    if (message.type === "ready") {
      if (sqlite.open) sqlite.pragma(`wal_autocheckpoint = ${SAFETY_AUTOCHECKPOINT_PAGES}`)
      settle(true)
    } else if (message.type === "checkpoint") options.onCheckpoint?.(message)
    else if (message.type === "error") log(`[DB] checkpoint failed: ${message.message}`)
  })
  worker.on("error", (error) => { log(`[DB] checkpoint worker failed: ${error.message}`); inline(); settle(false) })
  const exited = new Promise<void>((resolve) => worker.on("exit", () => { inline(); settle(false); resolve() }))
  return { ready, stop: async () => { worker.postMessage("stop"); await exited } }
}
