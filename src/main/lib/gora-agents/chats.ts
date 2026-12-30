/**
 * Direct chats with a system agent (`chats.kind = "agent"`), independent of any project. Like the document chat they
 * borrow one synthetic, hidden project row (`<userData>/agents-home`), but each agent has its own real working
 * folder (`<userData>/agents-home/<agent id>`), and the chat is a plain workspace-like chat: it has none of the
 * Home chat's life prompt or memory tools. Several conversations per agent; the agent's engine and model are the
 * sub-chat's defaults.
 */
import { and, desc, eq, isNull } from "drizzle-orm"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { chats, getDatabase, projects, subChats } from "../db"
import { getRuntime } from "../../runtime"
import { getRunRegistry } from "../runs/registry"
import { tm } from "../i18n"
import { readableChatName } from "../../../shared/mention-title"
import { CHAT_KIND_AGENT } from "./prompt"
import { findAgentRow, resolveAgent } from "./store"
import { subChatColumns, transcriptsSync } from "../transcripts/store"

export const AGENTS_HOME_DIR = "agents-home"

export function agentsHomeDir(): string {
  return join(getRuntime().host.paths.userData, AGENTS_HOME_DIR)
}

/** The agent's own working folder. Keyed by id, so renaming the handle does not move it. */
export function agentCwd(agentId: string): string {
  return join(agentsHomeDir(), agentId)
}

export interface AgentConversation {
  chatId: string
  subChatId: string
  name: string | null
  cwd: string
  agentId: string
}

export interface AgentChatSummary {
  id: string
  name: string | null
  agentId: string
  createdAt: number
  updatedAt: number
  archived: boolean
}

/** Conversations made before each took its own name were all titled «Агент · <имя>»: that is no title. */
// i18n-ignore: matches the stored titles of old conversations, not UI text
const LEGACY_SHARED_TITLE = /^(Агент|Agent) · /

/** The conversation's own title: a name the owner gave it, else the one its first message gave the (latest) sub-chat, else none. */
function summary(row: typeof chats.$inferSelect): AgentChatSummary {
  const sub = row.id ? latestSubChat(row.id) : undefined
  return {
    id: row.id,
    // «New Chat» is the sub-chat's placeholder until its first message names it: not a title
    name: readableChatName((row.name && !LEGACY_SHARED_TITLE.test(row.name) ? row.name : null) || (sub?.name && sub.name !== "New Chat" ? sub.name : null)) || null,
    agentId: row.agentId ?? "",
    createdAt: row.createdAt ? row.createdAt.getTime() : 0,
    updatedAt: row.updatedAt ? row.updatedAt.getTime() : 0,
    archived: row.archivedAt != null,
  }
}

function latestSubChat(chatId: string) {
  return getDatabase().select(subChatColumns.withoutTranscript).from(subChats).where(eq(subChats.chatId, chatId)).orderBy(desc(subChats.createdAt)).get()
}

/** The agent's open conversation with no messages at all, or null. */
function emptyConversation(agentId: string): AgentConversation | null {
  const rows = getDatabase().select().from(chats)
    .where(and(eq(chats.kind, CHAT_KIND_AGENT), eq(chats.agentId, agentId), isNull(chats.archivedAt), isNull(chats.deletedAt)))
    .orderBy(desc(chats.updatedAt)).all()
  for (const chat of rows) {
    const subs = getDatabase().select({ id: subChats.id }).from(subChats).where(eq(subChats.chatId, chat.id)).all()
    if (subs.length === 1 && !chat.name && transcriptsSync().isEmpty(subs[0]!.id)) {
      return { chatId: chat.id, subChatId: subs[0]!.id, name: chat.name, cwd: chat.worktreePath ?? agentCwd(agentId), agentId }
    }
  }
  return null
}

function isUnused(row: typeof chats.$inferSelect): boolean {
  if (row.name) return false
  const subs = getDatabase().select({ id: subChats.id }).from(subChats).where(eq(subChats.chatId, row.id)).all()
  return subs.length === 1 && transcriptsSync().isEmpty(subs[0]!.id)
}

