/**
 * Taking messages out of a chat: delete, keep-but-hide-from-the-agent, start over.
 *
 * Every chat kind keeps its messages in `sub_chats.messages` (project main chat, task, workspace, Home, document and
 * agent chats alike), so one service covers all of them. What an engine may remember lives in three more places, which
 * this module keeps in step, because a message the owner removed must not come back through any of them:
 *
 *  1. The provider session. Claude Code resumes a CLI session, ACP agents (Kimi, Codex, ...) resume with loadSession and
 *     keep a live process per sub-chat: both still hold the removed text. After any change the resume anchors
 *     (`metadata.sessionId`, `shouldResume`, `shouldForkResume`, `sub_chats.session_id`, `runs.provider_session_id`)
 *     are dropped and the live agent process is closed, so the next turn starts a fresh session. That session gets the
 *     remaining transcript through the ordinary handoff (engines/handoff.ts), which skips `contextExcluded` messages,
 *     plus one short note that the owner removed messages. API agents replay the transcript, which also skips them.
 *  2. Files that carry the transcript: the `chat-history-*.md` copies a handoff leaves next to the chat's pasted
 *     files, and (for a real delete) the Claude CLI session files of the dropped sessions.
 *  3. Context state keyed by session: what an ACP session was told (`acp_turn_context:`, `hub_acp_turn:`).
 *
 * A turn that is running is never edited: the caller is told to stop it first. A delete keeps the removed messages
 * for UNDO_MS in the key/value store so «Отменить» works, then purges them.
 */
import { randomUUID } from "node:crypto"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import {
  CONTEXT_EXCLUDED_KEY,
  clearedMarkerKey,
  SESSION_ANCHOR_KEYS,
  isContextExcluded,
  turnRange,
} from "../../../shared/chat-context"
import { getRuntime } from "../../runtime"
import { getSqlite } from "../db"
import { kv, type KvSqlite } from "../db/kv"
import { clearAcpTurnState } from "../life/hub-acp-turn-state"
import { clearAcpContextState } from "../engines/acp/turn-prompt"
import { getRunRegistry } from "../runs/registry"
import { clearHistoryNote, writeHistoryNote } from "./note"
import { SubChatMessageRevisionConflictError, transcriptsSync } from "../transcripts/store"

/** How long «Отменить» works after a delete. */
export const UNDO_MS = 10_000
/** The purge runs a little after the window, so a click at the last second still finds its data. */
const PURGE_GRACE_MS = 2_000
const UNDO_PREFIX = "chat_history_undo:"
const MAX_CONFLICT_RETRIES = 3

export type ChatHistoryErrorCode = "BUSY" | "NOT_FOUND" | "CONFLICT" | "EXPIRED" | "EMPTY"

export class ChatHistoryError extends Error {
  constructor(readonly code: ChatHistoryErrorCode, message: string) {
    super(message)
    this.name = "ChatHistoryError"
  }
}

type Message = { id?: unknown; role?: unknown; metadata?: unknown; [key: string]: unknown }

const idOf = (message: Message): string | null => (typeof message?.id === "string" ? message.id : null)

export interface ChatHistoryResult {
  revision: number
  /** Ids no longer in the transcript. */
  removedIds: string[]
  /** Messages whose metadata changed (the exclusion mark, dropped resume anchors): a client patches its copy with these. */
  updated: Array<{ id: string; metadata: Record<string, unknown> }>
  /** Present for a change the owner can take back for a few seconds. */
  undo?: { token: string; kind: "delete" | "restart"; expiresAt: number }
}

export interface ChatHistoryDeps {
  sqlite?: ReturnType<typeof getSqlite>
  isBusy?: (subChatId: string) => boolean
  now?: () => number
  /** Closes the live provider process of the sub-chat (ACP); no-op without one. */
  closeProvider?: (subChatId: string) => Promise<void> | void
  /** Folder of the Claude CLI session files (`<root>/<owner>/projects/<cwd>/<session>.jsonl`) and of the handoff copies. */
  sessionsRoot?: () => string
  /** Schedules the purge of an undo record (tests run it by hand). */
  setTimer?: (run: () => void, ms: number) => void
}

