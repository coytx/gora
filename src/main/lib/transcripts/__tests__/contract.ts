/**
 * What every `TranscriptStore` does, whatever holds the transcripts. An implementation runs it with
 * `describeTranscriptStore(name, open)`: `open` gives an empty profile with a way to make chats; it is opened
 * once for the suite and every test works in a chat of its own.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { createTranscriptCache } from "../../sub-chat-transcript-cache"
import { SubChatMessageRevisionConflictError, type TranscriptStore } from "../store"

export interface TranscriptFixture {
  store: TranscriptStore
  /** A new chat with no sub-chat yet. */
  newChat(): Promise<string>
  close(): Promise<void> | void
}

const text = (value: string) => ({ type: "text", text: value })
const user = (id: string, value = id) => ({ id, role: "user", parts: [text(value)] })
const assistant = (id: string, parts: unknown[] = [text(id)], metadata?: Record<string, unknown>) => ({ id, role: "assistant", parts, ...(metadata ? { metadata } : {}) })
const ids = (messages: unknown[]) => messages.map((message) => (message as { id: string }).id)

export function describeTranscriptStore(name: string, open: () => Promise<TranscriptFixture>, run = true): void {
  describe.skipIf(!run)(`TranscriptStore contract: ${name}`, () => {
    let fixture: TranscriptFixture
    let store: TranscriptStore
    let chatId: string
    beforeAll(async () => {
      fixture = await open()
      store = fixture.store
    }, 60_000)
    beforeEach(async () => {
      chatId = await fixture.newChat()
    })
    afterAll(async () => {
      await fixture?.close()
    })

    const sub = async (messages?: unknown[], values: Record<string, unknown> = {}) =>
      (await store.create({ chatId, mode: "agent", ...(messages ? { messages: JSON.stringify(messages) } : {}), ...values })).id

    it("a new sub-chat has an empty transcript at revision 0", async () => {
      const row = await store.create({ chatId, mode: "agent" })
      expect(row).toMatchObject({ chatId, messages: "[]", messageRevision: 0, streamId: null })
      expect(await store.read(row.id)).toEqual({ messages: [], revision: 0 })
      expect(await store.stored(row.id)).toEqual({ messages: "[]", revision: 0 })
      expect(await store.text(row.id)).toBe("[]")
      expect(await store.head(row.id)).toEqual({ revision: 0, bytes: 2 })
      expect(await store.isEmpty(row.id)).toBe(true)
    })

    it("a missing sub-chat", async () => {
      expect(await store.stored("none")).toBeUndefined()
      expect(await store.text("none")).toBeUndefined()
      expect(await store.revision("none")).toBeUndefined()
      expect(await store.head("none")).toBeNull()
      expect(await store.heads(["none"])).toEqual([])
      expect(await store.row("none")).toBeUndefined()
      expect(await store.page("none", { limit: 10 })).toBeNull()
      expect(await store.part("none", { messageIndex: 0, partIndex: 0 })).toBeNull()
      expect(await store.tail("none", 3)).toEqual([])
      expect(await store.findLast("none", () => 1)).toBeUndefined()
      expect(await store.lastStored("none", true)).toBeUndefined()
      expect(await store.remove("none")).toBe(false)
      await expect(store.read("none")).rejects.toThrow("Sub-chat not found")
    })

    it("append adds in order, stamps the time, moves the revision and never adds an id twice", async () => {
      const id = await sub()
      const first = await store.append({ subChatId: id, messages: [user("u1")] })
      expect(first).toMatchObject({ appended: 1, revision: 1 })
      expect((first.messages[0] as any).metadata.createdAt).toEqual(expect.any(Number))
      const second = await store.append({ subChatId: id, messages: [assistant("a1", undefined, { createdAt: 5 })], returnMessages: false })
      expect(second).toMatchObject({ appended: 1, revision: 2 })
      const again = await store.append({ subChatId: id, messages: [assistant("a1")], returnMessages: false })
      expect(again.appended).toBe(0)
      const { messages } = await store.read(id)
      expect(ids(messages)).toEqual(["u1", "a1"])
      expect((messages[1] as any).metadata).toEqual({ createdAt: 5 })
      expect((await store.row(id))!.messageRevision).toBe(again.revision)
    })

    it("append keeps unicode and nested values as given, and drops an empty assistant turn", async () => {
      const id = await sub()
      const parts = [text("Привет \u2028 \"q\" \\ 😀"), { type: "tool-Bash", toolCallId: "t", input: { command: "ls" }, state: "output-available", output: { n: 1.5, z: null } }]
      await store.append({ subChatId: id, messages: [assistant("a1", parts)], returnMessages: false })
      await store.append({ subChatId: id, messages: [assistant("a2", [{ type: "step-start" }])] })
      const { messages } = await store.read(id)
      expect(ids(messages)).toEqual(["a1"])
      expect((messages[0] as any).parts).toEqual(parts)
    })

    it("append writes the session and the stream id with the message, and releases only its own stream id", async () => {
      const id = await sub()
      await store.append({ subChatId: id, messages: [user("u1")], streamId: "run-1", sessionId: "s-1", returnMessages: false })
      expect(await store.row(id)).toMatchObject({ streamId: "run-1", sessionId: "s-1" })
      await store.append({ subChatId: id, messages: [assistant("a1")], releaseStreamId: "another", returnMessages: false })
      expect((await store.row(id))!.streamId).toBe("run-1")
      await store.append({ subChatId: id, messages: [assistant("a2")], releaseStreamId: "run-1" })
      expect((await store.row(id))!.streamId).toBeNull()
    })

    it("concurrent appends lose nothing", async () => {
      const id = await sub()
      await Promise.all(Array.from({ length: 8 }, (_, index) => store.append({ subChatId: id, messages: [user(`u${index}`)], returnMessages: index % 2 === 0 })))
      expect(ids((await store.read(id)).messages).sort()).toEqual(Array.from({ length: 8 }, (_, index) => `u${index}`))
      expect(await store.revision(id)).toBe(8)
    })

    it("replaceCas replaces at the expected revision only", async () => {
      const id = await sub([user("u1")])
      const written = await store.replaceCas({ subChatId: id, expectedRevision: 0, messages: [user("u2")] })
      expect(written).toMatchObject({ revision: 1 })
      const stale = store.replaceCas({ subChatId: id, expectedRevision: 0, messages: [] })
      await expect(stale).rejects.toBeInstanceOf(SubChatMessageRevisionConflictError)
      await expect(store.replaceCas({ subChatId: id, expectedRevision: 0, messages: [] })).rejects.toMatchObject({ expectedRevision: 0, actualRevision: 1 })
      expect(ids((await store.read(id)).messages)).toEqual(["u2"])
    })

    it("an unreadable transcript is never overwritten", async () => {
      const id = await sub(undefined, { messages: "not json" })
      await expect(store.read(id)).rejects.toThrow()
      await expect(store.replaceCas({ subChatId: id, expectedRevision: 0, messages: [] })).rejects.toThrow()
      await expect(store.append({ subChatId: id, messages: [user("u")], returnMessages: false })).rejects.toThrow()
      expect(await store.text(id)).toBe("not json")
      expect(await store.isEmpty(id)).toBe(false)
      expect(await store.tail(id, 3)).toEqual([])
      expect(await store.findLast(id, () => 1)).toBeUndefined()
      await expect(store.findFirst(id, () => true)).rejects.toThrow()
      expect(await store.lastStored(id, true)).toEqual({ id, last: null, prev: null, prev2: null })
      expect(await store.chatHasMessages(chatId)).toBe(true)
    })

    it("stream ids: claim, release, headless", async () => {
      const id = await sub()
      await store.claimStream(id, "run-1")
      expect(await store.releaseStream(id, "other")).toBe(0)
      expect(await store.releaseStream(id, "run-1")).toBe(1)
      await store.setHeadlessStream(id, true)
      expect((await store.row(id))!.streamId).toBe(`headless:${id}`)
      await store.claimStream(id, "run-2")
      await store.setHeadlessStream(id, false)
      expect((await store.row(id))!.streamId).toBe("run-2")
      expect(await store.revision(id)).toBe(0)
    })

    it("reads from the end and from the start", async () => {
      const id = await sub([user("u1"), assistant("a1"), user("u2"), assistant("a2")])
      expect(ids(await store.tail(id, 2))).toEqual(["u2", "a2"])
      expect(ids(await store.tail(id, 10))).toEqual(["u1", "a1", "u2", "a2"])
      expect(await store.tail(id, 0)).toEqual([])
      expect(ids(await store.tail(id, 2, (message) => message.role === "user"))).toEqual(["u1", "u2"])
      expect(await store.findLast(id, (message, index) => (message.role === "user" ? index : undefined))).toBe(2)
      expect(await store.findLast(id, (message) => (message.role === "assistant" ? null : undefined))).toBeNull()
      expect(await store.findFirst(id, (message) => message.role === "assistant")).toMatchObject({ id: "a1" })
      const last = (await store.lastStored(id, true))!
      expect([last.last, last.prev, last.prev2].map((raw) => JSON.parse(raw!).id)).toEqual(["a2", "u2", "a1"])
      expect(await store.lastStored(id, false)).toEqual({ id })
    })

    it("pages walk the whole transcript once, plain, compact and by bytes", async () => {
      const big = "x".repeat(20_000)
      const all = Array.from({ length: 30 }, (_, index) =>
        index % 2 ? assistant(`m${index}`, [{ type: "tool-Read", toolCallId: `t${index}`, input: {}, state: "output-available", output: big }]) : user(`m${index}`))
      const id = await sub(all)
      for (const query of [{ limit: 7 }, { limit: 200, compact: true, maxBytes: 16_384 }, { limit: 200, maxBytes: 65_536 }]) {
        const seen: string[] = []
        let before: number | undefined
        for (;;) {
          const page = (await store.page(id, { ...query, before }))!
          expect(page).toMatchObject({ total: 30, revision: 0, hasMore: page.start > 0, nextBefore: page.start })
          seen.unshift(...ids(page.messages))
          if (!page.hasMore) break
          before = page.nextBefore
        }
        expect(seen).toEqual(ids(all))
      }
    })

    it("one part in full and a slice counted in code points", async () => {
      const id = await sub([assistant("a1", [{ type: "tool-Read", toolCallId: "t", input: {}, state: "output-available", output: "a😀bc" }])])
      expect(await store.part(id, { messageIndex: 0, partIndex: 0 })).toMatchObject({ truncated: false, part: { toolCallId: "t" } })
      expect(await store.part(id, { messageIndex: 0, partIndex: 0, field: "output", offset: 1, length: 2 }))
        .toEqual({ field: "output", text: "😀b", offset: 1, length: 2, totalChars: 4, totalBytes: 7, nextOffset: 3, revision: 0 })
      expect(await store.part(id, { messageIndex: 1, partIndex: 0 })).toBeNull()
    })

    it("sub-chat rows of a chat", async () => {
      const older = await sub([user("u1")], { createdAt: new Date(1_000_000) })
      const newer = await sub(undefined, { createdAt: new Date(2_000_000) })
      const other = await fixture.newChat()
      expect(ids(await store.rowsOfChat(chatId, "created"))).toEqual([older, newer])
      expect(ids(await store.rowsOfChat(chatId)).sort()).toEqual([older, newer].sort())
      expect((await store.latestRowOfChat(chatId))!.id).toBe(newer)
      expect((await store.rowInChat(older, chatId))!.messages).toContain("u1")
      expect(await store.rowInChat(older, other)).toBeUndefined()
      expect(await store.sizeOfFirstInChat(chatId)).toEqual({ id: older, bytes: (await store.head(older))!.bytes })
      expect(await store.chatHasMessages(chatId)).toBe(true)
      expect(await store.chatHasMessages(other)).toBe(false)
      expect(await store.heads([newer, older, newer])).toEqual([
        { id: newer, chatId, mode: "agent", revision: 0, bytes: 2 },
        { id: older, chatId, mode: "agent", revision: 0, bytes: expect.any(Number) },
      ])
    })

    it("the model the newest user message names for a provider", async () => {
      const named = (id: string, model: string, provider: string) => ({ ...user(id), metadata: { model, provider } })
      const id = await sub([named("u1", "opus", "claude-code"), named("u2", "k2", "kimi")])
      expect(await store.modelNamed(id, "claude-code")).toBe("opus")
      expect(await store.modelNamed(id, "codex")).toBeNull()
      await store.append({ subChatId: id, messages: [named("u3", "sonnet", "claude-code")] })
      expect(await store.modelNamed(id, "claude-code")).toBe("sonnet")
    })

    it("derived values are recomputed only after a write", async () => {
      const id = await sub([user("u1")])
      const cache = createTranscriptCache<number>({ derive: (json) => (JSON.parse(json) as unknown[]).length })
      const value = async () => (await store.derive(cache, await store.heads([id]))).get(id)
      expect(await value()).toBe(1)
      expect(await value()).toBe(1)
      expect(cache.stats.reads).toBe(1)
      await store.append({ subChatId: id, messages: [user("u2")], returnMessages: false })
      expect(await value()).toBe(2)
      expect(cache.stats.reads).toBe(2)
    })

    it("remove and removeAll take the transcript with the sub-chat", async () => {
      const id = await sub([user("u1")])
      const other = await sub([user("u2")])
      expect(await store.remove(id)).toBe(true)
      expect(await store.text(id)).toBeUndefined()
      expect(await store.heads([id, other])).toHaveLength(1)
      await store.removeAll()
      expect(await store.rowsOfChat(chatId)).toEqual([])
    })
  })
}
