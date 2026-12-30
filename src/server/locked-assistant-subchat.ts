/**
 * The hub sub-chat a locked-assistant token is bound to: the phone's own
 * («Экран блокировки», created with `chats.createSubChat`) when it names one,
 * else a fresh one in the hub chat. Anything that is not a hub sub-chat is refused.
 */
import { TRPCError } from "@trpc/server"
import { asc, eq } from "drizzle-orm"
import { chats, getDatabase, subChats } from "../main/lib/db"
import { tm } from "../main/lib/i18n"

export const lockedAssistantSubChatName = () => tm("srvConnection.lockedSubChat.name")

export function resolveLockedAssistantSubChat(subChatId: string | undefined): { chatId: string; subChatId: string } {
  const db = getDatabase()
  if (subChatId) {
    const row = db
      .select({ chatId: subChats.chatId, kind: chats.kind })
      .from(subChats)
      .innerJoin(chats, eq(chats.id, subChats.chatId))
      .where(eq(subChats.id, subChatId))
      .get()
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Unknown sub-chat" })
    if (row.kind !== "hub") throw new TRPCError({ code: "BAD_REQUEST", message: "The lock-screen chat must be a hub sub-chat" })
    return { chatId: row.chatId, subChatId }
  }
  const hub = db.select({ id: chats.id }).from(chats).where(eq(chats.kind, "hub")).orderBy(asc(chats.createdAt)).get()
  if (!hub) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No hub chat on this server" })
  const created = db
    .insert(subChats)
    .values({ chatId: hub.id, name: lockedAssistantSubChatName(), mode: "agent" })
    .returning({ id: subChats.id })
    .get()
  return { chatId: hub.id, subChatId: created.id }
}
