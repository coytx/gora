import { randomUUID } from "node:crypto"
import { getDatabase, getSqlite } from "../db"
import { appendSubChatMessages } from "../workspace-intelligence/sub-chat-messages"
import { getOrchestratorSubChat } from "./repository"

/**
 * A line in the project's main chat that Gora wrote itself (a message delivered
 * to a task, a task that finished cleanly): visible at once, no model turn.
 * Never throws: a status line is a courtesy, not part of the work.
 */
export function postOrchestratorStatus(orchestratorChatId: string, text: string): boolean {
  try {
    const subChat = getOrchestratorSubChat(orchestratorChatId, getDatabase())
    if (!subChat) return false
    appendSubChatMessages(getSqlite(), {
      subChatId: subChat.id,
      // added inside SQLite: a main chat of tens of megabytes is not parsed and written back for one line
      returnMessages: false,
      messages: [{ id: randomUUID(), role: "assistant", parts: [{ type: "text", text }], metadata: { gora: "status", origin: { kind: "agent", status: "info" } } }],
    })
    return true
  } catch (error) {
    console.warn("[project-orchestrator] status line not written:", error instanceof Error ? error.message : error)
    return false
  }
}
