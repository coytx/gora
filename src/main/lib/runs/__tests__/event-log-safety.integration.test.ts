/** `events.db` when `gora-core` cannot run, when the switch changed in the middle of a run, and on the way back. */
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { nativeCore, setNativeCoreForTests, setNativeSwitches, stopNativeCore } from "../../native"
import { resetNativeHealth } from "../../native/health"
import { NativeSupervisor } from "../../native/supervisor"
import { loadRunLiveSteps } from "../../project-orchestrator/live-steps"
import { transcripts } from "../../transcripts/store"
import { openProfile } from "../../transcripts/moved/__tests__/profile"
import { runEventLog, setRunEventLog } from "../event-log"
import { installNativeRunEvents, type NativeRunEvents } from "../event-log-native"
import { SqliteRunEventLog } from "../event-log-sqlite"
import { recoverRunsOnStartup } from "../recovery"

const binary = process.env.GORA_CORE_BIN
const run = Boolean(process.versions.electron && binary && existsSync(binary))

describe.skipIf(!run)("run events: what must survive", () => {
  let profile: Awaited<ReturnType<typeof openProfile>>
  let events: NativeRunEvents

  const data = () => join(profile.root, "data")
  const install = () => (events = installNativeRunEvents({ dataDir: data(), remote: { log: () => {}, retryDelaysMs: [1, 1] } }))
  const flip = (mode: "off" | "on") => setNativeSwitches({ events: mode }, profile.sqlite)
  const noCore = async () => {
    await stopNativeCore()
    setNativeCoreForTests(new NativeSupervisor({ findBinary: () => null, log: () => {} }))
  }
  const withCore = async () => {
    await stopNativeCore()
    setNativeCoreForTests(null)
  }
  const restart = async () => {
    events.stop()
    install()
  }

  // One profile (a process opens it once), emptied for every case.
  beforeAll(async () => { profile = await openProfile() }, 60_000)
  afterAll(() => profile.close())
  beforeEach(() => {
    flip("off")
    for (const name of readdirSync(data())) if (name.startsWith("events.db")) rmSync(join(data(), name))
    install()
  })
  afterEach(async () => {
    events.stop()
    await withCore()
    profile.sqlite.exec("DELETE FROM runs; DELETE FROM projects")
  })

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
  const write = (runId: string, chunks: Array<[number, Record<string, unknown>]>) =>
    runEventLog(profile.sqlite).write((append) => {
      for (const [seq, chunk] of chunks) append({ runId, seq, type: chunk.type as string, payload: JSON.stringify(chunk), at: seq })
    })
  const text = (seq: number, delta: string): [number, Record<string, unknown>] => [seq, { type: "text-delta", id: "t", delta }]
  const usage = (seq: number, tokens: number): [number, Record<string, unknown>] => [seq, { type: "message-metadata", messageMetadata: { totalTokens: tokens } }]
  const call = (seq: number, id: string): [number, Record<string, unknown>] => [seq, { type: "tool-input-available", toolCallId: id, toolName: "Bash", input: { command: id } }]
  const result = (seq: number, id: string): [number, Record<string, unknown>] => [seq, { type: "tool-output-available", toolCallId: id, output: `out ${id}` }]
  const seqs = async (runId: string) => (await runEventLog(profile.sqlite).replayPage(runId, 0, 500)).rows.map((row) => row.seq)
  const status = (id: string) => (profile.sqlite.prepare("SELECT status FROM runs WHERE id = ?").get(id) as { status: string }).status
  const recover = () => recoverRunsOnStartup({ sqlite: () => profile.sqlite, epoch: 1 })

  it("switched off and on in the middle of a run: replay and the live steps keep the order", async () => {
    await addRun("same")
    await addRun("mixed")
    const parts: Array<Array<[number, Record<string, unknown>]>> = [
      [text(1, "A"), call(2, "first")],
      [text(3, "B"), call(4, "second")],
      [result(5, "first"), text(6, "C"), call(7, "third")],
      [result(8, "second"), result(9, "third"), text(10, "D"), call(11, "fourth")],
    ]
    // the profile database, events.db, the profile database, events.db
    for (const [i, part] of parts.entries()) {
      flip(i % 2 ? "on" : "off")
      write("mixed", part)
      await events.flushed()
    }
    // parts one and three in the profile database, two and four in events.db
    expect(profile.sqlite.prepare("SELECT COUNT(*) FROM run_events WHERE run_id = 'mixed'").pluck().get()).toBe(5)
    const read = async (runId: string) => {
      const steps = await loadRunLiveSteps(profile.sqlite, runId)
      return { ...steps, runId: null, startedAt: null }
    }
    const reference = async () => {
      setRunEventLog(null)
      try {
        new SqliteRunEventLog(profile.sqlite).write((append) => {
          for (const [seq, chunk] of parts.flat()) append({ runId: "same", seq, type: chunk.type as string, payload: JSON.stringify(chunk), at: seq })
        })
        return await read("same")
      } finally {
        await restart()
      }
    }
    const expected = await reference()
    expect(expected.textTail).toBe("ABCD")
    for (const mode of ["on", "off"] as const) {
      flip(mode)
      expect(await read("mixed")).toEqual(expected)
      expect(await seqs("mixed")).toEqual(Array.from({ length: 11 }, (_, i) => i + 1))
    }
  }, 60_000)

  it("usage of a run that was switched in the middle is the newest, whichever file has it", async () => {
    await addRun("back")
    await addRun("forth")
    flip("on")
    write("back", [usage(1, 10)])
    await events.flushed()
    flip("off")
    write("back", [usage(2, 20)])
    write("forth", [usage(1, 10)])
    flip("on")
    write("forth", [usage(2, 20)])
    await events.flushed()
    for (const mode of ["on", "off"] as const) {
      flip(mode)
      const of = await runEventLog(profile.sqlite).usageReader(["back", "forth"])
      expect([of("back")?.tokens, of("forth")?.tokens]).toEqual([20, 20])
    }
  }, 60_000)

  // First: repeated failures of the later cases would pause the feature for ten minutes.
  for (const core of ["running", "gone"] as const) {
    it(`the way back with gora-core ${core}: every event is a row again, and events.db is gone`, async () => {
      flip("on")
      await addRun("w")
      await addRun("deleted")
      write("w", [text(1, "a"), call(2, "one")])
      write("deleted", [text(1, "secret")])
      await events.flushed()
      flip("off")
      write("w", [result(3, "one")])
      await expect((flip("on"), events.restore(profile.sqlite))).rejects.toThrow(/Switch events off/)
      flip("off")
      profile.sqlite.prepare("DELETE FROM runs WHERE id = 'deleted'").run()
      if (core === "gone") await noCore()
      else expect(nativeCore().state().running).toBe(true)
      expect(await events.restore(profile.sqlite)).toEqual({ restored: 2 })
      expect(readdirSync(data()).filter((name) => name.startsWith("events.db"))).toEqual([])
      // what an older Gora reads
      setRunEventLog(null)
      expect(new SqliteRunEventLog(profile.sqlite).replayPage("w", 0, 10).rows.map((row) => row.seq)).toEqual([1, 2, 3])
      await restart()
      expect(await seqs("w")).toEqual([1, 2, 3])
      expect(existsSync(join(data(), "events.db"))).toBe(false)
      // and it can be switched on again, with the same gora-core
      if (core === "running") {
        flip("on")
        write("w", [text(4, "b")])
        await events.flushed()
        expect(await seqs("w")).toEqual([1, 2, 3, 4])
        expect(existsSync(join(data(), "events.db"))).toBe(true)
      }
    }, 60_000)
  }

  for (const mode of ["off", "on"] as const) {
    it(`without gora-core, switch ${mode}: recovery closes the run from what events.db holds, and replay gives it`, async () => {
      flip("on")
      await addRun("r")
      write("r", [text(1, "a"), call(2, "one")])
      await events.flushed()
      flip(mode)
      await noCore()
      await restart()
      const began = Date.now()
      await recover()
      // the dangling call is in events.db only
      expect(status("r")).toBe("uncertain")
      expect(Date.now() - began).toBeLessThan(10_000)
      const kept = await seqs("r")
      expect(kept.slice(0, 2)).toEqual([1, 2])
      if (mode === "off") expect(kept.length).toBe(4)
    }, 60_000)
  }

  it("a hung gora-core, switch on: recovery ends it or reads events.db itself, and closes the run", async () => {
    // the cases before paused the feature
    resetNativeHealth()
    flip("on")
    await addRun("hung")
    write("hung", [text(1, "a"), call(2, "one")])
    await events.flushed()
    await restart()
    const pid = nativeCore().state().pid!
    process.kill(pid, "SIGSTOP")
    const began = Date.now()
    try {
      await recover()
      console.log(`CHECK recovery with a hung gora-core took ${Date.now() - began} ms`)
      expect(status("hung")).toBe("uncertain")
      expect(await seqs("hung")).toHaveLength(4)
    } finally {
      try { process.kill(pid, "SIGKILL") } catch { /* already ended */ }
    }
  }, 180_000)

  it("an events.db nothing can read does not fail the recovery", async () => {
    writeFileSync(join(data(), "events.db"), "not a database ".repeat(100))
    await noCore()
    await restart()
    await addRun("broken")
    write("broken", [call(1, "one")])
    await recover()
    expect(status("broken")).toBe("uncertain")
  }, 60_000)

})
