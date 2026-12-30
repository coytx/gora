/** The run events in `events.db` of the real `gora-core` (`GORA_CORE_BIN`), behind the switch, both ways. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { nativeCore, setNativeCoreForTests, setNativeSwitches, stopNativeCore } from "../../native"
import { transcripts } from "../../transcripts/store"
import { openProfile } from "../../transcripts/moved/__tests__/profile"
import { runEventLog } from "../event-log"
import { installNativeRunEvents, type NativeRunEvents } from "../event-log-native"

const binary = process.env.GORA_CORE_BIN
const run = Boolean(process.versions.electron && binary && existsSync(binary))

describe.skipIf(!run)("run events through gora-core", () => {
  let profile: Awaitable
  let events: NativeRunEvents
  const lost: string[] = []
  type Awaitable = Awaited<ReturnType<typeof openProfile>>

  const install = () => (events = installNativeRunEvents({ dataDir: join(profile.root, "data"), remote: { log: () => {} } }))
  const flip = (mode: "off" | "on") => setNativeSwitches({ events: mode }, profile.sqlite)
  const write = (runId: string, from: number, to: number, size = 20) => {
    runEventLog(profile.sqlite).write((append) => {
      for (let seq = from; seq <= to; seq++) {
        append({ runId, seq, type: "text-delta", payload: JSON.stringify({ type: "text-delta", delta: `${seq} ${"я".repeat(size)}` }), at: seq })
      }
    }, () => lost.push(runId))
  }
  const seqs = async (runId: string) => {
    const found: number[] = []
    for (let after = 0; ;) {
      const page = await runEventLog(profile.sqlite).replayPage(runId, after, 100)
      found.push(...page.rows.map((row) => row.seq))
      if (!page.more) return found
      after = page.rows.at(-1)!.seq
    }
  }
  const range = (to: number) => Array.from({ length: to }, (_, i) => i + 1)
  const oldRows = (runId: string) => (profile.sqlite.prepare("SELECT COUNT(*) AS n FROM run_events WHERE run_id = ?").get(runId) as { n: number }).n
  const stored = (runId: string) => {
    const db = new Database(join(profile.root, "data", "events.db"), { readonly: true })
    try {
      const table = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name)
      const name = table.find((candidate) => /event/.test(candidate))!
      return (db.prepare(`SELECT seq FROM ${name} WHERE run_id = ? ORDER BY seq`).all(runId) as Array<{ seq: number }>).map((row) => row.seq)
    } finally {
      db.close()
    }
  }
  const addRun = async (id: string) => {
    const chat = profile.newChat()
    const sub = (await transcripts().create({ chatId: chat, mode: "agent" })).id
    profile.sqlite
      .prepare(
        `INSERT INTO runs (id, client_message_id, request_hash, sub_chat_id, chat_id, target, provider, status, owner_epoch,
           last_seq, input_json, accepted_at, created_at, updated_at) VALUES (?, ?, 'h', ?, ?, 'workspace', 'claude-code', 'running', 0, 0, '{}', ?, ?, ?)`,
      )
      .run(id, `m-${id}`, sub, chat, Date.now(), Date.now(), Date.now())
    return id
  }

  beforeAll(async () => {
    profile = await openProfile()
    install()
  }, 60_000)
  afterAll(async () => {
    events.stop()
    await stopNativeCore()
    setNativeCoreForTests(null)
    profile.close()
  })

  it("off and never on: the profile database, and no events.db", async () => {
    await addRun("a")
    write("a", 1, 3)
    expect(oldRows("a")).toBe(3)
    expect(await seqs("a")).toEqual(range(3))
    expect(existsSync(join(profile.root, "data", "events.db"))).toBe(false)
  })

  it("on: new events go to events.db, the old rows are still read", async () => {
    flip("on")
    write("a", 4, 9)
    await events.flushed()
    expect(oldRows("a")).toBe(3)
    expect(await seqs("a")).toEqual(range(9))
    expect(stored("a")).toEqual([4, 5, 6, 7, 8, 9])
  })

  it("off again: new events go to the profile database, events.db is still read, also after a restart", async () => {
    flip("off")
    write("a", 10, 12)
    expect(oldRows("a")).toBe(6)
    expect(await seqs("a")).toEqual(range(12))
    events.stop()
    install()
    expect(await seqs("a")).toEqual(range(12))
    flip("on")
    write("a", 13, 14)
    await events.flushed()
    expect(await seqs("a")).toEqual(range(14))
  })

  it("kill -9 of gora-core in the middle of the writes loses and doubles nothing", async () => {
    await addRun("k")
    let next = 1
    let kills = 0
    for (let round = 0; round < 40; round++) {
      write("k", next, next + 49, round % 8 === 0 ? 20_000 : 50)
      next += 50
      if (round % 3 !== 1) continue
      // Once there is a process to kill, at a moment of its work; the writes go on meanwhile.
      for (let n = 0; n < 400 && !nativeCore().state().running; n++) await new Promise((resolve) => setTimeout(resolve, 25))
      await new Promise((resolve) => setTimeout(resolve, (round * 7) % 40))
      const { pid } = nativeCore().state()
      if (pid) {
        process.kill(pid, "SIGKILL")
        kills++
      }
    }
    await events.flushed()
    expect(kills).toBeGreaterThanOrEqual(4)
    expect(lost).toEqual([])
    expect(stored("k")).toEqual(range(next - 1))
    expect(await seqs("k")).toEqual(range(next - 1))
  }, 180_000)

  it("without the binary after events.db exists: new writes wait for it and are told when it never comes", async () => {
    const saved = process.env.GORA_CORE_BIN
    await stopNativeCore()
    setNativeCoreForTests(null)
    process.env.GORA_CORE_BIN = "/nonexistent/gora-core"
    try {
      events.stop()
      events = installNativeRunEvents({ dataDir: join(profile.root, "data"), remote: { log: () => {}, retryDelaysMs: [1, 1] } })
      await addRun("gone")
      write("gone", 1, 2)
      await events.flushed()
      expect(lost).toEqual(["gone"])
      expect(oldRows("gone")).toBe(0)
    } finally {
      process.env.GORA_CORE_BIN = saved
      setNativeCoreForTests(null)
    }
  }, 60_000)
})
