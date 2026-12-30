/** What must survive a lost file, a restored backup, a dead process and a power cut, with the real `gora-core`. */
import { execFileSync, spawn } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { kv } from "../../../db/kv"
import { nativeCore, setNativeCoreForTests, stopNativeCore } from "../../../native"
import { transcripts, transcriptsSync } from "../../store"
import { startNativeTranscripts } from ".."
import { movedMark, movedTables } from "../mark"
import { TranscriptMover, moveTranscript, reconcileMoved, restoreTranscripts } from "../mover"
import { closeReplicas } from "../replica"
import { TranscriptsLink, sidecarClient, setTranscriptsLink, type TranscriptsClient } from "../sidecar"
import { generator } from "./fixtures"
import { openProfile } from "./profile"

const binary = process.env.GORA_CORE_BIN
const run = Boolean(process.versions.electron && binary && existsSync(binary))
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

describe.skipIf(!run)("moved transcripts: what must survive", () => {
  let profile: Awaited<ReturnType<typeof openProfile>>
  let link: TranscriptsLink
  const roots: string[] = []
  const temp = () => {
    const root = mkdtempSync(join(tmpdir(), "gora-safety-"))
    roots.push(root)
    return root
  }

  const start = (client: TranscriptsClient = sidecarClient, db = profile.sqlite) => {
    link = new TranscriptsLink({ db, client, flushMs: 3_000, log: () => {} })
    setTranscriptsLink(link)
    return link
  }
  const quietStop = async () => {
    await link?.stop(500)
    setTranscriptsLink(null)
    closeReplicas()
  }
  const restartCore = async () => {
    await stopNativeCore()
    setNativeCoreForTests(null)
  }
  // One profile (a process opens it once), emptied for every case: several of them lose files.
  beforeAll(async () => { profile = await openProfile(temp()) }, 60_000)
  afterEach(async () => {
    await quietStop()
    await restartCore()
    if (movedTables(profile.sqlite)) profile.sqlite.exec("DELETE FROM transcript_moved")
    profile.sqlite.exec("DELETE FROM projects")
    if (movedTables(profile.sqlite)) profile.sqlite.exec("DELETE FROM transcript_ops")
    for (const name of readdirSync(data())) if (/^(transcripts|events)\.db/.test(name)) rmSync(join(data(), name))
  })
  afterAll(() => {
    profile.close()
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  const make = async (messages: unknown[], chatId = profile.newChat()) =>
    (await transcripts().create({ chatId, mode: "agent", messages: JSON.stringify(messages) })).id
  const data = () => join(profile.root, "data")
  const file = () => join(data(), "transcripts.db")
  const copies = (path: string, sql = "SELECT count(*) AS n FROM chats") => {
    const db = new Database(path, { readonly: true })
    try { return (db.prepare(sql).get() as { n: number }).n } finally { db.close() }
  }
  const messagesIn = (path: string) => copies(path, "SELECT count(*) AS n FROM msg")
  const ops = () => profile.sqlite.prepare("SELECT kind FROM transcript_ops").pluck().all()
  const delivered = async () => {
    for (let i = 0; i < 200 && ops().length; i++) {
      link.kick()
      await sleep(25)
    }
    expect(ops()).toEqual([])
  }

  it("a write made while the pump syncs is delivered at once, not at the next look", async () => {
    let onSync: (() => void) | null = null
    start({
      call: async (method, params, body, timeoutMs) => {
        if (method === "transcripts.sync") {
          onSync?.()
          await sleep(100)
        }
        return sidecarClient.call(method, params, body, timeoutMs)
      },
    })
    const id = await make([{ id: "a", role: "user", parts: [] }])
    await moveTranscript(link, id)
    const add = (mid: string) => transcriptsSync().append({ subChatId: id, messages: [{ id: mid, role: "user", parts: [] }], returnMessages: false })
    for (let i = 0; i < 3; i++) {
      let began = 0
      const read = new Promise<void>((resolve, reject) => {
        onSync = () => {
          onSync = null
          setTimeout(() => {
            began = performance.now()
            add(`during-${i}`)
            link.flushed(id).then(resolve, reject)
          }, 20)
        }
      })
      add(`first-${i}`)
      await read
      // the rest of that sync and one of its own; the pump's timer is 2 s
      expect(performance.now() - began).toBeLessThan(1_000)
      await sleep(200)
    }
  }, 60_000)

  const bigChat = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `big-${i}`, role: i % 2 ? "assistant" : "user", parts: [{ type: "text", text: `${i} ${"word ".repeat(40_000)}` }] }))
  const rowsOf = (chat: string) => copies(file(), `SELECT count(*) AS n FROM msg WHERE chat = '${chat}'`)

  it("while a big chat is imported other chats are written and read, and it is never seen half", async () => {
    start()
    const big = await make(bigChat(200))
    const other = await make([{ id: "a", role: "user", parts: [] }])
    await moveTranscript(link, other)
    let done = false
    const began = performance.now()
    const move = moveTranscript(link, big).finally(() => { done = true })
    const waits: number[] = []
    for (let i = 0; !done; i++) {
      const sent = performance.now()
      transcriptsSync().append({ subChatId: other, messages: [{ id: `m${i}`, role: "user", parts: [] }], returnMessages: false })
      await link.flushed(other, 60_000)
      waits.push(performance.now() - sent)
      expect([0, 200]).toContain(rowsOf(big))
      await sleep(10)
    }
    expect(await move).toBe("moved")
    const took = performance.now() - began
    expect(waits.length).toBeGreaterThan(5)
    expect(Math.max(...waits)).toBeLessThan(took / 2)
    expect(transcriptsSync().read(big).messages).toHaveLength(200)
    process.stdout.write(`import of 40 MB took ${Math.round(took)} ms; another chat's message waited at most ${Math.round(Math.max(...waits))} ms\n`)
  }, 120_000)

  it("gora-core killed in the middle of an import: the half copy is never seen and goes at the next start", async () => {
    let ended = false
    start({
      call: async (method, params, body, timeoutMs) => {
        // as a server that died with its process: nothing more is asked
        if (ended) throw new Error("the server is gone")
        if (method !== "transcripts.import") return sidecarClient.call(method, params, body, timeoutMs)
        await sidecarClient.call(method, params, body, timeoutMs).catch(() => undefined)
        ended = true
        throw new Error("the server is gone")
      },
    })
    const id = await make(bigChat(100))
    const move = moveTranscript(link, id).catch(() => "failed")
    const staged = () => (existsSync(file()) ? copies(file(), "SELECT count(*) AS n FROM sqlite_master WHERE name = 'msg'") && messagesIn(file()) : 0)
    while (!ended && staged() === 0) await sleep(2)
    process.kill(nativeCore().state().pid!, "SIGKILL")
    expect(await move).toBe("failed")
    await quietStop(); await restartCore()
    expect(messagesIn(file())).toBeGreaterThan(0)
    expect(copies(file())).toBe(0)
    expect(movedMark(profile.sqlite, id)).toBeUndefined()

    start()
    await link.call("transcripts.open", { path: file(), agents: profile.sqlite.name })
    // removed beside the calls
    for (let i = 0; i < 400 && messagesIn(file()); i++) await sleep(25)
    expect(messagesIn(file())).toBe(0)
    expect(await moveTranscript(link, id)).toBe("moved")
    expect(transcriptsSync().read(id).messages).toHaveLength(100)
  }, 120_000)

  /** The database part of deploy/backup/backup.sh, as it is, over this profile. `shims` stand in for its commands. */
  const backupScript = (copy: string, shims = "") => {
    const script = readFileSync(join(process.cwd(), "deploy/backup/backup.sh"), "utf8")
    const part = script.slice(script.indexOf('log "database ->'), script.indexOf('log "profile ->'))
    return `
      set -euo pipefail; PROFILE='${profile.root}'; COPY='${copy}'
      log(){ echo "$*"; }; die(){ log "ERROR: $*"; exit 1; }; as_gora(){ "$@"; }
      ${shims}
      ${part}
      echo "FAILED=$FAILED"
    `
  }
  const backup = (copy: string, shims = "") => execFileSync("bash", ["-c", backupScript(copy, shims)], { encoding: "utf8" })
  /** The database steps of the README restore, into an empty folder; returns it. */
  const restoreByReadme = (copy: string) => {
    const to = temp()
    mkdirSync(join(to, "data"))
    const readme = readFileSync(join(process.cwd(), "deploy/backup/README.md"), "utf8")
    const block = readme.split("## Restore")[1]!.split("```bash")[1]!.split("```")[0]!
    const steps = block.slice(0, block.indexOf("rsync -a")).replace(/^docker .*$/gm, "")
      .replaceAll("/srv/gora/backups/copy", copy).replaceAll("/srv/gora/profile", to)
    execFileSync("bash", ["-c", `set -euo pipefail\n${steps}`])
    return to
  }
  /** The message ids of each chat as the restored pair holds them: in the row, or for a marked chat in the copy. */
  const restoredIds = (root: string, ids: string[]) => {
    const agents = new Database(join(root, "data", "agents.db"), { readonly: true })
    const path = join(root, "data", "transcripts.db")
    const copies = existsSync(path) ? new Database(path) : null
    try {
      return ids.map((id) => {
        if (!agents.prepare("SELECT 1 FROM transcript_moved WHERE sub_chat_id = ?").get(id)) {
          const row = agents.prepare("SELECT messages FROM sub_chats WHERE id = ?").get(id) as { messages: string }
          return (JSON.parse(row.messages) as Array<{ id: string }>).map((m) => m.id)
        }
        const rows = copies?.prepare("SELECT body.raw AS raw FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ? ORDER BY msg.ord").all(id) as Array<{ raw: string }> | undefined
        const held = (rows ?? []).map((row) => (JSON.parse(row.raw) as { id: string }).id)
        // a write still on its way when the backup ran is in agents.db
        const waiting = agents.prepare("SELECT payload FROM transcript_ops WHERE sub_chat_id = ? AND kind = 'append' ORDER BY seq").all(id) as Array<{ payload: string }>
        const sent = waiting.flatMap((op) => (JSON.parse(op.payload) as Array<{ id: string }>).map((m) => m.id))
        return [...held, ...sent.filter((id) => !held.includes(id))]
      })
    } finally {
      agents.close()
      copies?.close()
    }
  }
  /** A copy as the script before the sets left it: plain files. */
  const plainCopy = (from: string) => {
    const to = temp()
    for (const name of ["agents.db", "events.db", "transcripts.db"]) if (existsSync(join(from, name))) copyFileSync(join(from, name), join(to, name))
    return to
  }
  const kept = (copy: string, name: string) => readdirSync(copy).filter((entry) => entry.startsWith(`${name}.db.kept-`))
  const lose = () => { for (const name of readdirSync(data())) if (name.startsWith("transcripts.db")) rmSync(join(data(), name)) }

  it("a lost transcripts.db: the last copy stays, nothing is made in its place, and the chat says so", async () => {
    start()
    const id = await make(generator(5).messages(4))
    expect(await moveTranscript(link, id)).toBe("moved")
    const copy = temp()
    expect(backup(copy)).toContain("FAILED=0")
    expect(messagesIn(join(copy, "transcripts.db"))).toBe(4)

    // Removed under a running gora-core: it must not go on writing into the removed file, nor make a new one.
    lose()
    await expect(link.call("transcripts.sync", {})).rejects.toMatchObject({ code: "TRANSCRIPTS_MISSING" })
    expect(existsSync(file())).toBe(false)
    expect(() => transcriptsSync().read(id)).toThrow(/transcripts\.db is missing.*restore it from the backup/)
    transcriptsSync().releaseStream(id, "none")
    expect(backup(copy)).toContain("FAILED=1")
    expect(messagesIn(join(copy, "transcripts.db"))).toBe(4)

    // After a restart too, and with an empty file left there.
    await quietStop(); await restartCore()
    start()
    await expect(link.call("transcripts.open", { path: file(), agents: profile.sqlite.name })).rejects.toMatchObject({ code: "TRANSCRIPTS_MISSING" })
    expect(existsSync(file())).toBe(false)

    // Put back, it is read again.
    copyFileSync(join(copy, "transcripts.db"), file())
    await link.call("transcripts.open", { path: file(), agents: profile.sqlite.name })
    expect(transcriptsSync().read(id).messages).toHaveLength(4)
  }, 60_000)

  it("a transcripts.db that is another file never replaces the copy of what it lacks", async () => {
    start()
    const id = await make(generator(6).messages(4))
    await moveTranscript(link, id)
    const copy = temp()
    backup(copy)
    await quietStop(); await restartCore()
    lose()
    // What an older Gora, or a mistake, could leave: a valid, empty database.
    const empty = new Database(file())
    empty.exec("CREATE TABLE chats (id TEXT PRIMARY KEY, revision INTEGER, count INTEGER, raw_sum INTEGER); CREATE TABLE msg (id INTEGER PRIMARY KEY, chat TEXT); CREATE TABLE body (id INTEGER PRIMARY KEY); CREATE TABLE meta (key TEXT PRIMARY KEY, value)")
    empty.close()
    // The whole previous set stays: agents.db too, or the pair would no longer fit.
    for (let run = 0; run < 2; run++) {
      expect(backup(copy)).toContain("FAILED=1")
      expect(messagesIn(join(copy, "transcripts.db"))).toBe(4)
      expect(kept(copy, "transcripts")).toHaveLength(0)
    }
  }, 60_000)

  /** A backup, then: one chat moved since, one moved back, one still in its row, events on top. */
  const twoStates = async () => {
    start()
    const g = generator(7)
    const chats: Array<{ id: string; held: string[] }> = []
    for (let i = 0; i < 3; i++) {
      const messages = g.messages(3)
      chats.push({ id: await make(messages), held: messages.map((m) => m.id) })
    }
    const [stays, later, back] = chats as [typeof chats[number], typeof chats[number], typeof chats[number]]
    await moveTranscript(link, stays.id)
    await moveTranscript(link, back.id)
    await nativeCore().call("events.open", { path: join(data(), "events.db") })
    await nativeCore().call("events.append", { rows: [["run", 1, "start", 1]] }, { body: Buffer.from("{}") })
    const copy = temp()
    expect(backup(copy)).toContain("FAILED=0")
    await moveTranscript(link, later.id)
    expect((await restoreTranscripts(link, back.id)).restored).toBe(1)
    transcriptsSync().append({ subChatId: stays.id, messages: [g.message("user", "newer")] })
    // the delete of the moved-back copy stays due for later
    for (let i = 0; i < 200 && ops().some((kind) => kind === "append"); i++) {
      link.kick()
      await sleep(25)
    }
    await quietStop(); await restartCore()
    return { copy, chats, ids: chats.map((chat) => chat.id), now: [[...stays.held, "newer"], later.held, back.held] }
  }

  it("a backup killed before any of its commands leaves a set the README restores whole", async () => {
    const { copy, chats, ids, now } = await twoStates()
    for (const [layout, from] of [["sets", copy], ["plain files", plainCopy(copy)]] as const) {
      let finished = false
      for (let at = 1; !finished; at++) {
        expect(at).toBeLessThan(200)
        const target = temp()
        execFileSync("cp", ["-a", `${from}/.`, target])
        const count = join(temp(), "count")
        const step = `step(){ echo >> '${count}'; if [ "$(wc -l < '${count}')" -eq ${at} ]; then kill -9 $$ $BASHPID; fi; }
          ${["ln", "mv", "rm", "mkdir", "sqlite3", "sync"].map((c) => `${c}(){ step; command ${c} "$@"; }`).join("\n")}`
        try {
          backup(target, step)
          finished = true
        } catch (error) {
          expect((error as { signal?: string }).signal).toBe("SIGKILL")
        }
        const got = restoredIds(restoreByReadme(target), ids)
        chats.forEach((chat, i) => expect(got[i], `${layout}, killed at command ${at}, chat ${i}`).toEqual(expect.arrayContaining(chat.held)))
        // the next run completes it
        expect(backup(target)).toContain("FAILED=0")
        expect(restoredIds(restoreByReadme(target), ids), `${layout}, the run after ${at}`).toEqual(now)
        // no set of a killed run is left behind
        expect(readdirSync(target).filter((name) => /^db\.(?!link)/.test(name)).length).toBeLessThanOrEqual(1)
      }
    }
  }, 180_000)

  it("backup.sh run whole while turns are written and chats move; the README restore has every message written before", async () => {
    start()
    const g = generator(11)
    const written = new Map<string, string[]>()
    const add = async () => {
      const messages = g.messages(2 + g.int(10))
      written.set(await make(messages), messages.map((m) => m.id))
    }
    for (let i = 0; i < 20; i++) await add()
    const mover = new TranscriptMover({ link, mode: () => "on", log: () => {}, pauseMs: 3_600_000 })
    for (let i = 0; i < 8; i++) await mover.step()
    const copy = temp()
    const files = temp()
    const script = readFileSync(join(process.cwd(), "deploy/backup/backup.sh"), "utf8")
      .replace("PROFILE=/srv/gora/profile", `PROFILE='${profile.root}'`)
      .replace("FILES=/srv/gora/files", `FILES='${files}'`)
      .replace("COPY=/srv/gora/backups/copy", `COPY='${copy}'`)
    expect(script).not.toContain("=/srv/gora")
    // runuser needs root, and the profile and files copies are not looked at here
    const whole = () => new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn("bash", ["-c", `runuser(){ shift 3; "$@"; }\nrsync(){ :; }\n${script}`])
      let out = ""
      child.stdout.on("data", (chunk) => (out += chunk))
      child.stderr.on("data", (chunk) => (out += chunk))
      child.on("close", (code) => resolve({ code, out }))
    })
    for (let round = 1; round <= 3; round++) {
      const before = new Map([...written].map(([id, ids]) => [id, [...ids]]))
      let done = false
      const run = whole().finally(() => { done = true })
      for (let writes = 1; !done || writes < 60; writes++) {
        const ids = [...written.keys()]
        const id = ids[g.int(ids.length)]!
        const message = g.message("user")
        transcriptsSync().append({ subChatId: id, messages: [message], returnMessages: false })
        written.get(id)!.push(message.id)
        if (writes % 25 === 0) await mover.step()
        if (writes % 50 === 0) await add()
        await sleep(g.int(3))
      }
      const { code, out } = await run
      expect(out).not.toContain("ERROR")
      expect(code).toBe(0)
      const got = restoredIds(restoreByReadme(copy), [...before.keys()])
      ;[...before.values()].forEach((held, i) => expect(got[i], `round ${round}, chat ${i}`).toEqual(expect.arrayContaining(held)))
    }
    await mover.stop()
  }, 120_000)

  it("a transcripts copy that fails (the copy's disk full) leaves the previous set", async () => {
    const { copy, chats, ids } = await twoStates()
    const full = `sqlite3(){ case "$*" in *"VACUUM INTO"*/transcripts.db*) echo 'database or disk is full' >&2; return 13;; esac; command sqlite3 "$@"; }`
    expect(backup(copy, full)).toContain("FAILED=1")
    const got = restoredIds(restoreByReadme(copy), ids)
    chats.forEach((chat, i) => expect(got[i]).toEqual(expect.arrayContaining(chat.held)))
  }, 60_000)

  it("a transcripts.db lost after a chat moved: the next backup keeps the set that holds the chat", async () => {
    const { copy, chats, ids } = await twoStates()
    lose()
    expect(backup(copy)).toContain("FAILED=1")
    const root = restoreByReadme(copy)
    const got = restoredIds(root, ids)
    chats.forEach((chat, i) => expect(got[i]).toEqual(expect.arrayContaining(chat.held)))
    for (const name of ["events.db", "transcripts.db"]) expect(statSync(join(root, "data", name)).mode & 0o777).toBe(0o644)
  }, 60_000)

  it("events.db: a lost or newly made file never takes the last copy with it", async () => {
    await nativeCore().call("events.open", { path: join(data(), "events.db") })
    const append = (run: string) => nativeCore().call("events.append", { rows: [[run, 1, "start", 1]] }, { body: Buffer.from("{}") })
    await append("first")
    const copy = temp()
    backup(copy)
    const runs = (path: string) => copies(path, "SELECT count(*) AS n FROM run_events WHERE run_id = 'first'")
    expect(runs(join(copy, "events.db"))).toBe(1)
    await restartCore()
    for (const name of readdirSync(data())) if (name.startsWith("events.db")) rmSync(join(data(), name))
    backup(copy)
    expect(runs(join(copy, "events.db"))).toBe(1)
    await nativeCore().call("events.open", { path: join(data(), "events.db") })
    await append("second")
    backup(copy)
    expect(runs(join(copy, "events.db"))).toBe(0)
    expect(kept(copy, "events")).toHaveLength(1)
    expect(runs(join(copy, kept(copy, "events")[0]!))).toBe(1)
  }, 60_000)

  it("a copy kept as a link by an older script, run over the sets, keeps what it meant", async () => {
    await nativeCore().call("events.open", { path: join(data(), "events.db") })
    await nativeCore().call("events.append", { rows: [["run", 1, "start", 1]] }, { body: Buffer.from("{}") })
    const copy = temp()
    backup(copy)
    // what that script does when it keeps events.db and copies a new one in its place
    execFileSync("mv", [join(copy, "events.db"), join(copy, "events.db.kept-old")])
    copyFileSync(join(data(), "events.db"), join(copy, "events.db"))
    await nativeCore().call("events.append", { rows: [["run", 2, "start", 2]] }, { body: Buffer.from("{}") })
    backup(copy)
    expect(copies(join(copy, "events.db.kept-old"), "SELECT count(*) AS n FROM run_events")).toBe(1)
    expect(copies(join(copy, "events.db"), "SELECT count(*) AS n FROM run_events")).toBe(2)
  }, 60_000)

  it("events taken back into agents.db: the older copy of events.db does not come with them", async () => {
    await nativeCore().call("events.open", { path: join(data(), "events.db") })
    await nativeCore().call("events.append", { rows: [["run", 1, "start", 1]] }, { body: Buffer.from("{}") })
    const copy = temp()
    backup(copy)
    expect(existsSync(join(restoreByReadme(copy), "data", "events.db"))).toBe(true)
    await restartCore()
    await sleep(20)
    // what restoreEvents leaves: the note in agents.db, and no file
    kv.set("native.eventsRestored", String(Date.now()), profile.sqlite)
    for (const name of readdirSync(data())) if (name.startsWith("events.db")) rmSync(join(data(), name))
    try {
      expect(backup(copy)).toContain("FAILED=0")
      expect(existsSync(join(restoreByReadme(copy), "data", "events.db"))).toBe(false)

      // switched on again later, and that file lost: its copy is the only one and stays
      await nativeCore().call("events.open", { path: join(data(), "events.db") })
      await nativeCore().call("events.append", { rows: [["later", 1, "start", 1]] }, { body: Buffer.from("{}") })
      backup(copy)
      await restartCore()
      for (const name of readdirSync(data())) if (name.startsWith("events.db")) rmSync(join(data(), name))
      backup(copy)
      expect(copies(join(restoreByReadme(copy), "data", "events.db"), "SELECT count(*) AS n FROM run_events WHERE run_id = 'later'")).toBe(1)
    } finally {
      profile.sqlite.prepare("DELETE FROM hub_runtime WHERE key = 'native.eventsRestored'").run()
    }
  }, 60_000)

  it("a restored backup with a newer transcripts.db: count and size are repaired, and the way back works", async () => {
    start()
    const g = generator(2)
    const id = await make(g.messages(3))
    await moveTranscript(link, id)
    const saved = temp()
    const vacuumInto = (name: string) => execFileSync("sqlite3", [join(data(), name), `VACUUM INTO '${join(saved, name)}'`])
    vacuumInto("agents.db")
    // a turn ends while the backup runs
    transcriptsSync().append({ subChatId: id, messages: [g.message("user", "u9"), g.message("assistant", "a9")] })
    await delivered()
    vacuumInto("transcripts.db")
    await quietStop(); await restartCore()

    const root = temp()
    for (const name of ["agents.db", "transcripts.db"]) copyFileSync(join(saved, name), join(root, name))
    const restored = new Database(join(root, "agents.db"))
    try {
      start(sidecarClient, restored)
      reconcileMoved(link)
      const sync = transcriptsSync(restored)
      const check = (count: number) => {
        expect(sync.read(id).messages).toHaveLength(count)
        expect(movedMark(restored, id)!.count).toBe(count)
        expect(sync.head(id)!.bytes).toBe(Buffer.byteLength(sync.text(id)!))
      }
      check(5)
      sync.append({ subChatId: id, messages: [g.message("user", "u10")] })
      check(6)
      expect(await restoreTranscripts(link)).toEqual({ restored: 1, failed: [] })
      expect(sync.read(id).messages).toHaveLength(6)
      await quietStop()
    } finally {
      restored.close()
    }
  }, 60_000)

  const secret = [{ id: "s", role: "user", parts: [{ type: "text", text: "PIN-LOCKED-SECRET-TEXT" }] }]

  it("shadow: gora-core dies before the copy is removed; the chat is deleted; the copy goes, and never reaches a backup", async () => {
    let die = true
    const client: TranscriptsClient = {
      call: async (method, params, body, timeoutMs) => {
        if (method === "transcripts.apply" && die) {
          die = false
          process.kill(nativeCore().state().pid!, "SIGKILL")
          throw Object.assign(new Error("gora-core ended"), { code: "CRASHED" })
        }
        return sidecarClient.call(method, params, body, timeoutMs)
      },
    }
    start(client)
    const chat = profile.newChat()
    const id = await make(secret, chat)
    expect(await moveTranscript(link, id, true)).toBe("checked")
    profile.sqlite.prepare("DELETE FROM chats WHERE id = ?").run(chat)
    await delivered()
    expect(copies(file())).toBe(0)
  }, 60_000)

  /** A move cut off like a killed server cuts it: the copy is made, nothing after it happens. */
  const killedAfterCopy = async (chatId = profile.newChat()) => {
    let copied!: () => void
    const done = new Promise<void>((resolve) => { copied = resolve })
    start({
      call: async (method, params, body, timeoutMs) => {
        const reply = await sidecarClient.call(method, params, body, timeoutMs)
        if (method !== "transcripts.import") return reply
        copied()
        return new Promise(() => {})
      },
    })
    const id = await make(secret, chatId)
    void moveTranscript(link, id)
    await done
    await quietStop()
    expect(copies(file())).toBe(1)
    return id
  }

  it("the server dies between the copy and the mark: the next start removes the copy, and no backup has it", async () => {
    const id = await killedAfterCopy()
    const copy = temp()
    backup(copy)
    expect(copies(join(copy, "transcripts.db"))).toBe(0)
    expect(readFileSync(join(copy, "transcripts.db")).includes("PIN-LOCKED")).toBe(false)
    const store = startNativeTranscripts({ db: profile.sqlite, mode: () => "off" })
    for (let i = 0; i < 100 && ops().length; i++) await sleep(50)
    expect(copies(file())).toBe(0)
    expect(transcriptsSync().read(id).messages).toHaveLength(1)
    await store.stop()
  }, 60_000)

  it("the server dies between the copy and the mark: deleting the project removes the copy at once", async () => {
    await killedAfterCopy()
    start()
    await link.pump()
    expect(copies(file())).toBe(1) // not yet: its maker may still be at work
    profile.sqlite.prepare("DELETE FROM projects").run()
    await delivered()
    expect(copies(file())).toBe(0)
  }, 60_000)

  it("a copy left without any note (power cut) is removed at start once its chat holds all of it", async () => {
    await killedAfterCopy()
    profile.sqlite.prepare("DELETE FROM transcript_ops").run()
    start()
    reconcileMoved(link)
    await delivered()
    expect(copies(file())).toBe(0)
  }, 60_000)

  it("a removal taken by another process stops the mark, so that no marked chat loses its copy", async () => {
    let meanwhile: (() => Promise<void>) | null = null
    start({
      call: async (method, params, body, timeoutMs) => {
        const reply = await sidecarClient.call(method, params, body, timeoutMs)
        if (method === "transcripts.import" && meanwhile) await meanwhile()
        return reply
      },
    })
    const id = await make(generator(8).messages(3))
    const other = new TranscriptsLink({ db: profile.sqlite, log: () => {} })
    meanwhile = async () => {
      profile.sqlite.prepare("UPDATE transcript_ops SET at = 0").run()
      await other.pump()
    }
    expect(await moveTranscript(link, id)).toBe("changed")
    await other.stop()
    expect(movedMark(profile.sqlite, id)).toBeUndefined()
    expect(transcriptsSync().read(id).messages).toHaveLength(3)
    meanwhile = null
    expect(await moveTranscript(link, id)).toBe("moved")
    expect(transcriptsSync().read(id).messages).toHaveLength(3)
  }, 60_000)

  it("a write leaves agents.db only after transcripts.db is synced; a read does not wait for that", async () => {
    let fail = true
    const log: string[] = []
    let release!: () => void
    let held: Promise<void> | null = null
    start({
      call: async (method, params, body, timeoutMs) => {
        if (method === "transcripts.sync") {
          log.push(`sync with ${ops().length} waiting`)
          if (held) await held
          if (fail) {
            fail = false
            process.kill(nativeCore().state().pid!, "SIGKILL")
            throw Object.assign(new Error("gora-core ended"), { code: "CRASHED" })
          }
        } else if (method === "transcripts.apply") log.push("apply")
        return sidecarClient.call(method, params, body, timeoutMs)
      },
    })
    const id = await make(generator(9).messages(2))
    await moveTranscript(link, id)
    held = new Promise<void>((resolve) => { release = resolve })
    transcriptsSync().append({ subChatId: id, messages: [{ id: "new", role: "user", parts: [] }] })
    expect((await transcripts().page(id, { limit: 5 }))!.messages).toHaveLength(3)
    expect(ops()).toEqual(["append"])
    release()
    held = null
    await delivered()
    // the first sync failed: the write was sent again, applied once, and only then left
    expect(log.slice(0, 3)).toEqual(["apply", "sync with 1 waiting", "apply"])
    expect(log.at(-1)).toBe("sync with 1 waiting")
    expect(messagesIn(file())).toBe(3)
  }, 60_000)

  it("transcripts.db replaced before the sync: what went into the old file is sent again, not dropped", async () => {
    let swap: (() => void) | null = null
    start({
      call: async (method, params, body, timeoutMs) => {
        if (method === "transcripts.sync" && swap) {
          const now = swap
          swap = null
          now()
        }
        return sidecarClient.call(method, params, body, timeoutMs)
      },
    })
    const id = await make(generator(10).messages(2))
    await moveTranscript(link, id)
    const saved = join(temp(), "transcripts.db")
    execFileSync("sqlite3", [file(), `VACUUM INTO '${saved}'`])
    // a copy from before the write takes the place of the file between its apply and its sync
    swap = () => { lose(); copyFileSync(saved, file()) }
    transcriptsSync().append({ subChatId: id, messages: [{ id: "new", role: "user", parts: [] }] })
    await delivered()
    expect(messagesIn(file())).toBe(3)
  }, 60_000)

  it("a hung gora-core is ended during a write, which the next one delivers", async () => {
    start()
    const id = await make(generator(11).messages(2))
    await moveTranscript(link, id)
    await delivered()
    const pid = nativeCore().state().pid!
    process.kill(pid, "SIGSTOP")
    transcriptsSync().append({ subChatId: id, messages: [{ id: "new", role: "user", parts: [] }] })
    for (let i = 0; i < 900 && ops().length; i++) await sleep(100)
    expect(ops()).toEqual([])
    expect(nativeCore().state().pid).not.toBe(pid)
    expect(messagesIn(file())).toBe(3)
  }, 120_000)

  it("shadow, then on without a restart: the chats looked at in shadow are moved", async () => {
    start()
    const g = generator(3)
    const ids = [await make(g.messages(2)), await make(g.messages(3))]
    let mode: "off" | "shadow" | "on" = "shadow"
    const mover = new TranscriptMover({ link, mode: () => mode, log: () => {}, pauseMs: 3_600_000 })
    expect([await mover.step(), await mover.step(), await mover.step()]).toEqual(["checked", "checked", "idle"])
    mode = "on"
    expect([await mover.step(), await mover.step()]).toEqual(["moved", "moved"])
    expect(ids.every((id) => movedMark(profile.sqlite, id))).toBe(true)
    await mover.stop()
  }, 60_000)
})