/** A new conversation with the agent: a chat row, its first sub-chat (engine and model preset) and the agent's folder. */
export function createAgentConversation(agentIdOrSlug: string, options: { name?: string | null } = {}): AgentConversation {
  const agent = resolveAgent(agentIdOrSlug)
  const db = getDatabase()
  const home = agentsHomeDir()
  const cwd = agentCwd(agent.id)
  mkdirSync(cwd, { recursive: true })
  return db.transaction((tx) => {
    let project = tx.select().from(projects).where(eq(projects.path, home)).get()
    if (!project) project = tx.insert(projects).values({ name: tm("goraAgents.page.title"), path: home }).returning().get()
    const chat = tx.insert(chats).values({
      // No shared «Агент · имя» title: every conversation takes the name of its own first message (the list reads the sub-chat)
      name: options.name ?? null,
      kind: CHAT_KIND_AGENT,
      agentId: agent.id,
      projectId: project!.id,
      worktreePath: cwd,
    }).returning().get()!
    const sub = transcriptsSync().create({
      chatId: chat.id,
      mode: agent.tools.readonly ? "plan" : "agent",
      provider: agent.engine,
      model: agent.engine ? agent.model : null,
    }, tx)
    return { chatId: chat.id, subChatId: sub.id, name: chat.name, cwd, agentId: agent.id }
  })
}

/** The agent's most recent open conversation, or a new one when it has none. */
export function openAgentConversation(agentIdOrSlug: string, options: { fresh?: boolean } = {}): AgentConversation {
  const agent = resolveAgent(agentIdOrSlug)
  if (!options.fresh) {
    const chat = getDatabase().select().from(chats)
      .where(and(eq(chats.kind, CHAT_KIND_AGENT), eq(chats.agentId, agent.id), isNull(chats.archivedAt), isNull(chats.deletedAt)))
      .orderBy(desc(chats.updatedAt)).get()
    const sub = chat ? latestSubChat(chat.id) : undefined
    if (chat && sub) return { chatId: chat.id, subChatId: sub.id, name: chat.name, cwd: chat.worktreePath ?? agentCwd(agent.id), agentId: agent.id }
  }
  // «Новый разговор» reuses a blank one (nothing said yet) instead of piling up empty rows
  return emptyConversation(agent.id) ?? createAgentConversation(agent.id)
}

export function listAgentConversations(agentIdOrSlug: string, options: { archived?: boolean; keep?: string; hideUnused?: boolean } = {}): AgentChatSummary[] {
  const db = getDatabase()
  const agentId = resolveAgentIdLoose(agentIdOrSlug)
  if (!agentId) return []
  const rows = db.select().from(chats)
    .where(and(eq(chats.kind, CHAT_KIND_AGENT), eq(chats.agentId, agentId), isNull(chats.deletedAt)))
    .orderBy(desc(chats.updatedAt)).all()
  // A conversation nobody wrote in yet is not listed: it is only the open blank page
  return rows.filter((row) => (row.archivedAt != null) === !!options.archived).filter((row) => !options.hideUnused || row.id === options.keep || !isUnused(row)).map(summary)
}

/** The agent's id by id or handle, archived agents included (their chats stay listed). */
function resolveAgentIdLoose(idOrSlug: string): string | null {
  return findAgentRow(idOrSlug)?.id ?? null
}

export class AgentChatError extends Error {
  constructor(readonly code: "not_found" | "running", message: string) {
    super(message)
  }
}

function agentChatRow(chatId: string) {
  const row = getDatabase().select().from(chats).where(and(eq(chats.id, chatId), eq(chats.kind, CHAT_KIND_AGENT), isNull(chats.deletedAt))).get()
  if (!row) throw new AgentChatError("not_found", "Agent chat not found")
  return row
}

/** Puts a conversation with an agent away (or brings it back); the transcript stays. */
export function archiveAgentConversation(chatId: string, archived = true): AgentChatSummary {
  agentChatRow(chatId)
  const row = getDatabase().update(chats).set({ archivedAt: archived ? new Date() : null }).where(eq(chats.id, chatId)).returning().get()!
  return summary(row)
}

/**
 * Deletes a conversation with an agent for good (its sub-chats and runs go with it). The agent's working folder is shared by
 * all its conversations and stays. A conversation whose turn is still running is refused: stop it first.
 */
export function deleteAgentConversation(chatId: string): { deleted: boolean } {
  agentChatRow(chatId)
  if (getRunRegistry().listActive().some((run) => run.chatId === chatId)) {
    throw new AgentChatError("running", "This conversation is still answering. Stop it first.")
  }
  return { deleted: getDatabase().delete(chats).where(eq(chats.id, chatId)).run().changes > 0 }
}
