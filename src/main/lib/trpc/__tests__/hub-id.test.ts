/**
 * chats.hubId / chats.ensureMain({includeMessages:false}): the Hub's id without its transcript (diagnosis cause 2,
 * the phone's 4 MiB frame limit). SQLite: run under Electron's Node.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

describe.skipIf(!process.versions.electron)("hub id without the transcript", () => {
  let profileRoot: string
  let db: typeof import("../../db")
  let caller: any
  const huge = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", parts: [{ type: "text", text: "x".repeat(10_000) }] }))

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-hub-id-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    const { chatsRouter } = await import("../routers/chats")
    const { createHeadlessContext } = await import("../index")
    caller = chatsRouter.createCaller(createHeadlessContext("test"))
  })
  afterAll(() => {
    db.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  it("creates the Hub once, and answers the same id with no transcript however long the Hub is", async () => {
    const first = await caller.hubId()
    expect(first).toMatchObject({ kind: "hub", name: "Main" })
    expect(first.canonicalSubChatId).toBe(first.subChats[0].id)
    db.getSqlite().prepare("UPDATE sub_chats SET messages = ?, message_revision = 7 WHERE id = ?").run(JSON.stringify(huge), first.canonicalSubChatId)

    const light = await caller.hubId()
    expect(light.id).toBe(first.id)
    expect(light.canonicalSubChatId).toBe(first.canonicalSubChatId)
    expect(Buffer.byteLength(JSON.stringify(light))).toBeLessThan(2_000)
    expect(light.subChats[0]).toMatchObject({ id: first.canonicalSubChatId, messageRevision: 7, messageCount: null, messages: "[]" })

    // the old shape is unchanged for the desktop: the whole transcript
    const full = await caller.ensureMain()
    expect(full.id).toBe(first.id)
    expect(JSON.parse(full.subChats[0].messages)).toHaveLength(300)
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(3_000_000)

    // the light flavour of ensureMain is the same as hubId
    const lightMain = await caller.ensureMain({ includeMessages: false })
    expect(lightMain.id).toBe(first.id)
    expect(lightMain.subChats[0].messages).toBe("[]")
    expect(Buffer.byteLength(JSON.stringify(lightMain))).toBeLessThan(5_000)
  })
})
