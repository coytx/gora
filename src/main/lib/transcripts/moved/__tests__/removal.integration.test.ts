/** Removing copies: nobody waits for it, and what it leaves (a full disk, a killed process) is removed later. */
import { existsSync, rmSync, statfsSync, statSync, writeFileSync, mkdtempSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { setNativeCoreForTests, stopNativeCore } from "../../../native"
import { transcripts, transcriptsSync } from "../../store"
import { movedTables } from "../mark"
import { moveTranscript } from "../mover"
import { closeReplicas } from "../replica"
import { TranscriptsLink, sidecarClient, setTranscriptsLink, type TranscriptsClient } from "../sidecar"
import { openProfile } from "./profile"

const binary = process.env.GORA_CORE_BIN
const run = Boolean(process.versions.electron && binary && existsSync(binary))
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

describe.skipIf(!run)("moved transcripts: removing copies", () => {
  let profile: Awaited<ReturnType<typeof openProfile>>
  let link: TranscriptsLink
  let disk: string
  const start = (client: TranscriptsClient = sidecarClient) => {
    link = new TranscriptsLink({ db: profile.sqlite, client, flushMs: 20_000, log: () => {} })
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
  // in memory, and small enough to be filled
  beforeAll(async () => {
    disk = mkdtempSync("/dev/shm/gora-removal-")
    profile = await openProfile(join(disk, "p"))
  }, 60_000)
  afterEach(async () => {
    rmSync(join(disk, "filler"), { force: true })
    await quietStop()
    await restartCore()
    if (movedTables(profile.sqlite)) profile.sqlite.exec("DELETE FROM transcript_moved")
    profile.sqlite.exec("DELETE FROM projects")
    if (movedTables(profile.sqlite)) profile.sqlite.exec("DELETE FROM transcript_ops")
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file() + suffix, { force: true })
  })
  afterAll(() => {
    profile.close()
    rmSync(disk, { recursive: true, force: true })
  })

  const file = () => join(profile.root, "data", "transcripts.db")
  const make = async (messages: unknown[]) => (await transcripts().create({ chatId: profile.newChat(), mode: "agent", messages: JSON.stringify(messages) })).id
  const text = (mid: string, body = "x") => ({ id: mid, role: "user", parts: [{ type: "text", text: body }] })
  const sql = <T>(statement: string, readonly = true) => {
    const db = new Database(file(), { readonly })
    try { return (readonly ? db.prepare(statement).get() : db.prepare(statement).run()) as T } finally { db.close() }
  }
  const hidden = () => sql<{ n: number }>("SELECT count(*) AS n FROM msg WHERE chat >= char(1) AND chat < char(2)").n
  const until = async (test: () => boolean, ms = 30_000) => {
    for (const end = Date.now() + ms; !test() && Date.now() < end; ) await sleep(25)
    expect(test()).toBe(true)
  }
  /** A chat whose rows stand hidden, as a removal that did not finish leaves them. */
  const leftover = async () => {
    const id = await make(Array.from({ length: 20 }, (_, i) => text(`left-${i}`, "word ".repeat(2_000))))
    await moveTranscript(link, id)
    await quietStop()
    await restartCore()
    sql(`UPDATE msg SET chat = char(1) || 'left' WHERE chat = '${id}'`, false)
    sql(`DELETE FROM chats WHERE id = '${id}'`, false)
    expect(hidden()).toBe(20)
  }

  it("a write is sent before the removals that are due", async () => {
    const sent: string[] = []
    start({
      call: (method, params, body, timeoutMs) => {
        if (method === "transcripts.apply") sent.push((params as { kind: string }).kind)
        return sidecarClient.call(method, params, body, timeoutMs)
      },
    })
    const other = await make([text("a")])
    await moveTranscript(link, other)
    const doomed: string[] = []
    for (let i = 0; i < 5; i++) doomed.push(await make([text("a")]))
    for (const id of doomed) await moveTranscript(link, id)
    profile.sqlite.prepare("DELETE FROM sub_chats WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(doomed))
    profile.sqlite.prepare("UPDATE transcript_ops SET at = 0 WHERE kind = 'delete'").run()
    transcriptsSync().append({ subChatId: other, messages: [text("new")], returnMessages: false })
    await link.flushed(other)
    expect(sent[0]).toBe("append")
    await until(() => sent.filter((kind) => kind === "delete").length === 5)
  }, 60_000)

  it("a removal answers once the chat is out of sight; its rows go afterwards", async () => {
    start()
    const big = await make(Array.from({ length: 60 }, (_, i) => text(`big-${i}`, "word ".repeat(26_000))))
    await moveTranscript(link, big)
    await link.call("transcripts.apply", { id: big, revision: 0, kind: "delete" })
    expect(sql<{ n: number }>("SELECT count(*) AS n FROM chats").n).toBe(0)
    expect(hidden()).toBeGreaterThan(0)
    await until(() => hidden() === 0)
  }, 60_000)

  it("a full disk does not keep the file from opening, and the leftovers go once there is room", async () => {
    start()
    const small = await make([text("a"), text("b")])
    await moveTranscript(link, small)
    await leftover()
    const { bavail, bsize } = statfsSync(disk)
    writeFileSync(join(disk, "filler"), Buffer.alloc(bavail * bsize))
    start()
    expect((await transcripts().page(small, { limit: 5 }))?.messages).toHaveLength(2)
    await sleep(500)
    expect(hidden()).toBe(20)
    rmSync(join(disk, "filler"))
    // no restart, no call: the same process tries again
    await until(() => hidden() === 0)
  }, 60_000)

  it("what a killed gora-core left goes after a restart, though nobody asks for anything", async () => {
    start()
    await leftover()
    start()
    await until(() => hidden() === 0)
  }, 60_000)

  it("small chats are not taken to the database file one by one", async () => {
    start()
    await moveTranscript(link, await make([text("a")]))
    await sleep(1_500)
    const size = statSync(file()).size
    for (let i = 0; i < 20; i++) expect(await moveTranscript(link, await make([text("a", "word ".repeat(1_000))]))).toBe("moved")
    expect(statSync(file()).size).toBe(size)
  }, 60_000)
})
