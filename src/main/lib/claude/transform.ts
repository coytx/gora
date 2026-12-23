import type { ContextReport } from "../../../shared/context-breakdown"
import { pickModelContextWindow } from "../../../shared/context-usage"
import type { MCPServer, MCPServerStatus, MessageMetadata, MessagePhase, UIMessageChunk } from "./types";

export function createTransformer(options?: { emitSdkMessageUuid?: boolean }) {
  let textId: string | null = null
  let textStarted = false
  let started = false
  let startTime: number | null = null

  // Track streaming tool calls
  let currentToolCallId: string | null = null
  let currentToolName: string | null = null
  let accumulatedToolInput = ""

  // Track already emitted tool IDs to avoid duplicates
  // (tools can come via streaming AND in the final assistant message)
  const emittedToolIds = new Set<string>()

  // Track the last text block ID for final response marking
  // This is used to identify when there's a "final text" response after tools
  let lastTextId: string | null = null

  // Track parent tool context for nested tools (e.g., Explore agent)
  let currentParentToolUseId: string | null = null

  // Map original toolCallId -> composite toolCallId (for tool-result matching)
  const toolIdMapping = new Map<string, string>()

  // Track compacting system tool for matching status->boundary events
  let lastCompactId: string | null = null
  let compactCounter = 0

  // Background tasks (run_in_background Bash, Monitor) that already have a BackgroundTask part
  const startedTaskIds = new Set<string>()

  // Streaming thinking: one reasoning part per thinking block, started with the block's first text.
  // Ids are unique across the transformers of a run (a follow-up turn, a subagent child share the run's parts).
  const reasoningToken = Math.random().toString(36).slice(2, 7)
  let reasoningCounter = 0
  let reasoningId: string | null = null // the open reasoning part (reasoning-start sent, reasoning-end not yet)
  let accumulatedThinking = ""
  let inThinkingBlock = false // Track if we're currently in a thinking block
  let thinkingStreamed = false // A thinking block already reached the clients through stream events

  // What the clients can show before any content exists: nothing is announced once a part is visible.
  let contentVisible = false
  let announcedPhase: MessagePhase | null = null

  // Track usage from the last main assistant message (exclude sidechain/subagents).
  // This is used for accurate context window display in final metadata.
  let lastMainAssistantUsage: {
    input_tokens: number
    cache_read_input_tokens: number
    cache_creation_input_tokens: number
    output_tokens: number
  } | null = null
  // The model of that call: the result's per-model usage names the window of this one, not of a subagent's.
  let lastMainAssistantModel: string | null = null
  // A compaction rewrote the context and no later model call has measured it yet.
  let contextCompacted = false

  // Helper to create composite toolCallId: "parentId:childId" or just "childId"
  const makeCompositeId = (originalId: string, parentId: string | null): string => {
    if (parentId) return `${parentId}:${originalId}`
    return originalId
  }

  const genId = () => `text-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  const nextReasoningId = () => `reasoning-${reasoningToken}-${++reasoningCounter}`

  /** The phase the CLI is really in, while nothing visible exists yet (a bare envelope chunk: it never ends the first-output watch). */
  function* announcePhase(phase: MessagePhase): Generator<UIMessageChunk> {
    if (contentVisible || announcedPhase === phase) return
    announcedPhase = phase
    yield { type: "message-metadata", messageMetadata: { phase } }
  }

  // Close the open reasoning part (before text or a tool begins, at the end of its block, at the turn's end)
  function* endReasoning(): Generator<UIMessageChunk> {
    if (reasoningId) {
      yield { type: "reasoning-end", id: reasoningId }
      reasoningId = null
    }
  }

  // A whole thinking text that never streamed (the complete assistant message is the only source)
  function* wholeReasoning(text: string): Generator<UIMessageChunk> {
    const id = nextReasoningId()
    contentVisible = true
    yield { type: "reasoning-start", id }
    yield { type: "reasoning-delta", id, delta: text }
    yield { type: "reasoning-end", id }
  }

  // Helper to end current text block
  function* endTextBlock(): Generator<UIMessageChunk> {
    if (textStarted && textId) {
      yield { type: "text-end", id: textId }
      // Track the last text ID for final response marking
      lastTextId = textId
      textStarted = false
      textId = null
    }
  }

  // Background task part: input from task_started (or, for a task this turn did not start, from its notification)
  function* startBackgroundTask(taskId: string, input: Record<string, unknown>): Generator<UIMessageChunk> {
    startedTaskIds.add(taskId)
    yield {
      type: "tool-input-available",
      toolCallId: `bgtask-${taskId}`,
      toolName: "BackgroundTask",
      input: { taskId, ...input },
    }
  }

  // Helper to end current tool input
  function* endToolInput(): Generator<UIMessageChunk> {
    if (currentToolCallId) {
      // Track this tool ID to avoid duplicates from assistant message
      emittedToolIds.add(currentToolCallId)

      let parsedInput = {}
      if (accumulatedToolInput) {
        try {
          parsedInput = JSON.parse(accumulatedToolInput)
        } catch (e) {
          // Stream may have been interrupted mid-JSON (e.g. network error, abort)
          // resulting in incomplete JSON like '{"prompt":"write co'
          console.error("[transform] Failed to parse tool input JSON:", (e as Error).message, "partial:", accumulatedToolInput.slice(0, 120))
          parsedInput = { _raw: accumulatedToolInput, _parseError: true }
        }
      }

      // Emit complete tool call with accumulated input
      yield {
        type: "tool-input-available",
        toolCallId: currentToolCallId,
        toolName: currentToolName || "unknown",
        input: parsedInput,
        providerMetadata: { custom: { startedAt: Date.now(), ...(currentParentToolUseId ? { parentToolCallId: currentParentToolUseId } : {}) } },
      }
      currentToolCallId = null
      currentToolName = null
      accumulatedToolInput = ""
    }
  }

  return function* transform(msg: any): Generator<UIMessageChunk> {

    // Track parent_tool_use_id for nested tools
    // Only update when explicitly present (don't reset on messages without it)
    if (msg.parent_tool_use_id !== undefined) {
      currentParentToolUseId = msg.parent_tool_use_id
    }

    // Emit start once
    if (!started) {
      started = true
      startTime = Date.now()
      yield { type: "start" }
      yield { type: "start-step" }
    }

    // Reset thinking state on new message start to prevent memory leaks
    if (msg.type === "stream_event" && msg.event?.type === "message_start") {
      reasoningId = null
      accumulatedThinking = ""
      inThinkingBlock = false
    }

    // ===== STREAMING EVENTS (token-by-token) =====
    if (msg.type === "stream_event") {
      const event = msg.event
      if (!event) return

      // Text block start
      if (event.type === "content_block_start" && event.content_block?.type === "text") {
        yield* endReasoning()
        yield* endTextBlock()
        yield* endToolInput()
        contentVisible = true
        textId = genId()
        yield { type: "text-start", id: textId }
        textStarted = true
      }

      // Text delta
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
        if (!textStarted) {
          yield* endReasoning()
          yield* endToolInput()
          contentVisible = true
          textId = genId()
          yield { type: "text-start", id: textId }
          textStarted = true
        }
        yield { type: "text-delta", id: textId!, delta: event.delta.text || "" }
      }

      // Content block stop
      if (event.type === "content_block_stop") {
        if (textStarted) {
          yield* endTextBlock()
        }
        if (currentToolCallId) {
          yield* endToolInput()
        }
      }

      // Tool use start (streaming)
      if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
        yield* endReasoning()
        yield* endTextBlock()
        yield* endToolInput()
        contentVisible = true

        const originalId = event.content_block.id || genId()
        currentToolCallId = makeCompositeId(originalId, currentParentToolUseId)
        currentToolName = event.content_block.name || "unknown"
        accumulatedToolInput = ""

        // Store mapping for tool-result lookup
        toolIdMapping.set(originalId, currentToolCallId)

        // Emit tool-input-start for progressive UI
        yield {
          type: "tool-input-start",
          toolCallId: currentToolCallId,
          toolName: currentToolName,
        }
      }

      // Tool input delta
      if (event.delta?.type === "input_json_delta" && currentToolCallId) {
        const partialJson = event.delta.partial_json || ""
        accumulatedToolInput += partialJson

        // Emit tool-input-delta for progressive UI
        yield {
          type: "tool-input-delta",
          toolCallId: currentToolCallId,
          inputTextDelta: partialJson,
        }
      }

      // Thinking content block start. The part starts with the first thinking text: models that omit
      // their thinking (signature only) would otherwise leave an empty «Размышление» part. The block
      // itself is a real sign that the model is thinking, so the wait row can say so.
      if (event.type === "content_block_start" && event.content_block?.type === "thinking") {
        accumulatedThinking = ""
        inThinkingBlock = true
        yield* announcePhase("thinking")
      }
      // Redacted thinking: nothing to show, but the model is thinking all the same.
      if (event.type === "content_block_start" && event.content_block?.type === "redacted_thinking") {
        yield* announcePhase("thinking")
      }

      // Thinking text streams as a reasoning part (signature_delta and redacted data are never shown).
      if (event.delta?.type === "thinking_delta" && inThinkingBlock && event.delta.thinking) {
        const thinkingText = String(event.delta.thinking)
        accumulatedThinking += thinkingText
        if (!reasoningId) {
          yield* endTextBlock()
          yield* endToolInput()
          reasoningId = nextReasoningId()
          contentVisible = true
          yield { type: "reasoning-start", id: reasoningId }
        }
        yield { type: "reasoning-delta", id: reasoningId, delta: thinkingText }
      }

      // Thinking complete (content_block_stop while in thinking block)
      if (event.type === "content_block_stop" && inThinkingBlock) {
        yield* endReasoning()
        // Skip the same block when the complete assistant message repeats it
        thinkingStreamed = true
        accumulatedThinking = ""
        inThinkingBlock = false
      }
    }

    // Track per-turn usage from main assistant messages only.
    // Sidechain/subagent assistant messages have parent_tool_use_id set.
    if (msg.type === "assistant" && msg.message?.usage && msg.parent_tool_use_id == null) {
      lastMainAssistantUsage = {
        input_tokens: msg.message.usage.input_tokens ?? 0,
        cache_read_input_tokens: msg.message.usage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: msg.message.usage.cache_creation_input_tokens ?? 0,
        output_tokens: msg.message.usage.output_tokens ?? 0,
      }
      if (typeof msg.message.model === "string") lastMainAssistantModel = msg.message.model
      contextCompacted = false
    }

    // ===== ASSISTANT MESSAGE (complete, often with tool_use) =====
    // When streaming is enabled, text arrives via stream_event, not here
    if (msg.type === "assistant" && msg.message?.content) {
      for (const block of msg.message.content) {
        // Thinking blocks of the complete message: only when no stream event carried them
        if (block.type === "thinking" && block.thinking) {
          // The complete message can arrive BEFORE content_block_stop, so a block still streaming counts too
          if (thinkingStreamed || inThinkingBlock) continue
          yield* endTextBlock()
          yield* endToolInput()
          yield* wholeReasoning(block.thinking)
        }

        if (block.type === "text") {
          yield* endReasoning()
          yield* endToolInput()

          // Only emit text if we're NOT already streaming (textStarted = false)
          // When includePartialMessages is true, text comes via stream_event
          if (!textStarted) {
            contentVisible = true
            textId = genId()
            yield { type: "text-start", id: textId }
            yield { type: "text-delta", id: textId, delta: block.text }
            yield { type: "text-end", id: textId }
            lastTextId = textId
            textId = null
          }
        }

        if (block.type === "tool_use") {
          yield* endReasoning()
          yield* endTextBlock()
          yield* endToolInput()
          contentVisible = true

          // Skip if already emitted via streaming
          if (emittedToolIds.has(block.id)) {
            continue
          }

          emittedToolIds.add(block.id)

          const compositeId = makeCompositeId(block.id, currentParentToolUseId)

          // Store mapping for tool-result lookup
          toolIdMapping.set(block.id, compositeId)

          yield {
            type: "tool-input-available",
            toolCallId: compositeId,
            toolName: block.name,
            input: block.input,
            providerMetadata: { custom: { startedAt: Date.now(), ...(currentParentToolUseId ? { parentToolCallId: currentParentToolUseId } : {}) } },
          }
        }
      }
    }

    // ===== USER MESSAGE (tool results) =====
    if (msg.type === "user" && msg.message?.content && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        if (block.type === "tool_result") {
          // Lookup composite ID from mapping, fallback to original
          const compositeId = toolIdMapping.get(block.tool_use_id) || block.tool_use_id

          if (block.is_error) {
            yield {
              type: "tool-output-error",
              toolCallId: compositeId,
              errorText: typeof block.content === "string"
                ? block.content
                : JSON.stringify(block.content) ?? String(block.content),
            }
          } else {
            // Try to parse structured data from block.content if it's JSON
            let output = msg.tool_use_result
            if (!output && typeof block.content === 'string') {
              try {
                // Some tool results may have JSON embedded in the string
                const parsed = JSON.parse(block.content)
                if (parsed && typeof parsed === 'object') {
                  output = parsed
                }
              } catch {
                // Not JSON, use raw content
              }
            }
            output = output || block.content

            yield {
              type: "tool-output-available",
              toolCallId: compositeId,
              output,
            }
          }
        }
      }
    }

    // ===== SYSTEM STATUS (compacting, etc.) =====
    if (msg.type === "system") {
      // Session init - extract MCP servers, plugins, tools
      if (msg.subtype === "init") {
        // Map MCP servers with validated status type and additional info
        const mcpServers: MCPServer[] = (msg.mcp_servers || []).map(
          (s: { name: string; status: string; serverInfo?: { name: string; version: string; icons?: { src: string; mimeType?: string; sizes?: string[]; theme?: "light" | "dark" }[] }; error?: string }) => ({
            name: s.name,
            status: (["connected", "failed", "pending", "needs-auth"].includes(
              s.status,
            )
              ? s.status
              : "pending") as MCPServerStatus,
            ...(s.serverInfo && { serverInfo: s.serverInfo }),
            ...(s.error && { error: s.error }),
          }),
        )
        yield {
          type: "session-init",
          tools: msg.tools || [],
          mcpServers,
          plugins: msg.plugins || [],
          skills: msg.skills || [],
        }
        // The CLI is up: an MCP server still connecting is what the first request waits for, else the request is out.
        yield* announcePhase(mcpServers.some((s) => s.status === "pending") ? "tools" : "request")
      }

      // Compacting status - expose as a tool so it becomes a UI message part. The CLI repeats the status every
      // 30 s while one compaction runs: only the first opens a part, the boundary closes it.
      if (msg.subtype === "status" && msg.status === "compacting" && !lastCompactId) {
        // Create unique ID and save for matching with boundary event
        lastCompactId = `compact-${Date.now()}-${compactCounter++}`
        yield {
          type: "tool-input-available",
          toolCallId: lastCompactId,
          toolName: "Compact",
          input: { status: "compacting" },
        }
      }

      // Compact boundary - mark the compacting tool as complete
      if (msg.subtype === "compact_boundary") {
        let compactId = lastCompactId
        // If we didn't receive a compacting status, create a tool invocation now
        if (!compactId) {
          compactId = `compact-${Date.now()}-${compactCounter++}`
          yield {
            type: "tool-input-available",
            toolCallId: compactId,
            toolName: "Compact",
            input: { status: "compacting" },
          }
        }
        yield {
          type: "tool-output-available",
          toolCallId: compactId,
          output: { status: "compacted" },
        }
        lastCompactId = null // Clear for next compacting cycle
        // The context was rewritten: what the last call sent is history. The next call's usage replaces
        // this; a turn that only compacted reports an empty context instead of the pre-compaction size.
        contextCompacted = true
        lastMainAssistantUsage = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }
      }

      // Background task (run_in_background Bash, Monitor) - a synthetic BackgroundTask part, like Compact.
      // The «Фоновые задачи» panel builds shell rows from it; the chat body hides it.
      if (msg.subtype === "task_started" && msg.task_id && !startedTaskIds.has(msg.task_id)) {
        yield* startBackgroundTask(msg.task_id, {
          description: msg.description,
          taskType: msg.task_type,
          toolUseId: msg.tool_use_id,
          startedAt: Date.now(),
        })
      }

      // Task notification - completes the part (one for a task this turn did not start gets its part now)
      if (msg.subtype === "task_notification" && msg.task_id) {
        if (!startedTaskIds.has(msg.task_id)) {
          yield* startBackgroundTask(msg.task_id, { description: msg.summary, toolUseId: msg.tool_use_id })
        }
        yield {
          type: "tool-output-available",
          toolCallId: `bgtask-${msg.task_id}`,
          output: { status: msg.status, summary: msg.summary, outputFile: msg.output_file, finishedAt: Date.now() },
        }
      }
    }

    // ===== RESULT (final) =====
    if (msg.type === "result") {
      currentParentToolUseId = null
      yield* endReasoning()
      yield* endTextBlock()
      yield* endToolInput()

      const resultOutputTokens = msg.usage?.output_tokens
      const fallbackUsage = {
        input_tokens: msg.usage?.input_tokens ?? 0,
        cache_read_input_tokens: msg.usage?.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: msg.usage?.cache_creation_input_tokens ?? 0,
        output_tokens: resultOutputTokens ?? 0,
      }

      // Prefer the last main assistant usage snapshot for context metrics.
      // Fallback to result usage when assistant usage is unavailable.
      const usage = lastMainAssistantUsage ?? fallbackUsage

      const resolvedInputTokens = usage.input_tokens
      const resolvedOutputTokens = resultOutputTokens ?? usage.output_tokens
      const metadata: MessageMetadata = {
        provider: "claude-code",
        sessionId: msg.session_id,
        inputTokens: resolvedInputTokens,
        cacheReadInputTokens: usage.cache_read_input_tokens,
        cacheCreationInputTokens: usage.cache_creation_input_tokens,
        outputTokens: resolvedOutputTokens,
        totalTokens:
          resolvedInputTokens != null && resolvedOutputTokens != null
            ? resolvedInputTokens + resolvedOutputTokens
            : undefined,
        // What the last call of the turn sent (input + cache read + cache creation), not a sum over the turn.
        // Zero from an engine that reports nothing (OpenRouter) stays unset so the meter estimates instead.
        contextTokens: contextTokensOfTurn(lastMainAssistantUsage, contextCompacted),
        modelContextWindow: pickModelContextWindow((msg as { modelUsage?: unknown }).modelUsage, lastMainAssistantModel),
        ...((msg as { contextReport?: ContextReport }).contextReport && { contextReport: (msg as { contextReport?: ContextReport }).contextReport }),
        totalCostUsd: msg.total_cost_usd,
        durationMs: startTime ? Date.now() - startTime : undefined,
        resultSubtype: msg.subtype || "success",
        // Include finalTextId for collapsing tools when there's a final response
        finalTextId: lastTextId || undefined,
      }
      yield { type: "message-metadata", messageMetadata: metadata }
      yield { type: "finish-step" }
      yield { type: "finish", messageMetadata: metadata }
    }
  }
}

/** The last main call's context; an empty reading counts only right after a compaction. */
function contextTokensOfTurn(
  usage: { input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number } | null,
  compacted: boolean,
): number | undefined {
  if (!usage) return undefined
  const tokens = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
  return tokens > 0 || compacted ? tokens : undefined
}
