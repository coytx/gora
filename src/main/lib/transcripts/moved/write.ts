/**
 * The writes of a moved chat. Each is one transaction of agents.db (so it keeps the atomicity its caller has): the
 * revision and the stream id change in `sub_chats`, the messages wait in `transcript_ops` for `gora-core`.
 */
import type Database from "better-sqlite3"
import { announceMessagesChanged } from "../../workspace-intelligence/messages-changed"
import {
  SubChatMessageRevisionConflictError,
  storedForAppend,
  storedForReplace,
  toUnixSeconds,
} from "../../workspace-intelligence/sub-chat-messages"
import type { AppendInput, AppendResult, ReplaceInput, TranscriptState } from "../store"
import { emptied, movedMark, type MovedMark } from "./mark"
import { withView } from "./replica"
import { kickPump } from "./sidecar"

const has = (input: object, key: string) => Object.prototype.hasOwnProperty.call(input, key)

function revisionOf(db: Database.Database, subChatId: string): number {
  const row = db.prepare("SELECT message_revision AS revision FROM sub_chats WHERE id = ?").get(subChatId) as { revision: number } | undefined
  if (!row) throw new Error(`Sub-chat not found: ${subChatId}`)
  return row.revision
}

function queue(db: Database.Database, subChatId: string, revision: number, kind: "append" | "replace", payload: string, mark: MovedMark): void {
  db.prepare("UPDATE transcript_moved SET count = ?, bytes = ? WHERE sub_chat_id = ?").run(mark.count, mark.bytes, subChatId)
  db.prepare("INSERT INTO transcript_ops (sub_chat_id, revision, kind, payload, at) VALUES (?, ?, ?, ?, ?)")
    .run(subChatId, revision, kind, payload, Date.now())
}

/** UTF-8 size of the list as JSON, from the sizes of its messages. */
const listBytes = (count: number, sum: number) => (count === 0 ? 2 : sum + count + 1)

export function appendMoved(db: Database.Database, input: AppendInput): AppendResult {
  const messages = storedForAppend(db, input.subChatId, input.messages)
  const { revision, appended } = db.transaction(() => {
    const revision = revisionOf(db, input.subChatId) + 1
    const mark = movedMark(db, input.subChatId)!
    const added = withView(db, input.subChatId, (view) => view.additions(messages))
    const count = mark.count + added.length
    const sum = (mark.count === 0 ? 0 : mark.bytes - mark.count - 1) + added.reduce((total, raw) => total + Buffer.byteLength(raw), 0)
    const sets = ["messages = ?", "message_revision = ?", "updated_at = ?"]
    const values: unknown[] = [emptied(count), revision, toUnixSeconds(input.updatedAt)]
    if (has(input, "sessionId")) { sets.push("session_id = ?"); values.push(input.sessionId ?? null) }
    if (has(input, "streamId")) { sets.push("stream_id = ?"); values.push(input.streamId ?? null) }
    if (input.releaseStreamId) { sets.push("stream_id = CASE WHEN stream_id = ? THEN NULL ELSE stream_id END"); values.push(input.releaseStreamId) }
    // The mark first: the row is checked against its count.
    queue(db, input.subChatId, revision, "append", `[${added.join(",")}]`, { count, bytes: listBytes(count, sum) })
    db.prepare(`UPDATE sub_chats SET ${sets.join(", ")} WHERE id = ?`).run(...values, input.subChatId)
    return { revision, appended: added.length }
  }).immediate()
  if (appended > 0) announceMessagesChanged(db, input.subChatId, revision)
  kickPump(db)
  return {
    revision,
    appended,
    // Read only when somebody asks for them.
    get messages() {
      return input.returnMessages === false ? [] : (JSON.parse(withView(db, input.subChatId, (view) => view.text())) as unknown[])
    },
  }
}

export function replaceMoved(db: Database.Database, input: ReplaceInput): TranscriptState {
  const messages = storedForReplace(db, input.subChatId, input.messages)
  const revision = db.transaction(() => {
    const actual = revisionOf(db, input.subChatId)
    if (actual !== input.expectedRevision) throw new SubChatMessageRevisionConflictError(input.subChatId, input.expectedRevision, actual)
    // Messages that did not change are named by their place, not sent again.
    const at = new Map<string, number[]>()
    withView(db, input.subChatId, (view) => view.all()).forEach((raw, index) => {
      const places = at.get(raw)
      if (places) places.push(index)
      else at.set(raw, [index])
    })
    let sum = 0
    const items = messages.map((message) => {
      const raw = JSON.stringify(message) ?? "null"
      sum += Buffer.byteLength(raw)
      const kept = at.get(raw)?.shift()
      return kept === undefined ? `{"m":${raw}}` : String(kept)
    })
    queue(db, input.subChatId, actual + 1, "replace", `[${items.join(",")}]`, { count: items.length, bytes: listBytes(items.length, sum) })
    db.prepare("UPDATE sub_chats SET messages = ?, message_revision = ?, updated_at = ? WHERE id = ?")
      .run(emptied(items.length), actual + 1, toUnixSeconds(input.updatedAt), input.subChatId)
    return actual + 1
  }).immediate()
  announceMessagesChanged(db, input.subChatId, revision)
  kickPump(db)
  return { messages, revision }
}
