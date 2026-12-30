/** The document chats whose moved transcript is LIKE `needle` (life/document-chat.ts is the one search of this kind). */
import type Database from "better-sqlite3"
import { movedTables } from "./mark"
import { replica } from "./replica"

export function movedChatsMatching(db: Database.Database | null, needle: string): string[] {
  if (!movedTables(db)) return []
  const rows = db.prepare(
    `SELECT s.id, s.chat_id AS chatId FROM transcript_moved m JOIN sub_chats s ON s.id = m.sub_chat_id
       JOIN chats c ON c.id = s.chat_id WHERE c.kind = 'document'`,
  ).all() as Array<{ id: string; chatId: string }>
  if (rows.length === 0) return []
  const stored = replica(db).prepare("SELECT 1 FROM msg m JOIN body b ON b.id = m.id WHERE m.chat = ? AND b.raw LIKE ? ESCAPE '\\' LIMIT 1")
  const waiting = db.prepare("SELECT 1 FROM transcript_ops WHERE sub_chat_id = ? AND payload LIKE ? ESCAPE '\\' LIMIT 1")
  return [...new Set(rows.filter((row) => stored.get(row.id, needle) || waiting.get(row.id, needle)).map((row) => row.chatId))]
}
