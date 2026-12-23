import { and, desc, eq, isNull } from "drizzle-orm"
import type { ReasoningSelection } from "../../../shared/model-config"
import { getDatabase, runs } from "../db"
import { taskChatSelection } from "../../../shared/task-effort"
import { getTaskByChat } from "./repository"

/**
 * The reasoning selection the owner last ran this chat with on this provider. The composer's choice is kept on
 * the client, so a turn the server starts itself (a task report) takes it from the owner's own newest turn.
 */
export function lastOwnerReasoning(subChatId: string, provider: string): ReasoningSelection | undefined {
  try {
    const rows = getDatabase().select({ inputJson: runs.inputJson }).from(runs)
      .where(and(eq(runs.subChatId, subChatId), eq(runs.provider, provider), isNull(runs.parentRunId)))
      .orderBy(desc(runs.createdAt)).limit(20).all()
    for (const row of rows) {
      const input = JSON.parse(row.inputJson)?.input as { origin?: unknown; reasoning?: ReasoningSelection } | undefined
      if (input && !input.origin) return input.reasoning
    }
  } catch {
    // No history to go by: the provider's own default.
  }
  return undefined
}

/**
 * The stored effort of the project task this chat belongs to, as the turn's
 * selection when the turn names none (the owner typed into the task chat, a
 * client that sends no level). The runner's own turns pass the effort
 * themselves. Undefined for any other chat, another sub-chat or provider.
 */
export function taskChatReasoning(chatId: string, subChatId: string, provider: string): ReasoningSelection | undefined {
  try {
    return taskChatSelection(getTaskByChat(chatId), subChatId, provider)
  } catch {
    return undefined
  }
}
