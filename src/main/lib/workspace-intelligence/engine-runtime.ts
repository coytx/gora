import {
  extractPersistedAssistantTurn,
  normalizeWorkspaceTurnCompleted,
  workspaceTurnCompleted,
  type WorkspaceTurnCompletedEvent,
  type WorkspaceTurnCompletedInput,
  type WorkspaceTurnEngine,
} from "./turn-events"

/**
 * Extra per-workspace engine context (e.g. the project orchestrator guide for
 * project chats and the task brief for task chats). Contributors must not
 * throw; failures are logged and skipped.
 */
export type WorkspaceEngineContextContributor = (input: {
  workspaceId: string
}) => Promise<string> | string

const engineContextContributors = new Set<WorkspaceEngineContextContributor>()

export function registerWorkspaceEngineContextContributor(
  contributor: WorkspaceEngineContextContributor,
): () => void {
  engineContextContributors.add(contributor)
  return () => {
    engineContextContributors.delete(contributor)
  }
}

async function resolveContributedContext(workspaceId: string): Promise<string> {
  const parts: string[] = []
  for (const contributor of engineContextContributors) {
    try {
      const text = await contributor({ workspaceId })
      if (text) parts.push(text)
    } catch (error) {
      console.warn("[workspace] context contributor failed:", error)
    }
  }
  return parts.join("\n\n")
}

export type ClaudeSystemPrompt =
  | string
  | {
      type: "preset"
      preset: "claude_code"
      append?: string
    }

export interface WorkspaceSystemMessage {
  role: "system"
  content: string
}

/**
 * Per-workspace engine context: only the registered contributors (project
 * orchestrator guide, task brief). The Hub gets none of it; its own context
 * comes from `prepareHubContext`. `query`, `sessionId` and `memoryMaxChars`
 * are accepted for the engine routers' call sites and unused.
 */
export async function resolveWorkspaceEngineContext(input: {
  workspaceId: string
  isHub: boolean
  query?: string
  sessionId?: string
  memoryMaxChars?: number
}): Promise<string> {
  if (input.isHub) return ""
  return resolveContributedContext(input.workspaceId)
}

export function buildClaudeWorkspaceSystemPrompt(
  systemPrompt: ClaudeSystemPrompt,
  context: string,
): ClaudeSystemPrompt {
  if (!context) return systemPrompt
  if (typeof systemPrompt === "string") {
    return `${systemPrompt}\n\n${context}`
  }
  return {
    ...systemPrompt,
    append: `${systemPrompt.append ?? ""}\n\n${context}`.trim(),
  }
}

export function buildAcpWorkspaceMessages<T>(
  messages: T[],
  context: string,
): Array<T | WorkspaceSystemMessage> {
  if (!context) return messages
  return [{ role: "system", content: context }, ...messages]
}

export function buildCodexWorkspaceMessages<T>(
  messages: T[],
  context: string,
): Array<T | WorkspaceSystemMessage> {
  if (!context) return messages
  return [{ role: "system", content: context }, ...messages]
}

export function publishPersistedWorkspaceTurn(input: {
  workspaceId: string
  subChatId: string
  engine: WorkspaceTurnEngine
  userText?: string
  assistantMessage: unknown
  persisted: boolean
  authoritative: boolean
  successful: boolean
  aborted: boolean
  isHub: boolean
  publish?: (
    input: WorkspaceTurnCompletedInput,
  ) => WorkspaceTurnCompletedEvent | void
}): boolean {
  // The event is published to in-process subscribers (none today). It is not stored:
  // nothing read the stored copy, which repeated every answer and tool output of the chat.
  if (
    !input.persisted ||
    !input.authoritative ||
    !input.successful ||
    input.aborted ||
    input.isHub
  ) {
    return false
  }
  const persistedTurn = extractPersistedAssistantTurn(input.assistantMessage)
  const event = normalizeWorkspaceTurnCompleted({
    workspaceId: input.workspaceId,
    subChatId: input.subChatId,
    turnId: persistedTurn.turnId,
    engine: input.engine,
    userText: input.userText,
    assistantText: persistedTurn.assistantText,
    toolResults: persistedTurn.toolResults,
  })
  ;(input.publish ?? workspaceTurnCompleted)(event)
  return true
}
