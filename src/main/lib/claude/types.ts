import type { ContextReport } from "../../../shared/context-breakdown"
// AI SDK UIMessageChunk format
export type UIMessageChunk =
  // Message lifecycle
  | { type: "start"; messageId?: string }
  | { type: "finish"; messageMetadata?: MessageMetadata }
  | { type: "start-step" }
  | { type: "finish-step" }
  // Text streaming
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  // Reasoning (Extended Thinking)
  | { type: "reasoning"; id: string; text: string }
  | { type: "reasoning-start"; id: string }
  | { type: "reasoning-delta"; id: string; delta: string }
  | { type: "reasoning-end"; id: string }
  // Tool calls
  | { type: "tool-input-start"; toolCallId: string; toolName: string }
  | { type: "tool-input-delta"; toolCallId: string; inputTextDelta: string }
  | {
      type: "tool-input-available"
      toolCallId: string
      toolName: string
      input: unknown
    }
  | { type: "tool-output-available"; toolCallId: string; output: unknown }
  | { type: "tool-output-error"; toolCallId: string; errorText: string }
  // Error & metadata
  | { type: "error"; errorText: string }
  | { type: "auth-error"; errorText: string }
  | { type: "retry-notification"; message: string }
  | {
      type: "ask-user-question"
      toolUseId: string
      /** The broker holds this question for the main agent: no card in the task chat. */
      routed?: boolean
      questions: Array<{
        question: string
        header: string
        options: Array<{ label: string; description: string }>
        multiSelect: boolean
      }>
    }
  | { type: "ask-user-question-timeout"; toolUseId: string }
  | { type: "message-metadata"; messageMetadata: MessageMetadata }
  // Session initialization (MCP servers, plugins, tools)
  | {
      type: "session-init"
      tools: string[]
      mcpServers: MCPServer[]
      plugins: { name: string; path: string }[]
      skills: string[]
    }

export type MCPServerStatus = "connected" | "failed" | "pending" | "needs-auth"

export type MCPServerIcon = {
  src: string
  mimeType?: string
  sizes?: string[]
  theme?: "light" | "dark"
}

export type MCPServer = {
  name: string
  status: MCPServerStatus
  serverInfo?: {
    name: string
    version: string
    icons?: MCPServerIcon[]
  }
  error?: string
}

/**
 * What the engine is really doing while a turn has shown nothing yet (carried by a `message-metadata` chunk,
 * never stored with the message): `tools` = MCP servers still connecting, `request` = the model request is out,
 * `thinking` = the model started a thinking block (its text may be omitted).
 */
export type MessagePhase = "tools" | "request" | "thinking"

export type MessageMetadata = {
  provider?: "claude-code"
  /** Live only: see MessagePhase. */
  phase?: MessagePhase
  sessionId?: string
  sdkMessageUuid?: string // SDK's message UUID for resumeSessionAt (rollback support)
  inputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  outputTokens?: number
  totalTokens?: number
  /** The context of the turn's last model call; 0 after a compaction. */
  contextTokens?: number
  /** The main model's context window as the SDK reported it. */
  modelContextWindow?: number
  /** What the SDK reported about the context after the turn (/context data); absent for an SDK that cannot say. */
  contextReport?: ContextReport
  totalCostUsd?: number
  durationMs?: number
  resultSubtype?: string
  finalTextId?: string
}
