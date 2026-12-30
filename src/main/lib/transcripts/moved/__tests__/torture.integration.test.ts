/**
 * Two writers on the same chats while chats move to `transcripts.db` and back, with `kill -9` of the writers and of
 * the real `gora-core` at random points; after it every chat is compared with what the journals say was written.
 * `GORA_TORTURE_ROUNDS` kills of a writer (a few by default; 200 for the full run).
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { setNativeCoreForTests, stopNativeCore } from "../../../native"
import { transcripts, transcriptsSync } from "../../store"
import { movedMark, movedTables } from "../mark"
import { restoreTranscripts } from "../mover"
import { closeReplicas, replica } from "../replica"
import { TranscriptsLink, setTranscriptsLink } from "../sidecar"
import { random } from "./fixtures"
import { openProfile } from "./profile"

const binary = process.env.GORA_CORE_BIN
const run = Boolean(process.versions.electron && binary && existsSync(binary))
const ROUNDS = Number(process.env.GORA_TORTURE_ROUNDS || 8)
const WRITERS = ["a", "b"] as const

describe.skipIf(!run)(`transcripts torture, ${ROUNDS} kills`, () => {
  let profile: Awaited<ReturnType<typeof openProfile>>
  const chats: string[] = []
  const journal = (writer: string) => join(profile.root, `journal-${writer}`)
  const revisions = new Map<string, number>()
  const seen = { moved: 0, ops: 0 }

  beforeAll(async () => {
    profile = await openProfile()
    for (let n = 0; n < 6; n++) {
      const messages = [...WRITERS.map((w) => ({ id: `counter-${w}`, role: "user", parts: [], v: 0 })), { id: `seed-${n}`, role: "assistant", parts: [] }]
      chats.push((await transcripts().create({ chatId: profile.newChat(), mode: "agent", messages: JSON.stringify(messages) })).id)
    }
  }, 60_000)
  afterAll(async () => {
    await stopNativeCore()
    setNativeCoreForTests(null)
    closeReplicas()
    profile.close()
  })

  const start = (writer: string, seed: number) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(__dirname, "torture-writer.ts"), profile.root, writer, journal(writer), String(seed), chats.join(",")], {
      stdio: ["ignore", "pipe", "inherit"],
    })
    let out = ""
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout!.on("data", (data) => {
        out += String(data)
        if (/^ready$/m.test(out)) resolve()
      })
      child.on("exit", () => reject(new Error(`writer ${writer} ended: ${out}`)))
    })
    return { child, ready, ended: () => /^failed:/m.test(out) || child.exitCode !== null, out: () => out }
  }
  const kill = async (child: ChildProcess) => {
    if (child.exitCode !== null) return
    const gone = new Promise((resolve) => child.once("exit", resolve))
    child.kill("SIGKILL")
    await gone
  }

  /** What the journals say each chat must and may hold, against what it holds. */
  const check = () => {
    const sync = transcriptsSync()
    for (const chat of chats) {
      const messages = sync.read(chat)!.messages as Array<{ id: string; v?: number }>
      const ids = messages.map((m) => m.id)
      expect(new Set(ids).size, `no message twice in ${chat}`).toBe(ids.length)
      const revision = sync.revision(chat)!
      expect(revision).toBeGreaterThanOrEqual(revisions.get(chat) ?? 0)
      revisions.set(chat, revision)
      const mark = movedMark(profile.sqlite, chat)
      if (mark) {
        expect(mark.count).toBe(messages.length)
        expect(mark.bytes).toBe(Buffer.byteLength(sync.text(chat)!))
        seen.moved++
      }
      for (const writer of WRITERS) {
        const entries = (existsSync(journal(writer)) ? readFileSync(journal(writer), "utf8").split("\n").filter(Boolean) : []).map((line) => JSON.parse(line))
        const done = new Set(entries.filter((e) => e.done).map((e) => e.done))
        const refused = new Set(entries.filter((e) => e.refused).map((e) => e.refused))
        const must = new Set<string>()
        const may = new Set<string>()
        let counter = 0
        const counters = new Set([0])
        for (const entry of entries) {
          if (entry.chat !== chat || refused.has(entry.n)) continue
          const sure = done.has(entry.n)
          for (const id of entry.add ?? []) (sure ? must : may).add(id)
          if (entry.drop) {
            must.delete(entry.drop)
            if (sure) may.delete(entry.drop)
            else may.add(entry.drop)
          }
          if (entry.count) {
            if (sure) { counter = entry.count; counters.clear() }
            counters.add(entry.count)
          }
          seen.ops++
        }
        const own = ids.filter((id) => id.startsWith(`${writer}-`))
        const lost = [...must].filter((id) => !own.includes(id))
        if (lost.length) {
          const tag = chat.slice(-8)
          const lines = readFileSync(join(profile.root, "trace"), "utf8").split("\n").filter((line) => line.includes(tag))
          const at = lines.findIndex((line) => line.includes(lost[0]!))
          console.log(`lost ${lost[0]} in ${tag}:\n${lines.slice(Math.max(0, at - 8), at + 30).join("\n")}`)
        }
        expect([...must].filter((id) => !own.includes(id)), `lost in ${chat}`).toEqual([])
        expect(own.filter((id) => !must.has(id) && !may.has(id)), `back or unknown in ${chat}`).toEqual([])
        const order = own.map((id) => Number(id.split("-")[1]) * 10 + Number(id.split("-")[2]))
        expect(order).toEqual([...order].sort((x, y) => x - y))
        const value = messages.find((m) => m.id === `counter-${writer}`)!.v!
        expect(counters.has(value), `counter ${writer} of ${chat} is ${value}, last sure ${counter}`).toBe(true)
      }
    }
  }

  it("loses and doubles nothing", async () => {
    const next = random(Number(process.env.GORA_TORTURE_SEED || 7))
    let seed = 100
    const writers = { a: start("a", seed++), b: start("b", seed++) }
    await Promise.all([writers.a.ready, writers.b.ready])
    for (let round = 0; round < ROUNDS; round++) {
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.floor(next() * next() * 900)))
      for (const writer of WRITERS) expect(writers[writer].ended(), writers[writer].out()).toBe(false)
      const victim = next() < 0.65 ? "a" : "b"
      await kill(writers[victim].child)
      if (round % 20 === 19) {
        // Both still, and the whole state compared.
        const other = victim === "a" ? "b" : "a"
        await kill(writers[other].child)
        check()
        writers[other] = start(other, seed++)
      }
      writers[victim] = start(victim, seed++)
      await Promise.all([writers.a.ready, writers.b.ready])
    }
    await Promise.all(WRITERS.map((writer) => kill(writers[writer].child)))
    check()

    // The server again, undisturbed: every waiting write reaches the copy.
    const link = new TranscriptsLink({ db: profile.sqlite, log: () => {} })
    setTranscriptsLink(link)
    await Promise.all(chats.map((chat) => link.flushed(chat, 60_000)))
    await link.pump()
    expect(profile.sqlite.prepare("SELECT COUNT(*) FROM transcript_ops WHERE kind IN ('append', 'replace')").pluck().get()).toBe(0)
    const texts = chats.map((chat) => transcriptsSync().text(chat)!)
    chats.forEach((chat, index) => {
      if (!movedTables(profile.sqlite) || !movedMark(profile.sqlite, chat)) return
      const raws = replica(profile.sqlite).prepare("SELECT b.raw FROM msg m JOIN body b ON b.id = m.id WHERE m.chat = ? ORDER BY m.ord").pluck().all(chat)
      expect(`[${raws.join(",")}]`, `gora-core's copy of ${chat}`).toBe(texts[index])
    })
    check()
    expect((await restoreTranscripts(link)).failed).toEqual([])
    expect(chats.map((chat) => (profile.sqlite.prepare("SELECT messages FROM sub_chats WHERE id = ?").get(chat) as { messages: string }).messages)).toEqual(texts)
    await link.stop()
    setTranscriptsLink(null)
    console.log(`torture: ${ROUNDS} kills, ${seen.ops} journalled writes checked, ${seen.moved} checks of moved chats`)
  }, 3_000_000)
})
