import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { migrateDatabase, REPO_MIGRATIONS_DIR } from "../../db/migrate"
import { keepInterruptedEngineAnswers } from "../interrupted"

let sqlite: Database.Database
vi.mock("../../db", async (orig) => ({ ...(await orig<object>()), getSqlite: () => sqlite }))

const RUN = { runId: "run-1", subChatId: "sub", target: "workspace", provider: "claude-code" }
const read = () => JSON.parse((sqlite.prepare("SELECT messages FROM sub_chats WHERE id = 'sub'").get() as { messages: string }).messages) as any[]

beforeEach(() => {
  sqlite = new Database(":memory:")
  migrateDatabase(sqlite, REPO_MIGRATIONS_DIR)
  sqlite.prepare("INSERT INTO projects (id, name, path) VALUES ('p', 'P', '/tmp/p')").run()
  sqlite.prepare("INSERT INTO chats (id, project_id) VALUES ('chat', 'p')").run()
  sqlite.prepare("INSERT INTO sub_chats (id, chat_id, messages) VALUES ('sub', 'chat', ?)")
    .run(JSON.stringify([{ id: "u1", role: "user", parts: [{ type: "text", text: "go" }] }]))
  sqlite.prepare(`INSERT INTO runs (id, client_message_id, request_hash, sub_chat_id, chat_id, target, provider, status, owner_epoch,
    last_seq, input_json, accepted_at, created_at, updated_at, provider_session_id)
    VALUES ('run-1', 'u1', 'h', 'sub', 'chat', 'workspace', 'claude-code', 'interrupted', 0, 3, '{}', 1, 1, 1, 'session-1')`).run()
  const insert = sqlite.prepare("INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES ('run-1', ?, ?, ?, 1)")
  ;[{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "half an answer" }]
    .forEach((chunk, index) => insert.run(index + 1, chunk.type, JSON.stringify(chunk)))
})
afterEach(() => sqlite.close())

describe("the answer of an engine turn cut by a restart", () => {
  it("is put into the chat once, with the session the next turn resumes", () => {
    expect(keepInterruptedEngineAnswers(sqlite, [RUN])).toBe(1)
    expect(keepInterruptedEngineAnswers(sqlite, [RUN])).toBe(0)
    expect(read()).toHaveLength(2)
    expect(read()[1]).toMatchObject({ role: "assistant", parts: [{ type: "text", text: "half an answer" }], metadata: { provider: "claude-code", sessionId: "session-1", interrupted: true } })
  })

  it("is not added next to an answer the turn saved itself", () => {
    const saved = [...read(), { id: "a1", role: "assistant", parts: [{ type: "text", text: "half an answer" }] }]
    sqlite.prepare("UPDATE sub_chats SET messages = ? WHERE id = 'sub'").run(JSON.stringify(saved))
    expect(keepInterruptedEngineAnswers(sqlite, [RUN])).toBe(0)
    expect(read()).toHaveLength(2)
  })
})
