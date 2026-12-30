/**
 * Streaming stage of a Claude turn: run `query()`, transform SDK messages
 * into UIMessageChunks, accumulate the assistant message (parts + metadata),
 * categorise SDK/stream errors and retry transient policy rejections.
 * Persistence is the adapter's (through the pipeline); this stage only
 * reports how the stream ended and what it accumulated.
 */
import { readContextReport } from "../../claude/context-report"
import { getRuntime } from "../../../runtime"
import { logRawClaudeMessage, type createTransformer, type UIMessageChunk } from "../../claude"
import { persistClaudeToolError } from "../../claude/tool-errors"
import type { Logger } from "../../log"
import type { RunEngineContext } from "../../runs/registry"
import { limitErrorDebugInfo } from "../../usage-limits/errors"
import { recordClaudeRateLimitEvent } from "../../usage-limits/runtime"
import { isRequestedCancel } from "../../runs/cancel-intent"
import type { ClaudeLiveTasks, ClaudeStreamTail } from "./background-tail"
import { capAccumulatedToolPart, createTextBudget, takeText, type TextBudget } from "../../runs/run-memory"

export interface ClaudeAccumulator {
  parts: any[]
  currentText: string
  metadata: Record<string, any>
  chunkCount: number
  lastChunkType: string
  /** Size of the text and reasoning accumulated so far (bounded, run-memory.ts). */
  textBudget: TextBudget
}

export function createClaudeAccumulator(): ClaudeAccumulator {
  return { parts: [], currentText: "", metadata: { provider: "claude-code" }, chunkCount: 0, lastChunkType: "", textBudget: createTextBudget() }
}

/** Flush buffered text into a part (the end of a stream or an abort). */
export function flushAccumulatedText(state: ClaudeAccumulator): void {
  if (state.currentText.trim()) {
    state.parts.push({ type: "text", text: state.currentText })
    state.currentText = ""
  }
}

/** Latency marks of a turn (ms from start): first thinking, first text and first sentence — what a voice turn waits for. */
export function createLatencyMarks(log: Logger, startedAt: number) {
  const marks: { thinking?: number; text?: number; sentence?: number } = {}
  let firstText = ""
  return (chunk: UIMessageChunk) => {
    const c = chunk as { type?: string; toolName?: string; delta?: string }
    if (c.type === "reasoning-start" && marks.thinking === undefined) marks.thinking = Date.now() - startedAt
    if (c.type === "text-delta" && marks.sentence === undefined) {
      if (marks.text === undefined) {
        marks.text = Date.now() - startedAt
        log.debug(`first text t=${marks.text}ms${marks.thinking !== undefined ? ` thinking@${marks.thinking}ms` : ""}`)
      }
      firstText += c.delta ?? ""
      if (/[.!?…](\s|$)/.test(firstText.replace(/<[^>]*>/g, ""))) {
        marks.sentence = Date.now() - startedAt
        log.debug(`first sentence t=${marks.sentence}ms`)
      }
    }
  }
}

export interface ClaudeStreamInput {
  query: typeof import("@anthropic-ai/claude-agent-sdk").query
  queryOptions: { prompt: string | AsyncIterable<any>; options: Record<string, unknown> }
  transform: ReturnType<typeof createTransformer>
  run: RunEngineContext
  emit: (chunk: UIMessageChunk) => boolean
  state: ClaudeAccumulator
  input: { subChatId: string; chatId: string; cwd: string; mode: "plan" | "agent" }
  historyEnabled: boolean
  /** Lines the CLI wrote to stderr (attached to stream errors). */
  stderrLines: string[]
  /** API-key / custom endpoint auth: an authentication failure is not a Claude Code login problem. */
  isApiKeyAuthMode: boolean
  /** The resumed session no longer exists on the CLI side: forget it. */
  onSessionNotFound: () => void
  log: Logger
  /** SDK messages handled before the stream's own (a follow-up turn: the background notifications that caused it). */
  preludeMessages?: any[]
  /** True once the turn was told to end itself (a question nobody answered, "stop" mode): its process closing is then the normal end. */
  turnStopped?: () => boolean
  /** Override of PREAMBLE_FOLLOW_UP_MS (tests). */
  preambleFollowUpMs?: number
}

