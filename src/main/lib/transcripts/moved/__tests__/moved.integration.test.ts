/** Moved transcripts against the same ones left in `sub_chats`, with the real `gora-core` (`GORA_CORE_BIN`). */
import { existsSync } from "node:fs"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { transcriptFileStats, fileStatsCache } from "../../../chat-file-stats"
import { setNativeCoreForTests, stopNativeCore } from "../../../native"
import { pendingPlanKeyCache } from "../../../project-orchestrator/chat-attention"
import { TranscriptBusyError } from "../../../transcript-slice"
import { subChatColumns, transcriptWhere } from "../../columns"
import { transcripts, transcriptsSync } from "../../store"
import { MOVED_PLACEHOLDER, movedMark } from "../mark"
import { TranscriptMover, moveTranscript, restoreTranscripts } from "../mover"
import { closeReplicas, replica } from "../replica"
import { TranscriptsLink, sidecarClient, setTranscriptsLink, type TranscriptsClient } from "../sidecar"
import { movedChatStats } from "../store"
import { generator } from "./fixtures"
import { openProfile } from "./profile"

const binary = process.env.GORA_CORE_BIN
const run = Boolean(process.versions.electron && binary && existsSync(binary))

describe.skipIf(!run)("moved transcripts", () => {
  let profile: Awaited<ReturnType<typeof openProfile>>
  let link: TranscriptsLink
  let down = false
  let during: (() => void) | null = null
  const client: TranscriptsClient = {
    call: async (method, params, body, timeoutMs) => {
      if (down) throw Object.assign(new Error("away"), { code: "UNAVAILABLE" })
      const reply = await sidecarClient.call(method, params, body, timeoutMs)
      if (method === "transcripts.import" && during) {
        during()
        during = null
      }
      return reply
    },
  }

  beforeAll(async () => {
    profile = await openProfile()
    link = new TranscriptsLink({ db: profile.sqlite, client, flushMs: 1_500, log: () => {} })
    setTranscriptsLink(link)
  }, 60_000)
  afterAll(async () => {
    down = false
    await link.stop()
    setTranscriptsLink(null)
    closeReplicas()
    await stopNativeCore()
    setNativeCoreForTests(null)
    profile.close()
  })

  const make = async (messages: unknown[], chatId = profile.newChat()) =>
    (await transcripts().create({ chatId, mode: "agent", messages: JSON.stringify(messages) })).id
  /** The same transcript twice; the second is moved. */
  const pair = async (messages: unknown[]) => {
    const kept = await make(messages)
    const moved = await make(messages)
    expect(await moveTranscript(link, moved)).toBe("moved")
    return { kept, moved }
  }

  const sameReads = async (kept: string, moved: string) => {
    const store = transcripts()
    const sync = transcriptsSync()
    const strip = (value: unknown) => {
      const { id, chatId, createdAt, updatedAt, messageRevision, ...rest } = (value ?? {}) as Record<string, unknown>
      return rest
    }
    expect((await store.stored(moved))!.messages).toBe((await store.stored(kept))!.messages)
    expect(sync.text(moved)).toBe(sync.text(kept))
    expect(sync.read(moved)!.messages).toEqual(sync.read(kept)!.messages)
    expect(sync.head(moved)!.bytes).toBe(sync.head(kept)!.bytes)
    expect((await store.heads([moved]))[0]!.bytes).toBe((await store.heads([kept]))[0]!.bytes)
    expect(sync.isEmpty(moved)).toBe(sync.isEmpty(kept))
    for (const count of [0, 1, 3, 1000]) {
      expect(sync.tail(moved, count)).toEqual(sync.tail(kept, count))
      const keep = (message: any) => message.role === "assistant"
      expect(sync.tail(moved, count, keep)).toEqual(sync.tail(kept, count, keep))
    }
    const pick = (message: any, index: number) => (message.role === "user" ? [message.id, index] : undefined)
    expect(sync.findLast(moved, pick)).toEqual(sync.findLast(kept, pick))
    const match = (message: any) => message.role === "assistant"
    expect(sync.findFirst(moved, match)).toEqual(sync.findFirst(kept, match))
    const last = (id: string) => {
      const found = sync.lastStored(id, true)!
      return [found.last, found.prev, found.prev2].map((json) => (json ? JSON.parse(json) : null))
    }
    expect(last(moved)).toEqual(last(kept))
    for (const provider of ["claude", "kimi", "none"]) expect(sync.modelNamed(moved, provider)).toBe(sync.modelNamed(kept, provider))
    expect(strip(await store.row(moved))).toEqual(strip(await store.row(kept)))
    const length = sync.read(kept)!.messages.length
    for (const query of [{ limit: 1 }, { limit: 20 }, { limit: 20, compact: true }, { limit: 5, before: Math.max(1, length - 3) }, { limit: 200, maxBytes: 3000 }]) {
      const [a, b] = [await store.page(kept, query), await store.page(moved, query)]
      expect(b && { ...b, revision: 0 }).toEqual(a && { ...a, revision: 0 })
    }
    for (const query of [{ messageIndex: 0, partIndex: 0 }, { messageIndex: Math.max(0, length - 1), partIndex: 1 }, { messageIndex: 0 }, { messageIndex: length + 3, partIndex: 0 }]) {
      const [a, b] = [await store.part(kept, query), await store.part(moved, query)]
      expect(b && { ...b, revision: 0 }).toEqual(a && { ...a, revision: 0 })
    }
    for (const cache of [fileStatsCache, pendingPlanKeyCache] as const) {
      const heads = await store.heads([kept, moved])
      const values = await store.derive(cache as never, heads)
      expect(values.get(moved)).toEqual(values.get(kept))
    }
    expect((await store.derive(fileStatsCache, await store.heads([moved]))).get(moved)).toEqual(transcriptFileStats(sync.text(moved)!))
    const columns = (id: string) =>
      profile.db.getDatabase()
        .select({ count: subChatColumns.shape.messageCount, blank: subChatColumns.shape.isBlank, bytes: subChatColumns.meta.messagesBytes })
        .from(profile.db.subChats).where(eq(profile.db.subChats.id, id)).get()
    expect(columns(moved)).toEqual(columns(kept))
  }

  it("reads every size as before", async () => {
    for (const [seed, size] of [[1, 0], [2, 1], [3, 7], [4, 60], [5, 700]] as const) {
      const { kept, moved } = await pair(generator(seed).messages(size))
      if (size) expect((profile.sqlite.prepare("SELECT messages FROM sub_chats WHERE id = ?").get(moved) as { messages: string }).messages).toBe(MOVED_PLACEHOLDER)
      await sameReads(kept, moved)
    }
  }, 120_000)

  it("writes as before, with gora-core answering and with it away", async () => {
    for (const seed of [11, 12, 13]) {
      const made = generator(seed)
      const start = made.messages(5 + seed)
      const { kept, moved } = await pair(start)
      const list: any[] = [...start]
      const sync = transcriptsSync()
      for (let step = 0; step < 40; step++) {
        down = seed !== 11 && step % 10 >= 4
        const revision = sync.revision(kept)!
        expect(sync.revision(moved)).toBe(revision)
        const kind = made.int(6)
        if (kind < 3) {
          const added = [made.message()]
          if (made.next() < 0.3 && list.length) added.push(list[made.int(list.length)])
          if (made.next() < 0.2) added.push(made.message(undefined, null))
          if (made.next() < 0.1) added.push({ id: `empty${step}`, role: "assistant", parts: [] })
          if (made.next() < 0.15) added.push(added[0])
          const a = sync.append({ subChatId: kept, messages: added })
          const b = sync.append({ subChatId: moved, messages: added })
          expect([b.appended, b.revision]).toEqual([a.appended, a.revision])
          if (step % 7 === 0) expect(b.messages).toEqual(a.messages)
          list.splice(0, list.length, ...a.messages as any[])
        } else {
          const next = [...list]
          if (kind === 3) next.splice(made.int(next.length + 1))
          else if (kind === 4 && next.length) next[made.int(next.length)] = made.message()
          else next.reverse()
          const a = sync.replaceCas({ subChatId: kept, expectedRevision: revision, messages: next })
          const b = sync.replaceCas({ subChatId: moved, expectedRevision: revision, messages: next })
          expect(b).toEqual(a)
          list.splice(0, list.length, ...a.messages as any[])
        }
        expect(sync.text(moved)).toBe(sync.text(kept))
        expect(sync.head(moved)!.bytes).toBe(sync.head(kept)!.bytes)
        expect(sync.tail(moved, 4)).toEqual(sync.tail(kept, 4))
      }
      down = false
      await link.flushed(moved, 30_000)
      await sameReads(kept, moved)
      // gora-core's own copy, not only Node's view of it.
      const raws = replica(profile.sqlite).prepare("SELECT b.raw FROM msg m JOIN body b ON b.id = m.id WHERE m.chat = ? ORDER BY m.ord").pluck().all(moved)
      expect(`[${raws.join(",")}]`).toBe(sync.text(kept))
      expect(() => sync.replaceCas({ subChatId: moved, expectedRevision: 0, messages: [] })).toThrow(/revision/i)
    }
  }, 180_000)

  it("with gora-core away: a write is kept, a page says busy, the counts wait", async () => {
    const { moved } = await pair(generator(21).messages(10))
    down = true
    transcriptsSync().append({ subChatId: moved, messages: [{ id: "late", role: "user", parts: [] }] })
    expect((transcriptsSync().tail(moved, 1)[0] as { id: string }).id).toBe("late")
    await expect(transcripts().page(moved, { limit: 5 })).rejects.toBeInstanceOf(TranscriptBusyError)
    expect(profile.sqlite.prepare("SELECT COUNT(*) FROM transcript_ops WHERE sub_chat_id = ?").pluck().get(moved)).toBe(1)
    down = false
    expect((await transcripts().page(moved, { limit: 1 }))!.messages).toHaveLength(1)
    await link.pump() // it leaves agents.db once the copy is synced
    expect(profile.sqlite.prepare("SELECT COUNT(*) FROM transcript_ops WHERE sub_chat_id = ?").pluck().get(moved)).toBe(0)
  }, 60_000)

  it("counts moved chats in gora-core", async () => {
    const messages = generator(31).messages(80)
    const { moved } = await pair(messages)
    const found = await movedChatStats([moved, "none"])
    const usage: Record<string, number> = {}
    let calls = 0
    for (const message of messages) for (const part of message.role === "assistant" ? message.parts : []) {
      if (part.type?.startsWith("tool-") && part.toolName) { calls++; usage[part.toolName] = (usage[part.toolName] ?? 0) + 1 }
    }
    expect(found!.moved).toEqual(new Set([moved]))
    expect(found!.stats).toMatchObject({ messageCount: 80, toolCalls: calls, userMessageCount: messages.filter((m) => m.role === "user").length })
    expect(Object.fromEntries(found!.stats.toolUsage)).toEqual(usage)
    expect(await movedChatStats(["none"])).toBeNull()
  })

  it("finds a moved document chat by its words, and does not take it for an empty one", async () => {
    const chatId = profile.newChat("document")
    const id = await make([{ id: "d", role: "user", parts: [{ type: "text", text: "needle_100%" }] }], chatId)
    await moveTranscript(link, id)
    const { chats, subChats } = profile.db
    const matching = (needle: string) => profile.db.getDatabase().select({ id: chats.id }).from(chats).where(transcriptWhere.chatMatches(chats.id, needle)).all().map((row) => row.id)
    expect(matching("%needle\\_100\\%%")).toEqual([chatId])
    expect(matching("%needle!%")).toEqual([])
    expect(profile.db.getDatabase().select().from(subChats).where(transcriptWhere.isEmptyList).all().map((row) => row.id)).not.toContain(id)
  })

  it("leaves a chat that was written during the copy where it was, and moves it the next time", async () => {
    const id = await make(generator(41).messages(12))
    during = () => transcriptsSync().append({ subChatId: id, messages: [{ id: "between", role: "user", parts: [] }] })
    expect(await moveTranscript(link, id)).toBe("changed")
    expect(movedMark(profile.sqlite, id)).toBeUndefined()
    const before = transcriptsSync().text(id)
    expect(JSON.parse(before!)).toHaveLength(13)
    expect(await moveTranscript(link, id)).toBe("moved")
    expect(transcriptsSync().text(id)).toBe(before)
  })

  it("moves smallest first, skips a running chat, and only looks in shadow", async () => {
    profile.sqlite.prepare("DELETE FROM sub_chats").run()
    let mode: "off" | "shadow" | "on" = "shadow"
    const big = await make(generator(51).messages(100))
    const small = await make(generator(52).messages(2))
    const running = await make(generator(53).messages(1))
    profile.sqlite.prepare("UPDATE sub_chats SET stream_id = 's' WHERE id = ?").run(running)
    const bad = await make([])
    profile.sqlite.prepare("UPDATE sub_chats SET messages = '{broken' WHERE id = ?").run(bad)
    const lines: string[] = []
    const mover = new TranscriptMover({ link, mode: () => mode, log: (line) => lines.push(line), pauseMs: 3_600_000 })
    const texts = [small, big].map((id) => transcriptsSync().text(id))
    const results: string[] = []
    for (let n = 0; n < 5; n++) results.push(await mover.step())
    expect(results).toEqual(["unreadable", "checked", "checked", "idle", "idle"])
    expect([small, big].map((id) => movedMark(profile.sqlite, id))).toEqual([undefined, undefined])
    expect(replica(profile.sqlite).prepare("SELECT COUNT(*) FROM chats WHERE id IN (?, ?)").pluck().get(small, big)).toBe(0)
    mode = "off"
    expect(await mover.step()).toBe("off")
    mode = "on"
    const moving = new TranscriptMover({ link, mode: () => mode, log: () => {}, pauseMs: 3_600_000 })
    const moves: string[] = []
    for (let n = 0; n < 4; n++) moves.push(await moving.step())
    expect(moves).toEqual(["unreadable", "moved", "moved", "idle"])
    expect([small, big].map((id) => transcriptsSync().text(id))).toEqual(texts)
    expect(movedMark(profile.sqlite, running)).toBeUndefined()
    moving.note(running)
    expect(await moving.step()).toBe("moved")
    await mover.stop()
    await moving.stop()

    // The way back needs no gora-core, and gives the same text again.
    const all = transcriptsSync()
    all.append({ subChatId: big, messages: [{ id: "after", role: "user", parts: [] }] })
    const moved = [small, big, running].map((id) => all.text(id))
    down = true
    all.append({ subChatId: small, messages: [{ id: "waiting", role: "user", parts: [] }] })
    moved[0] = all.text(small)
    expect(await restoreTranscripts(link)).toEqual({ restored: 3, failed: [] })
    down = false
    expect([small, big, running].map((id) => (profile.sqlite.prepare("SELECT messages FROM sub_chats WHERE id = ?").get(id) as { messages: string }).messages)).toEqual(moved)
    expect(profile.sqlite.prepare("SELECT COUNT(*) FROM transcript_moved").pluck().get()).toBe(0)
  }, 60_000)

  it("a deleted sub-chat leaves its copy for the backup, then removes it", async () => {
    const id = await make(generator(61).messages(3))
    await moveTranscript(link, id)
    await transcripts().remove(id)
    expect(movedMark(profile.sqlite, id)).toBeUndefined()
    await link.pump()
    const copies = () => replica(profile.sqlite).prepare("SELECT COUNT(*) FROM chats WHERE id = ?").pluck().get(id)
    expect(copies()).toBe(1)
    profile.sqlite.prepare("UPDATE transcript_ops SET at = 0 WHERE sub_chat_id = ?").run(id)
    await link.pump()
    expect(copies()).toBe(0)
  })
})
