/**
 * What agents.db knows of a chat whose transcript moved to `transcripts.db` (feature `transcripts`):
 *  - `transcript_moved`: the mark, with the message count and the stored size;
 *  - `transcript_ops`: writes not yet in `transcripts.db`, kept in the transaction that made them; a `delete` removes the
 *    copy of a deleted or restored chat, a `drop` one that was made and never marked (noted before it is made);
 *  - `sub_chats.message_revision` stays the revision; `sub_chats.messages` is emptied to a placeholder.
 * The tables exist only once the feature was on; without them every transcript is in `sub_chats`.
 */
import type Database from "better-sqlite3"
import { dirname, join } from "node:path"
import { getSqlite } from "../../db"

export const TRANSCRIPTS_FILE = "transcripts.db"
/** What a moved row with messages holds: not `[]`, so that no query takes the chat for an empty one. */
export const MOVED_PLACEHOLDER = '[{"gora":"moved"}]'
export const MOVED_REFUSAL = "GORA_TRANSCRIPT_MOVED"
export const emptied = (count: number): string => (count > 0 ? MOVED_PLACEHOLDER : "[]")

const SCHEMA = `
CREATE TABLE IF NOT EXISTS transcript_moved (
  sub_chat_id TEXT PRIMARY KEY, count INTEGER NOT NULL, bytes INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS transcript_ops (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, sub_chat_id TEXT NOT NULL, revision INTEGER NOT NULL,
  kind TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS transcript_ops_chat ON transcript_ops (sub_chat_id, seq);
-- Whoever writes a moved row as if it had not moved is refused; nothing would read what it wrote.
CREATE TRIGGER IF NOT EXISTS transcript_moved_kept BEFORE UPDATE OF messages ON sub_chats
WHEN EXISTS (SELECT 1 FROM transcript_moved WHERE sub_chat_id = old.id)
  AND new.messages IS NOT (SELECT CASE WHEN count > 0 THEN '${MOVED_PLACEHOLDER}' ELSE '[]' END FROM transcript_moved WHERE sub_chat_id = old.id)
BEGIN
  SELECT RAISE(ABORT, '${MOVED_REFUSAL}');
END;
CREATE TRIGGER IF NOT EXISTS transcript_moved_gone AFTER DELETE ON sub_chats
WHEN EXISTS (SELECT 1 FROM transcript_moved WHERE sub_chat_id = old.id)
BEGIN
  INSERT INTO transcript_ops (sub_chat_id, revision, kind, payload, at)
    VALUES (old.id, 0, 'delete', '', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  DELETE FROM transcript_moved WHERE sub_chat_id = old.id;
END;
-- A copy not marked (yet) goes at once with its chat: no backup ever held a mark that needs it.
CREATE TRIGGER IF NOT EXISTS transcript_copy_gone AFTER DELETE ON sub_chats
BEGIN
  UPDATE transcript_ops SET at = 0 WHERE sub_chat_id = old.id AND kind = 'drop';
END;
`

/** Only a presence is remembered: another process of this profile may create the tables at any moment. */
const known = new WeakSet<object>()

export function ensureMovedTables(db: Database.Database): void {
  db.exec(SCHEMA)
  known.add(db)
}

/** The handle asked for, else the open profile database; null where there is none (a test's stand-in). */
export function profileDatabase(database?: unknown): Database.Database | null {
  if (database) return database as Database.Database
  try {
    return getSqlite()
  } catch {
    return null
  }
}

export function movedTables(db: Database.Database | null): db is Database.Database {
  if (!db) return false
  if (known.has(db)) return true
  // Not a better-sqlite3 profile (a test's stand-in): there is nothing moved in it.
  if (typeof db.prepare !== "function" || typeof db.transaction !== "function") return false
  let present = false
  try {
    present = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transcript_moved'").get() !== undefined
  } catch { /* a closed database: the next read says so itself */ }
  if (present) known.add(db)
  return present
}

export interface MovedMark {
  count: number
  /** The size of the whole transcript as JSON, what `octet_length(messages)` was. */
  bytes: number
}

export function movedMark(db: Database.Database | null, subChatId: string): MovedMark | undefined {
  if (!movedTables(db)) return undefined
  return db.prepare("SELECT count, bytes FROM transcript_moved WHERE sub_chat_id = ?").get(subChatId) as MovedMark | undefined
}

export const replicaPath = (db: Database.Database): string => join(dirname(db.name), TRANSCRIPTS_FILE)