export type ClaudeStreamResult =
  | {
      kind: "completed"
      messageCount: number
      completedSuccessfully: boolean
      pendingFinishChunk: UIMessageChunk | null
      /** The turn ended with background tasks still running: the still-open stream of its live CLI process. */
      tail: ClaudeStreamTail | null
    }
  /** The SDK reported an error message (the UI got an error/auth-error chunk); what was accumulated before it should be saved. */
  | { kind: "sdk-error"; errorText: string }
  /** The stream threw (process crash, expired session, network): the accumulated parts should be saved. */
  | { kind: "stream-error"; errorText: string; category: string }

const MAX_POLICY_RETRIES = 2

/** What the SDK takes as the prompt of one query: the user message(s), and the way to let go of them. */
interface HeldPrompt {
  iterable: AsyncIterable<any>
  /** Let the prompt end (the SDK may then close the CLI's stdin). Safe to call again. */
  release: () => void
}

/** A string prompt as the one user message the SDK streams (the shape `toSdkPrompt` uses for images). */
function userMessage(text: string) {
  return { type: "user" as const, message: { role: "user" as const, content: text }, parent_tool_use_id: null }
}

/**
 * The SDK closes the CLI's stdin as soon as the prompt input has ended AND the first `result` has
 * arrived, and in-process MCP tools and `canUseTool` answer over stdin. A resumed session whose
 * process was killed with background work live opens with a preamble `result` (see below), so a prompt
 * that ends at once loses stdin before the real turn starts. This prompt yields the messages and then
 * stays pending until `release()`.
 */
function holdPrompt(messages: readonly any[]): HeldPrompt {
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  async function* held() {
    for (const message of messages) yield message
    await released
  }
  return { iterable: held(), release }
}

/** The prompt's messages, read once so a retry can replay them (a generator can be consumed only once). */
async function bufferPrompt(prompt: string | AsyncIterable<any>): Promise<any[]> {
  if (typeof prompt === "string") return [userMessage(prompt)]
  const messages: any[] = []
  for await (const message of prompt) messages.push(message)
  return messages
}

/**
 * A resumed session whose earlier CLI process died with background work live opens its stream with a
 * preamble before the real turn: task_notification(stopped), init, a `result` that ran no turn, init, the turn.
 * That result is not the turn's end.
 */
function isPreambleResult(msg: any, sawAssistant: boolean): boolean {
  return msg.type === "result" && !sawAssistant && !(msg.num_turns > 0) && msg.subtype === "success" && !msg.is_error && !(typeof msg.result === "string" && msg.result !== "")
}

/**
 * How long a held preamble result may stay the last word. A real preamble is followed by the CLI's next
 * message within milliseconds; a legitimate empty turn (a local command) is followed by nothing, and the
 * CLI would wait for more input from the prompt that is being held open for it.
 */
export const PREAMBLE_FOLLOW_UP_MS = 10_000

const NESTED_TASK_SUBTYPES = new Set(["task_notification", "task_updated", "task_progress"])

/** Emit an error chunk with debug context (non-production) for a failure outside the stream. */
export function emitTurnError(emit: (chunk: UIMessageChunk) => unknown, log: Logger, error: unknown, context: string, input: { cwd: string; mode: string }): string {
  const message = error instanceof Error ? error.message : String(error)
  log.error(`${context}:`, message)
  if (error instanceof Error && error.stack) log.debug(error.stack)
  emit({
    type: "error",
    errorText: `${context}: ${message}`,
    ...(process.env.NODE_ENV !== "production" && { debugInfo: { context, cwd: input.cwd, mode: input.mode, PATH: process.env.PATH?.slice(0, 200) } }),
  } as UIMessageChunk)
  return `${context}: ${message}`
}