function resolve(deps: ChatHistoryDeps) {
  return {
    sqlite: (deps.sqlite ?? getSqlite()) as ReturnType<typeof getSqlite>,
    isBusy: deps.isBusy ?? ((subChatId: string) => getRunRegistry().isActive(subChatId)),
    now: deps.now ?? Date.now,
    closeProvider: deps.closeProvider ?? closeAcpProvider,
    sessionsRoot: deps.sessionsRoot ?? (() => getRuntime().host.paths.claudeSessions),
    setTimer: deps.setTimer ?? ((run: () => void, ms: number) => { const timer = setTimeout(run, ms); timer.unref?.() }),
  }
}

async function closeAcpProvider(subChatId: string): Promise<void> {
  try {
    const { cleanupSubChatProvider } = await import("../engines/acp/provider")
    await cleanupSubChatProvider(subChatId)
  } catch (error) {
    console.warn("[chat-history] closing the agent process failed:", error)
  }
}

// ── The change itself ───────────────────────────────────────────────────────

interface Plan {
  messages: Message[]
  removed: Array<{ index: number; message: Message }>
  /** Ids this change newly marked as excluded (so undo can lift exactly those). */
  marked: string[]
}

type Mutator = (messages: Message[]) => Plan

function withoutAnchors(message: Message): { message: Message; changed: boolean } {
  const metadata = message.metadata
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return { message, changed: false }
  const record = metadata as Record<string, unknown>
  if (!SESSION_ANCHOR_KEYS.some((key) => key in record)) return { message, changed: false }
  const next = { ...record }
  for (const key of SESSION_ANCHOR_KEYS) delete next[key]
  return { message: { ...message, metadata: next }, changed: true }
}

function assertIdle(subChatId: string, d: ReturnType<typeof resolve>): void {
  if (d.isBusy(subChatId)) throw new ChatHistoryError("BUSY", "A turn is running in this chat: stop it first.")
}

/** Run `mutate` on the current transcript and write it back with a revision CAS (retried when another writer got in). */
function applyChange(subChatId: string, d: ReturnType<typeof resolve>, mutate: Mutator): {
  plan: Plan
  revision: number
  before: Message[]
  after: Message[]
} {
  for (let attempt = 0; ; attempt += 1) {
    let state
    try {
      state = transcriptsSync(d.sqlite).read(subChatId)
    } catch {
      throw new ChatHistoryError("NOT_FOUND", "Chat not found.")
    }
    const before = state.messages as Message[]
    const plan = mutate(before)
    // Drop the resume anchors of EVERY message: a session that saw the removed text must not be resumed.
    const after = plan.messages.map((message) => withoutAnchors(message).message)
    try {
      const written = transcriptsSync(d.sqlite).replaceCas({ subChatId, expectedRevision: state.revision, messages: after })
      return { plan, revision: written.revision, before, after: written.messages as Message[] }
    } catch (error) {
      if (error instanceof SubChatMessageRevisionConflictError && attempt < MAX_CONFLICT_RETRIES) continue
      if (error instanceof SubChatMessageRevisionConflictError) {
        throw new ChatHistoryError("CONFLICT", "The chat changed meanwhile: try again.")
      }
      throw error
    }
  }
}

function metadataPatches(before: Message[], after: Message[]): ChatHistoryResult["updated"] {
  const beforeById = new Map<string, string>()
  for (const message of before) {
    const id = idOf(message)
    if (id) beforeById.set(id, JSON.stringify(message.metadata ?? null))
  }
  const updated: ChatHistoryResult["updated"] = []
  for (const message of after) {
    const id = idOf(message)
    if (!id) continue
    const was = beforeById.get(id)
    const now = JSON.stringify(message.metadata ?? null)
    if (was !== undefined && was !== now) {
      const metadata = message.metadata && typeof message.metadata === "object" && !Array.isArray(message.metadata) ? (message.metadata as Record<string, unknown>) : {}
      updated.push({ id, metadata })
    }
  }
  return updated
}

