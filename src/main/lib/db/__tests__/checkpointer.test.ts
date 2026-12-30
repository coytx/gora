import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { startCheckpointer, SAFETY_AUTOCHECKPOINT_PAGES, type CheckpointReport } from "../checkpointer"
import { openSqlite } from "../sqlite"

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const resolveFrom = join(process.cwd(), "package.json")

function open() {
  const dir = mkdtempSync(join(tmpdir(), "gora-ckpt-"))
  dirs.push(dir)
  const path = join(dir, "a.db")
  const sqlite = openSqlite(path)
  sqlite.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)")
  return { path, sqlite }
}

describe("startCheckpointer", () => {
  it("copies the WAL into the database from its own thread and leaves the main connection only appending", async () => {
    const { path, sqlite } = open()
    const reports: CheckpointReport[] = []
    let next: () => void = () => {}
    const done = new Promise<void>((resolve) => { next = resolve })
    const checkpointer = startCheckpointer(sqlite, { intervalMs: 50, minPages: 1_000, resolveFrom, log: () => {}, onCheckpoint: (r) => { reports.push(r); if (r.log > 1_000 && r.log === r.done) next() } })
    expect(await checkpointer.ready).toBe(true)
    expect(sqlite.pragma("wal_autocheckpoint", { simple: true })).toBe(SAFETY_AUTOCHECKPOINT_PAGES)
    sqlite.prepare("INSERT INTO t (body) VALUES (?)").run("x".repeat(8_000_000))
    // The worker may already have copied the small table page; the 8 MB row waits for it.
    expect(statSync(path).size).toBeLessThan(1_000_000)
    await done
    expect(statSync(path).size).toBeGreaterThan(8_000_000)
    await checkpointer.stop()
    // SQLite's own checkpoints are back once the worker is gone.
    expect(sqlite.pragma("wal_autocheckpoint", { simple: true })).toBe(1_000)
    expect((sqlite.prepare("SELECT length(body) n FROM t").get() as { n: number }).n).toBe(8_000_000)
    sqlite.close()
  }, 60_000)

  it("leaves a short WAL alone until it is old enough, and does not copy the same pages twice", async () => {
    const { sqlite } = open()
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
    const early: CheckpointReport[] = []
    const patient = startCheckpointer(sqlite, { intervalMs: 20, minPages: 1_000, resolveFrom, log: () => {}, onCheckpoint: (r) => early.push(r) })
    expect(await patient.ready).toBe(true)
    for (let i = 0; i < 5; i++) sqlite.prepare("INSERT INTO t (body) VALUES (?)").run("row")
    await wait(400)
    expect(early).toEqual([])
    await patient.stop()
    const aged: CheckpointReport[] = []
    const checkpointer = startCheckpointer(sqlite, { intervalMs: 20, minPages: 1_000, maxAgeMs: 100, resolveFrom, log: () => {}, onCheckpoint: (r) => aged.push(r) })
    expect(await checkpointer.ready).toBe(true)
    await wait(800)
    expect(aged.length).toBe(1)
    expect(aged[0]!.done).toBe(aged[0]!.log)
    // the next write starts the log over: it is seen as new pages again
    sqlite.prepare("INSERT INTO t (body) VALUES (?)").run("later")
    await wait(800)
    expect(aged.length).toBe(2)
    await checkpointer.stop()
    sqlite.close()
  }, 60_000)

  it("a worker that cannot load SQLite leaves the default checkpoints on", async () => {
    const { sqlite } = open()
    const checkpointer = startCheckpointer(sqlite, { resolveFrom: "/nonexistent/x.js", log: () => {} })
    expect(await checkpointer.ready).toBe(false)
    expect(sqlite.pragma("wal_autocheckpoint", { simple: true })).toBe(1_000)
    sqlite.close()
  })
})