function categorizeSdkError(sdkError: string, rawErrorCode: string, isApiKeyAuthMode: boolean): { category: string; text: string } {
  if (rawErrorCode === "authentication_failed" || sdkError.includes("authentication")) {
    // Show the OAuth reconnect only when OAuth auth is actually in use.
    return isApiKeyAuthMode
      ? { category: "AUTH_FAILURE", text: "Authentication failed - check your API key" }
      : { category: "AUTH_FAILED_SDK", text: "Authentication failed - not logged into Claude Code CLI" }
  }
  if (sdkError.includes("invalid_token") || sdkError.includes("Invalid access token")) return { category: "MCP_INVALID_TOKEN", text: "Invalid access token. Update MCP settings" }
  if (rawErrorCode === "invalid_api_key" || sdkError.includes("api_key")) return { category: "INVALID_API_KEY_SDK", text: sdkError }
  // "You've hit your weekly limit · resets 5pm (UTC)" (code `rate_limit`): keep the reset time for the UI.
  if (rawErrorCode === "rate_limit" || limitErrorDebugInfo(sdkError).limit) return { category: "USAGE_LIMIT", text: sdkError }
  if (rawErrorCode === "rate_limit_exceeded" || sdkError.includes("rate")) return { category: "RATE_LIMIT_SDK", text: "Session limit reached" }
  if (rawErrorCode === "overloaded" || sdkError.includes("overload")) return { category: "OVERLOADED_SDK", text: "Claude is overloaded, try again later" }
  if (rawErrorCode === "invalid_request" || sdkError.includes("Usage Policy") || sdkError.includes("violate")) return { category: "USAGE_POLICY_VIOLATION", text: sdkError }
  return { category: "SDK_ERROR", text: sdkError }
}

function categorizeStreamError(err: Error, stderrOutput: string): { category: string; text: string; sessionNotFound: boolean } {
  if (stderrOutput.includes("No conversation found with session ID")) return { category: "SESSION_EXPIRED", text: "Previous session expired. Please try again.", sessionNotFound: true }
  const message = err.message ?? ""
  if (message.includes("exited with code")) return { category: "PROCESS_CRASH", text: "Claude Code process crashed", sessionNotFound: false }
  if (message.includes("ENOENT")) return { category: "EXECUTABLE_NOT_FOUND", text: "Required executable not found in PATH", sessionNotFound: false }
  if (message.includes("authentication") || message.includes("401")) return { category: "AUTH_FAILURE", text: "Authentication failed - check your API key", sessionNotFound: false }
  if (message.includes("invalid_api_key") || message.includes("Invalid API Key") || stderrOutput.includes("invalid_api_key")) return { category: "INVALID_API_KEY", text: "Invalid API key", sessionNotFound: false }
  if (message.includes("rate_limit") || message.includes("429")) return { category: "RATE_LIMIT", text: "Session limit reached", sessionNotFound: false }
  if (message.includes("network") || message.includes("ECONNREFUSED") || message.includes("fetch failed")) return { category: "NETWORK_ERROR", text: "Network error - check your connection", sessionNotFound: false }
  return { category: "UNKNOWN", text: "Claude streaming error", sessionNotFound: false }
}

/**
 * The SDK query of each streaming Claude turn, by run id: a background task
 * (`run_in_background` Bash, Monitor) can be stopped only while the turn that
 * started it streams.
 */
const liveQueries = new Map<string, Pick<import("@anthropic-ai/claude-agent-sdk").Query, "stopTask">>()

/** Stop a background task of a live Claude turn (SDK `stopTask`); false once the turn has ended. */
export async function stopClaudeBackgroundTask(runId: string, taskId: string): Promise<boolean> {
  const query = liveQueries.get(runId)
  if (!query) return false
  await query.stopTask(taskId)
  return true
}

export async function streamClaudeTurn(ctx: ClaudeStreamInput): Promise<ClaudeStreamResult> {
  try {
    return await streamClaudeQuery(ctx)
  } finally {
    liveQueries.delete(ctx.run.runId)
  }
}