// ── The engine side: sessions, copies of the transcript, remembered context ──

function removeFiles(paths: string[]): void {
  for (const path of paths) {
    try { rmSync(path, { force: true }) } catch { /* best effort: a file that stays is never resumed */ }
  }
}

/** `chat-history-*.md` copies of the transcript a handoff left next to the chat's pasted files. */
function handoffCopies(root: string, subChatId: string): string[] {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(subChatId)) return []
  const dir = join(root, subChatId, "pasted")
  try {
    return readdirSync(dir).filter((name) => /^chat-history-[0-9a-f]+\.md$/.test(name)).map((name) => join(dir, name))
  } catch {
    return []
  }
}

/** Claude CLI session files of the given sessions, under the sub-chat's own folder and its chat's. */
function claudeSessionFiles(root: string, owners: string[], sessionIds: string[]): string[] {
  const wanted = sessionIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id))
  if (wanted.length === 0) return []
  const files: string[] = []
  for (const owner of owners) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(owner)) continue
    const projects = join(root, owner, "projects")
    if (!existsSync(projects)) continue
    try {
      for (const cwd of readdirSync(projects)) {
        for (const id of wanted) {
          const file = join(projects, cwd, `${id}.jsonl`)
          if (existsSync(file)) files.push(file)
        }
      }
    } catch { /* unreadable folder: nothing to purge */ }
  }
  return files
}

async function resetEngineContext(
  subChatId: string,
  d: ReturnType<typeof resolve>,
  options: { droppedSessions: string[]; purge: boolean; note: "removed" | "restarted" },
): Promise<void> {
  const row = d.sqlite.prepare("SELECT chat_id, session_id FROM sub_chats WHERE id = ?").get(subChatId) as
    | { chat_id: string; session_id: string | null }
    | undefined
  const sessionIds = new Set(options.droppedSessions)
  if (row?.session_id) sessionIds.add(row.session_id)
  const runRows = d.sqlite
    .prepare("SELECT DISTINCT provider_session_id AS id FROM runs WHERE sub_chat_id = ? AND target != 'subagent' AND provider_session_id IS NOT NULL")
    .all(subChatId) as Array<{ id: string }>
  for (const run of runRows) sessionIds.add(run.id)
  // The resume anchors in the database: the stored session id and the sessions the runs of this chat recorded.
  d.sqlite.prepare("UPDATE sub_chats SET session_id = NULL WHERE id = ?").run(subChatId)
  d.sqlite.prepare("UPDATE runs SET provider_session_id = NULL WHERE sub_chat_id = ? AND target != 'subagent' AND provider_session_id IS NOT NULL").run(subChatId)
  // The live agent process still holds the old conversation in memory.
  await d.closeProvider(subChatId)
  // What an ACP session was told is keyed by the session that is gone now.
  try { clearAcpContextState(subChatId, d.sqlite) } catch { /* optional */ }
  try { clearAcpTurnState(subChatId, d.sqlite) } catch { /* optional */ }
  // Files that hold the transcript.
  const root = d.sessionsRoot()
  removeFiles(handoffCopies(root, subChatId))
  if (options.purge) removeFiles(claudeSessionFiles(root, [subChatId, ...(row?.chat_id ? [row.chat_id] : [])], [...sessionIds]))
  // The next turn tells the fresh session why the history is shorter (cleared when an answer is saved).
  writeHistoryNote(subChatId, options.note, d.now(), d.sqlite)
}

function droppedSessionIds(before: Message[]): string[] {
  const ids: string[] = []
  for (const message of before) {
    const metadata = message.metadata
    if (metadata && typeof metadata === "object" && typeof (metadata as { sessionId?: unknown }).sessionId === "string") ids.push((metadata as { sessionId: string }).sessionId)
  }
  return ids
}

// ── Undo bookkeeping ────────────────────────────────────────────────────────

interface UndoRecord {
  subChatId: string
  kind: "delete" | "restart"
  expiresAt: number
  removed: Array<{ index: number; message: Message }>
  marked: string[]
}

