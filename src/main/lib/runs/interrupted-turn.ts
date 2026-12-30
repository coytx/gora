/**
 * The answer of a turn that a newer message interrupted.
 *
 * A new message supersedes the running turn; its user message is in the
 * transcript before the interrupted turn has saved anything. That turn's
 * partial answer is therefore inserted right after the user message it
 * answers (not appended behind the newer one), marked `metadata.interrupted`.
 * When the engine never returned, the answer is rebuilt from the run's
 * persisted events — the same chunks the viewers saw.
 */
import type Database from "better-sqlite3"
import {
  isEmptyAssistantMessage,
  stampCreatedAt,
  SubChatMessageRevisionConflictError,
  transcriptsSync,
} from "../transcripts/store"
import { stampDeviceActionParts } from "../device/device-action-wire"
import { andThen, runEventLog, syncOnly, type Awaitable } from "./event-log"

export interface InterruptedAnswer {
  id: string
  role: "assistant"
  parts: any[]
  metadata?: Record<string, unknown>
}

/** The message as stored for a turn that did not finish. */
export function markInterrupted<M extends { metadata?: Record<string, unknown> }>(message: M): M {
  return { ...message, metadata: { ...(message.metadata ?? {}), interrupted: true } }
}

/**
 * Insert `message` after the user message it answers. Returns false when
 * there is nothing to store (empty answer) or the message is already there.
 * Without that user message it goes before a trailing user message (the
 * newer turn's), else to the end.
 */
export function insertInterruptedAnswer(
  sqlite: Database.Database,
  input: { subChatId: string; userMessageId: string | null; message: InterruptedAnswer },
): boolean {
  if (isEmptyAssistantMessage(input.message)) return false
  const message = stampCreatedAt(input.message)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = transcriptsSync(sqlite).read(input.subChatId)
    const messages = current.messages as Array<{ id?: unknown; role?: unknown }>
    if (messages.some((message) => message?.id === input.message.id)) return false
    const own = input.userMessageId ? messages.findIndex((message) => message?.id === input.userMessageId) : -1
    const at = own !== -1 ? own + 1 : messages.at(-1)?.role === "user" ? messages.length - 1 : messages.length
    try {
      transcriptsSync(sqlite).replaceCas({
        subChatId: input.subChatId,
        expectedRevision: current.revision,
        messages: [...messages.slice(0, at), message, ...messages.slice(at)],
      })
      return true
    } catch (error) {
      if (!(error instanceof SubChatMessageRevisionConflictError)) throw error
    }
  }
  return false
}

/**
 * The assistant message a run streamed so far, rebuilt from its `run_events`
 * (text, reasoning and tool parts in stream order; a tool whose input never
 * arrived is dropped). Null when the run streamed nothing to show.
 */
export function rebuildAnswerFromRunEvents(sqlite: Database.Database, runId: string): InterruptedAnswer | null {
  return syncOnly(loadAnswerFromRunEvents(sqlite, runId))
}

/** `rebuildAnswerFromRunEvents` for any event log. */
export function loadAnswerFromRunEvents(sqlite: Database.Database, runId: string): Awaitable<InterruptedAnswer | null> {
  return andThen(runEventLog(sqlite).payloads(runId), (payloads) => answerFromPayloads(payloads, runId))
}

function answerFromPayloads(payloads: Iterable<string>, runId: string): InterruptedAnswer | null {
  let id: string | null = null
  let metadata: Record<string, unknown> = {}
  const parts: any[] = []
  const open = new Map<string, { text: string }>()
  const tools = new Map<string, any>()
  const toolPart = (chunk: any) => {
    let part = tools.get(chunk.toolCallId)
    if (!part) {
      part = chunk.dynamic
        ? { type: "dynamic-tool", toolName: chunk.toolName, toolCallId: chunk.toolCallId, state: "input-streaming" }
        : { type: `tool-${chunk.toolName ?? "unknown"}`, toolCallId: chunk.toolCallId, state: "input-streaming" }
      if (chunk.providerExecuted !== undefined) part.providerExecuted = chunk.providerExecuted
      // A subagent tool names the Task call that spawned it, as stream.ts does for normal turns.
      const parent = chunk.providerMetadata?.custom?.parentToolCallId
      if (typeof parent === "string" && parent) part.parentToolCallId = parent
      tools.set(chunk.toolCallId, part)
      parts.push(part)
    }
    return part
  }
  for (const payload of payloads) {
    let chunk: any
    try { chunk = JSON.parse(payload) } catch { continue }
    switch (chunk?.type) {
      case "start":
        if (typeof chunk.messageId === "string" && chunk.messageId) id ??= chunk.messageId
        if (chunk.messageMetadata && typeof chunk.messageMetadata === "object") metadata = { ...metadata, ...chunk.messageMetadata }
        break
      case "message-metadata":
        if (chunk.messageMetadata && typeof chunk.messageMetadata === "object") {
          // `phase` is the live waiting-row hint (Claude), never part of a stored message.
          const { phase: _phase, ...stored } = chunk.messageMetadata as Record<string, unknown>
          metadata = { ...metadata, ...stored }
        }
        break
      case "start-step":
        parts.push({ type: "step-start" })
        break
      case "text-start":
      case "reasoning-start": {
        const part = { type: chunk.type === "text-start" ? "text" : "reasoning", text: "" }
        open.set(`${part.type}:${chunk.id}`, part)
        parts.push(part)
        break
      }
      case "text-delta":
      case "reasoning-delta": {
        const type = chunk.type === "text-delta" ? "text" : "reasoning"
        let part = open.get(`${type}:${chunk.id}`)
        if (!part) {
          part = { type, text: "" } as { text: string }
          open.set(`${type}:${chunk.id}`, part)
          parts.push(part)
        }
        if (typeof chunk.delta === "string") part.text += chunk.delta
        break
      }
      case "text-end":
        open.delete(`text:${chunk.id}`)
        break
      case "reasoning-end":
        open.delete(`reasoning:${chunk.id}`)
        break
      case "tool-input-start":
        if (typeof chunk.toolCallId === "string") toolPart(chunk)
        break
      case "tool-input-available":
        if (typeof chunk.toolCallId === "string") {
          const part = toolPart(chunk)
          Object.assign(part, { state: "input-available", input: chunk.input })
          // The streamed tool-input-start carries no providerMetadata; only this chunk names the parent.
          const parent = chunk.providerMetadata?.custom?.parentToolCallId
          if (!part.parentToolCallId && typeof parent === "string" && parent) part.parentToolCallId = parent
        }
        break
      case "tool-output-available":
        if (tools.has(chunk.toolCallId)) Object.assign(tools.get(chunk.toolCallId), { state: "output-available", output: chunk.output })
        break
      case "tool-output-error":
        if (tools.has(chunk.toolCallId)) Object.assign(tools.get(chunk.toolCallId), { state: "output-error", errorText: chunk.errorText })
        break
    }
  }
  const message: InterruptedAnswer = stampDeviceActionParts({
    id: id ?? crypto.randomUUID(),
    role: "assistant",
    parts: parts.filter((part) => part.state !== "input-streaming"),
    metadata,
  }, runId)
  return isEmptyAssistantMessage(message) ? null : message
}
