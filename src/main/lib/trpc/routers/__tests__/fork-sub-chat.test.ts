import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

describe.skipIf(!process.versions.electron)("chats.forkSubChat and engine sessions", () => {
  let profileRoot: string
  let db: typeof import("../../../db")

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-fork-"))
    const { installRuntime } = await import("../../../../runtime")
    const { createTestRuntime } = await import("../../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../../db")
    db.initDatabase()
  })
  afterAll(() => {
    db?.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  it("keeps only Claude's session ids: another engine's fork must not write into the source's session", async () => {
    const { chatsRouter } = await import("../chats")
    const answer = (id: string, provider: string) => ({ id, role: "assistant", parts: [{ type: "text", text: id }], metadata: { provider, sessionId: `session-${id}` } })
    db.getDatabase().insert(db.projects).values({ id: "p", name: "P", path: "/tmp/fork-project" }).run()
    db.getDatabase().insert(db.chats).values({ id: "c", name: "C", projectId: "p" }).run()
    db.getDatabase().insert(db.subChats).values({ id: "s", chatId: "c", messages: JSON.stringify([answer("claude", "claude-code"), answer("kimi", "kimi"), answer("codex", "codex")]) }).run()
    const caller = chatsRouter.createCaller({ getWindow: () => null, identity: { kind: "internal", source: "test" } } as never)
    const { subChat } = await caller.forkSubChat({ subChatId: "s", messageId: "codex" })
    expect(JSON.parse(subChat.messages).map((message: any) => message.metadata.sessionId)).toEqual(["session-claude", undefined, undefined])
  })
})