function purgeExpired(d: ReturnType<typeof resolve>): void {
  try {
    for (const entry of kv.listPrefix(UNDO_PREFIX, {}, d.sqlite)) {
      let record: UndoRecord | null = null
      try { record = entry.value ? (JSON.parse(entry.value) as UndoRecord) : null } catch { record = null }
      if (!record || record.expiresAt + PURGE_GRACE_MS <= d.now()) kv.remove(entry.key, d.sqlite)
    }
  } catch { /* a sweep that fails runs again next time */ }
}

function keepForUndo(d: ReturnType<typeof resolve>, record: Omit<UndoRecord, "expiresAt">): { token: string; kind: UndoRecord["kind"]; expiresAt: number } {
  purgeExpired(d)
  const token = randomUUID()
  const expiresAt = d.now() + UNDO_MS
  kv.setJson(`${UNDO_PREFIX}${token}`, { ...record, expiresAt } satisfies UndoRecord, d.sqlite)
  d.setTimer(() => { try { kv.remove(`${UNDO_PREFIX}${token}`, d.sqlite) } catch { /* closed database */ } }, UNDO_MS + PURGE_GRACE_MS)
  return { token, kind: record.kind, expiresAt }
}

// ── Public operations ───────────────────────────────────────────────────────

/**
 * Delete messages. `scope: "pair"` widens each message to its whole turn (the owner message and every answer it
 * produced); `"message"` deletes exactly the ones named.
 */
export async function deleteMessages(
  input: { subChatId: string; messageIds: string[]; scope: "message" | "pair" },
  deps: ChatHistoryDeps = {},
): Promise<ChatHistoryResult> {
  const d = resolve(deps)
  assertIdle(input.subChatId, d)
  const wanted = new Set(input.messageIds)
  const result = applyChange(input.subChatId, d, (messages) => {
    const drop = new Set<number>()
    messages.forEach((message, index) => {
      const id = idOf(message)
      if (!id || !wanted.has(id)) return
      if (input.scope === "pair") {
        const range = turnRange(messages as Array<{ role?: unknown }>, index)
        if (range) for (let i = range.start; i < range.end; i += 1) drop.add(i)
      } else {
        drop.add(index)
      }
    })
    if (drop.size === 0) throw new ChatHistoryError("EMPTY", "Those messages are no longer in the chat.")
    return {
      messages: messages.filter((_, index) => !drop.has(index)),
      removed: [...drop].sort((a, b) => a - b).map((index) => ({ index, message: messages[index]! })),
      marked: [],
    }
  })
  await resetEngineContext(input.subChatId, d, { droppedSessions: droppedSessionIds(result.before), purge: true, note: "removed" })
  const removedIds = result.plan.removed.map((entry) => idOf(entry.message)).filter((id): id is string => !!id)
  const undo = keepForUndo(d, { subChatId: input.subChatId, kind: "delete", removed: result.plan.removed, marked: [] })
  return { revision: result.revision, removedIds, updated: metadataPatches(result.before, result.after), undo }
}

/** Take messages out of the agent's context (`inContext: false`) or put them back; they stay in the transcript. */
export async function setMessagesInContext(
  input: { subChatId: string; messageIds: string[]; inContext: boolean },
  deps: ChatHistoryDeps = {},
): Promise<ChatHistoryResult> {
  const d = resolve(deps)
  assertIdle(input.subChatId, d)
  const wanted = new Set(input.messageIds)
  const result = applyChange(input.subChatId, d, (messages) => {
    let touched = 0
    const next = messages.map((message) => {
      const id = idOf(message)
      if (!id || !wanted.has(id) || isContextExcluded(message) === !input.inContext) return message
      touched += 1
      return setExcluded(message, !input.inContext)
    })
    if (touched === 0) throw new ChatHistoryError("EMPTY", "Nothing to change.")
    return { messages: next, removed: [], marked: [] }
  })
  await resetEngineContext(input.subChatId, d, { droppedSessions: droppedSessionIds(result.before), purge: false, note: "removed" })
  return { revision: result.revision, removedIds: [], updated: metadataPatches(result.before, result.after) }
}