async function streamClaudeQuery(ctx: ClaudeStreamInput): Promise<ClaudeStreamResult> {
  const { run, state, transform, log } = ctx
  const abortSignal = run.signal
  let policyRetryCount = 0
  /** Background tasks (shells, Monitors, workflows) this turn knows of that have not reported their end. */
  const liveTasks: ClaudeLiveTasks = new Map()
  /** Tasks that belong to a subagent (`owned_by_subagent`): its notices go to that subagent, not to the main loop. */
  const nestedTaskIds = new Set<string>()
  let pendingFinishChunk: UIMessageChunk | null = null

  /** A tool a subagent called names the Task tool call that spawned it (`providerMetadata.custom.parentToolCallId`). */
  const parentToolCallIdOf = (chunk: any): { parentToolCallId?: string } => {
    const parent = chunk?.providerMetadata?.custom?.parentToolCallId
    return typeof parent === "string" && parent ? { parentToolCallId: parent } : {}
  }

  /** Transform one SDK message into chunks, emit them and accumulate the assistant message; the protocol finish is kept for the end. */
  const forward = (msg: any): void => {
    for (const chunk of transform(msg)) {
      state.chunkCount++
      state.lastChunkType = chunk.type
      // Merge sdkMessageUuid into the metadata chunk so the UI gets it in one piece.
      if (chunk.type === "message-metadata" && state.metadata.sdkMessageUuid) {
        chunk.messageMetadata = { ...chunk.messageMetadata, sdkMessageUuid: state.metadata.sdkMessageUuid }
      }
      // When a tool's result arrived: the chat shows the duration of a step (`startedAt` is on the call).
      if (chunk.type === "tool-output-available" || chunk.type === "tool-output-error") {
        ;(chunk as any).providerMetadata = { ...(chunk as any).providerMetadata, custom: { endedAt: Date.now() } }
      }
      // The protocol finish is the run's terminal event: it is written after the transcript save.
      if (chunk.type === "finish") {
        pendingFinishChunk = chunk
        continue
      }
      if (!ctx.emit(chunk)) {
        log.debug(`sink closed type=${chunk.type} n=${state.chunkCount}`)
        break
      }
      switch (chunk.type) {
        case "text-delta":
          state.currentText += takeText(state.textBudget, chunk.delta)
          break
        case "text-end":
          flushAccumulatedText(state)
          break
        case "reasoning-start":
          flushAccumulatedText(state)
          // Stored as finished: a turn cut short mid-thought must not leave a spinner behind.
          state.parts.push({ type: "reasoning", text: "", state: "done" })
          break
        case "reasoning-delta": {
          const part = state.parts[state.parts.length - 1]
          if (part?.type === "reasoning") part.text += takeText(state.textBudget, chunk.delta)
          break
        }
        case "tool-input-available":
          log.debug(`tool call ${chunk.toolName} mode=${ctx.input.mode} callId=${chunk.toolCallId}`)
          state.parts.push({ type: `tool-${chunk.toolName}`, toolCallId: chunk.toolCallId, toolName: chunk.toolName, input: chunk.input, state: "call", startedAt: Date.now(), ...parentToolCallIdOf(chunk) })
          if (chunk.toolName === "BackgroundTask" && (chunk.input as any)?.taskId) {
            liveTasks.set(String((chunk.input as any).taskId), { description: (chunk.input as any).description })
          }
          break
        case "tool-output-available": {
          const toolPart = state.parts.find((part) => part.type?.startsWith("tool-") && part.toolCallId === chunk.toolCallId)
          if (toolPart) {
            toolPart.result = chunk.output
            toolPart.output = chunk.output // the UI still reads `output`
            toolPart.state = "result"
            toolPart.endedAt = Date.now()
            // The turn may run for hours: a big output is cut (and kept in a file) now, not when the turn ends.
            capAccumulatedToolPart(state.parts, state.parts.indexOf(toolPart), ctx.input.subChatId)
            if (toolPart.type === "tool-Write" || toolPart.type === "tool-Edit") {
              const filePath = toolPart.input?.file_path
              if (filePath) getRuntime().events.publish("file-changed", { filePath, type: toolPart.type, subChatId: ctx.input.subChatId })
            }
            if (toolPart.type === "tool-BackgroundTask") liveTasks.delete(String(toolPart.input?.taskId))
          }
          break
        }
        case "tool-output-error":
          persistClaudeToolError(state.parts, chunk)
          break
        case "message-metadata": {
          // The live phase belongs to the waiting row, not to the stored message.
          const { phase: _phase, ...stored } = chunk.messageMetadata
          state.metadata = { ...state.metadata, ...stored }
          break
        }
      }
    }
  }

  // A follow-up turn opens with the background notifications that caused it, so their parts settle in the transcript.
  for (const msg of ctx.preludeMessages ?? []) forward(msg)

  let promptMessages: any[]
  try {
    promptMessages = await bufferPrompt(ctx.queryOptions.prompt)
  } catch (promptError) {
    return { kind: "sdk-error", errorText: emitTurnError(ctx.emit, log, promptError, "Failed to read the prompt", ctx.input) }
  }

  // Auto-retry for transient API errors (e.g. false-positive USAGE_POLICY_VIOLATION).
  while (true) {
    let policyRetryNeeded = false
    let messageCount = 0
    let completedSuccessfully = false
    let tail: ClaudeStreamTail | null = null
    pendingFinishChunk = null

    const held = holdPrompt(promptMessages)
    // An aborted run lets the prompt go too (the SDK ends the process itself).
    abortSignal.addEventListener("abort", held.release, { once: true })
    let stream: ReturnType<ClaudeStreamInput["query"]>
    try {
      stream = ctx.query({ ...ctx.queryOptions, prompt: held.iterable } as any)
    } catch (queryError) {
      held.release()
      return { kind: "sdk-error", errorText: emitTurnError(ctx.emit, log, queryError, "Failed to start Claude query", ctx.input) }
    }
    // A policy retry replaces it with the new query; streamClaudeTurn drops it when the turn ends.
    liveQueries.set(run.runId, stream)

    let firstMessageReceived = false
    // The last assistant message UUID is assigned to metadata only once the stream completes (rollback support).
    let lastAssistantUuid: string | null = null
    let sawAssistant = false
    /** The last preamble result: forwarded only if the stream ends without a real one. */
    let heldPreamble: any = null
    let replayingPreamble = false
    let streamEnded = false
    let preambleTimer: ReturnType<typeof setTimeout> | undefined
    const streamIterationStart = Date.now()
    // Read by hand: leaving a `for await` closes the SDK query, and a turn that ended with background
    // work still running must leave its process alive (see background-tail.ts).
    const iterator = (stream as AsyncIterable<any>)[Symbol.asyncIterator]()
    /** Leave the stream for good: the SDK ends the CLI process. */
    const closeStream = async () => {
      try { await iterator.return?.() } catch { /* already closed */ }
    }

    try {
      try {
        while (true) {
          // A finished iterator is not read again: after the replay of a held preamble result the stream is over.
          if (streamEnded && !replayingPreamble) break
          let step: IteratorResult<any>
          if (replayingPreamble) step = { done: false, value: heldPreamble }
          else step = await iterator.next()
          // Any message after the held preamble means the CLI goes on: it may now think for minutes.
          if (!replayingPreamble) clearTimeout(preambleTimer)
          if (step.done) {
            streamEnded = true
            // Only preamble results came: the turn ends with the last of them, as it did before they were held back.
            if (heldPreamble && !replayingPreamble) {
              replayingPreamble = true
              continue
            }
            break
          }
          if (abortSignal.aborted) {
            await closeStream()
            break
          }
          const msg = step.value
          messageCount++
          const msgAny = msg as any
          if (replayingPreamble) messageCount--
          if (!firstMessageReceived) {
            firstMessageReceived = true
            const timeToFirstMessage = Date.now() - streamIterationStart
            if (timeToFirstMessage > 5000) log.warn(`SDK initialization took ${(timeToFirstMessage / 1000).toFixed(1)}s (MCP servers loading?)`)
          }
          if (!replayingPreamble) logRawClaudeMessage(ctx.input.chatId, msg)

          if (msgAny.type === "assistant") sawAssistant = true
          if (!replayingPreamble && isPreambleResult(msgAny, sawAssistant)) {
            log.debug("preamble result of a resumed session (no turn ran); the stream goes on")
            if (msgAny.session_id) state.metadata.sessionId = msgAny.session_id
            heldPreamble = msg
            // Nothing more may come (an empty turn): let the prompt go, so the CLI ends the stream and the replay below finishes the turn.
            // The read in flight stays the same one; it settles when the stream ends.
            preambleTimer = setTimeout(() => {
              log.debug("no message followed the preamble result; releasing the prompt")
              held.release()
            }, ctx.preambleFollowUpMs ?? PREAMBLE_FOLLOW_UP_MS)
            continue
          }
          if (msgAny.type === "result") {
            completedSuccessfully = msgAny.subtype === "success"
            // The session panel's context breakdown: asked while the CLI is still up (an SDK without the call answers null)
            if (!replayingPreamble) {
              const contextReport = await readContextReport(stream)
              if (contextReport) msgAny.contextReport = contextReport
            }
            // The real result ends the prompt: the SDK closes stdin then, as it does for a plain prompt.
            // With a background job still live the prompt stays open until the tail ends: stdin is what the
            // hook callbacks and tool permissions of the job (a Workflow's agents) are answered over, and a
            // closed stdin makes the CLI cancel every tool they call.
            if (liveTasks.size === 0) held.release()
            heldPreamble = null
            replayingPreamble = false
          }

          // An SDK error can be embedded in the message payload.
          if (msgAny.type === "error" || msgAny.error) {
            const sdkError: string = msgAny.message?.content?.[0]?.text || msgAny.error || msgAny.message || "Unknown SDK error"
            const rawErrorCode: string = msgAny.error || ""
            log.error(`SDK error: ${sdkError} (type=${msgAny.type} session=${msgAny.session_id || "none"})`)
            log.debug("SDK error message:", JSON.stringify(msgAny, null, 2))
            const { category, text } = categorizeSdkError(String(sdkError), rawErrorCode, ctx.isApiKeyAuthMode)
            // Auto-retry on false-positive policy violations (gateway-level rejections).
            if (category === "USAGE_POLICY_VIOLATION" && policyRetryCount < MAX_POLICY_RETRIES && !abortSignal.aborted) {
              policyRetryCount++
              policyRetryNeeded = true
              log.info(`USAGE_POLICY_VIOLATION - silent retry (attempt ${policyRetryCount}/${MAX_POLICY_RETRIES})`)
              await closeStream()
              break
            }
            if (category === "AUTH_FAILED_SDK") ctx.emit({ type: "auth-error", errorText: text })
            else ctx.emit({ type: "error", errorText: text, debugInfo: { category, rawErrorCode, sessionId: msgAny.session_id, messageId: msgAny.message?.id, ...(category === "USAGE_LIMIT" ? limitErrorDebugInfo(text, "claude") : {}) } } as UIMessageChunk)
            log.debug(`end reason=sdk_error cat=${category} n=${state.chunkCount}`)
            await closeStream()
            return { kind: "sdk-error", errorText: text }
          }

          // Subscription accounts: the CLI reports the binding window, its reset and (near a threshold) the utilization.
          if (msgAny.type === "rate_limit_event") {
            try { recordClaudeRateLimitEvent(msgAny.rate_limit_info) } catch { /* limits are informational */ }
            continue
          }
          if (msgAny.session_id) {
            state.metadata.sessionId = msgAny.session_id
            // On the run at once: a turn cut by a restart still names its session (engines/interrupted.ts).
            run.recordProviderSessionId?.(msgAny.session_id)
          }
          if (msgAny.type === "assistant" && msgAny.uuid) lastAssistantUuid = msgAny.uuid
          if (msgAny.type === "result" && ctx.historyEnabled && lastAssistantUuid && !abortSignal.aborted) state.metadata.sdkMessageUuid = lastAssistantUuid

          // Audit: the run row keeps the requested alias (input_json) and the concrete model id the CLI resolved it to.
          const reportedModel = msgAny.type === "system" && msgAny.subtype === "init" ? msgAny.model : msgAny.type === "assistant" ? msgAny.message?.model : undefined
          if (typeof reportedModel === "string" && reportedModel !== "<synthetic>") run.recordResolvedModel?.(reportedModel)
          if (msgAny.type === "system") {
            log.debug(`system message subtype=${msgAny.subtype}`, JSON.stringify({ cwd: msgAny.cwd, mcp_servers: msgAny.mcp_servers, tools: msgAny.tools, plugins: msgAny.plugins, permissionMode: msgAny.permissionMode }))
          }

          // A subagent's task (each shell of an agent inside a workflow) is not the main chat's background
          // task: its notices are addressed to that subagent. Drop its messages here; the tail does the same.
          if (msgAny.type === "system" && msgAny.task_id) {
            if (msgAny.subtype === "task_started" && msgAny.owned_by_subagent === true) {
              nestedTaskIds.add(String(msgAny.task_id))
              continue
            }
            if (NESTED_TASK_SUBTYPES.has(msgAny.subtype) && nestedTaskIds.has(String(msgAny.task_id))) continue
          }

          forward(msg)
          if (run.sink.closed) {
            log.debug("sink closed; leaving the stream")
            await closeStream()
            break
          }

          // The result ends the turn. With a background task still running the CLI does not exit: the
          // stream stays open for as long as the job lives, and the answer must not wait for that. What
          // the process says later belongs to the tail (background-tail.ts), not to this turn.
          if (msgAny.type === "result" && liveTasks.size > 0) {
            log.info(`turn ended with ${liveTasks.size} background task(s) still running; the CLI process stays alive`)
            tail = { iterator, pending: iterator.next(), liveTasks, nestedTaskIds, release: held.release }
            break
          }
          // The background work ended while the result was forwarded: nothing keeps stdin open any more.
          if (msgAny.type === "result") held.release()
        }
        if (messageCount === 0) log.error("stream yielded no messages - model not responding")
      } catch (streamError) {
        // An unanswered question in "stop" mode ends the turn; the process being ended for it is not a failure.
        if (ctx.turnStopped?.() && !abortSignal.aborted) {
          log.debug(`end reason=stopped_for_question n=${state.chunkCount}`)
          return { kind: "completed", messageCount, completedSuccessfully: false, pendingFinishChunk, tail: null }
        }
        const err = streamError as Error
        // The process died of the stop Gora asked for (redirect, cancel, interrupt): the exit is the answer to it, not a crash.
        if (isRequestedCancel({ aborted: abortSignal.aborted, subChatId: ctx.input.subChatId, message: err.message })) {
          log.debug(`end reason=cancelled n=${state.chunkCount} last=${state.lastChunkType}`)
          return { kind: "stream-error", errorText: "Cancelled", category: "CANCELLED" }
        }
        const stderrOutput = ctx.stderrLines.join("\n")
        const { category, text, sessionNotFound } = categorizeStreamError(err, stderrOutput)
        if (sessionNotFound) {
          log.info("session not found - clearing the stored session id")
          ctx.onSessionNotFound()
        }
        if (!abortSignal.aborted) {
          ctx.emit({
            type: "error",
            errorText: stderrOutput ? `${text}: ${err.message}\n\nProcess output:\n${stderrOutput}` : `${text}: ${err.message}`,
            debugInfo: { context: text, category, cwd: ctx.input.cwd, mode: ctx.input.mode, stderr: stderrOutput || "(no stderr captured)" },
          } as UIMessageChunk)
        }
        log.debug(`end reason=stream_error cat=${category} n=${state.chunkCount} last=${state.lastChunkType}`)
        return { kind: "stream-error", errorText: `${text}: ${err.message}`, category }
      }
    } finally {
      clearTimeout(preambleTimer)
      // A handed-over tail releases the prompt itself when it ends (the abort listener stays for that).
      if (!tail) {
        abortSignal.removeEventListener("abort", held.release)
        held.release()
      }
    }

    if (policyRetryNeeded) {
      // Escalating delay: 3 s first retry, 6 s second.
      const delayMs = policyRetryCount <= 1 ? 3000 : 6000
      log.info(`policy retry ${policyRetryCount}/${MAX_POLICY_RETRIES} - waiting ${delayMs / 1000}s`)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      continue
    }
    return { kind: "completed", messageCount, completedSuccessfully, pendingFinishChunk, tail }
  }
}