function setExcluded(message: Message, excluded: boolean): Message {
  const metadata = message.metadata && typeof message.metadata === "object" && !Array.isArray(message.metadata) ? { ...(message.metadata as Record<string, unknown>) } : {}
  if (excluded) metadata[CONTEXT_EXCLUDED_KEY] = true
  else delete metadata[CONTEXT_EXCLUDED_KEY]
  return { ...message, metadata }
}

/**
 * Clear the chat. `restart`: the history stays visible, dimmed, and the agent does not remember it (every message
 * is marked out of the context). `delete`: the whole history is removed. Both can be taken back for a few seconds.
 */
export async function clearChat(
  input: { subChatId: string; mode: "restart" | "delete" },
  deps: ChatHistoryDeps = {},
): Promise<ChatHistoryResult> {
  const d = resolve(deps)
  assertIdle(input.subChatId, d)
  const result = applyChange(input.subChatId, d, (messages) => {
    if (messages.length === 0) throw new ChatHistoryError("EMPTY", "The chat is already empty.")
    if (input.mode === "delete") {
      return { messages: [], removed: messages.map((message, index) => ({ index, message })), marked: [] }
    }
    const marked: string[] = []
    const next = messages.map((message) => {
      if (isContextExcluded(message)) return message
      const id = idOf(message)
      if (id) marked.push(id)
      return setExcluded(message, true)
    })
    if (marked.length === 0 && next.every(isContextExcluded)) throw new ChatHistoryError("EMPTY", "The chat is already started over.")
    return { messages: next, removed: [], marked }
  })
  await resetEngineContext(input.subChatId, d, { droppedSessions: droppedSessionIds(result.before), purge: input.mode === "delete", note: "restarted" })
  if (input.mode === "delete") kv.setJson(clearedMarkerKey(input.subChatId), Date.now(), d.sqlite)
  const removedIds = result.plan.removed.map((entry) => idOf(entry.message)).filter((id): id is string => !!id)
  const undo = keepForUndo(d, { subChatId: input.subChatId, kind: input.mode === "delete" ? "delete" : "restart", removed: result.plan.removed, marked: result.plan.marked })
  return { revision: result.revision, removedIds, updated: metadataPatches(result.before, result.after), undo }
}

/** Take back a delete or a restart while its window is open. */
export async function undoChange(
  input: { token: string },
  deps: ChatHistoryDeps = {},
): Promise<ChatHistoryResult & { restored: Message[]; subChatId: string }> {
  const d = resolve(deps)
  const key = `${UNDO_PREFIX}${input.token}`
  const record = kv.getJson<UndoRecord>(key, d.sqlite)
  if (!record || record.expiresAt + PURGE_GRACE_MS <= d.now()) {
    kv.remove(key, d.sqlite)
    throw new ChatHistoryError("EXPIRED", "It is too late to undo this.")
  }
  assertIdle(record.subChatId, d)
  const restored: Message[] = []
  const marked = new Set(record.marked)
  const result = applyChange(record.subChatId, d, (messages) => {
    restored.length = 0
    const present = new Set(messages.map(idOf).filter((id): id is string => !!id))
    let next = messages.map((message) => {
      const id = idOf(message)
      return id && marked.has(id) ? setExcluded(message, false) : message
    })
    for (const entry of record.removed) {
      const id = idOf(entry.message)
      if (id && present.has(id)) continue
      next = [...next.slice(0, Math.min(entry.index, next.length)), entry.message, ...next.slice(Math.min(entry.index, next.length))]
      restored.push(entry.message)
    }
    return { messages: next, removed: [], marked: [] }
  })
  // Whatever the engine's session holds now is stale again: start a fresh one from the restored transcript.
  await resetEngineContext(record.subChatId, d, { droppedSessions: droppedSessionIds(result.before), purge: false, note: "removed" })
  kv.remove(key, d.sqlite)
  // The restored text is back in the context: no note about removed messages.
  clearHistoryNote(record.subChatId, d.sqlite)
  return { revision: result.revision, removedIds: [], updated: metadataPatches(result.before, result.after), restored, subChatId: record.subChatId }
}
