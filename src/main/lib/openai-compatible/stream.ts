/**
 * The model stream of one API-agent turn, as UI message chunks.
 *
 * Everything the model produces leaves as soon as the endpoint sends it:
 * reasoning deltas (`reasoning_content`, and `<think>…</think>` written into
 * the text by templates that have no reasoning parser), text deltas, a tool
 * call's input as it is written and its result when the tool is done. Nothing
 * is held back until the step or the run ends; the run sink coalesces deltas
 * for storage, not for display.
 */
import { extractReasoningMiddleware, generateText, stepCountIs, streamText, wrapLanguageModel, type LanguageModel, type ModelMessage } from "ai"
import { createCompactor, HOSTED_SUMMARY_MAX_TOKENS, latestTodo, SUMMARY_MAX_TOKENS, SUMMARY_SYSTEM, summaryPrompt } from "../agent-kit/compaction"
import type { PassEnd } from "../agent-kit/unfinished"
import { assertAllGuarded } from "../agent-kit/guard"
import { composePrepareStep, createPrepareStep, hitStepLimit, stopConditions } from "../agent-kit/loop"
import { usageMetadata, type UsageTotals } from "../agent-kit/usage"
import { createToolCallRepair, resolveToolName } from "../agent-kit/repair"
import { addStepCost } from "../agent-kit/usage"

export interface CompatibleStreamOptions {
  model: LanguageModel
  system: string
  messages: ModelMessage[]
  tools: Record<string, any>
  providerOptions?: Record<string, Record<string, any>>
  abortSignal: AbortSignal
  originalMessages: any[]
  modelId: string
  providerId: string
  startedAt: number
  /** Whether the stream has failed so far (a provider error seen by `streamText`). */
  isFailed: () => boolean
  onStreamError: () => void
  errorText: (error: unknown) => string
  onFinish: (event: { responseMessage: any }) => Promise<void>
  maxSteps?: number
  /** Asked for only when an answer was cut: an endpoint's own default stands otherwise. */
  maxOutputTokens?: number
  /**
   * The agent kit's loop (agent-kit/): the tools must all be guarded, the turn stops at `maxSteps` with a visible
   * mark on the message (`metadata.stepLimit`, the «Продолжить» row), a malformed call is repaired and a call
   * repeated again and again is stopped. Without it the plain loop of before runs.
   */
  kit?: {
    maxSteps: number
    /** A tool asked the turn to end (an unanswered question, the plan card). */
    shouldStop?: () => boolean
    onRepair?: (info: { tool: string; reason: string }) => void
    onRepeat?: (count: number) => void
    /** What is about to be sent: the conversation of the next step, condensed when it was. */
    onSent?: (messages: ModelMessage[]) => void
    /** How the pass ended, with the conversation as the model saw it last (condensed, its own last words at the end): a further pass goes on from there. */
    onEnd?: (end: PassEnd & { messages: ModelMessage[] }) => void
    /**
     * Compaction of a long turn (agent-kit/compaction.ts): near `windowTokens` the middle of the conversation is replaced
     * by a summary the model writes. `reserveTokens` is what the system prompt and the tools already take.
     */
    compaction?: { windowTokens: number; reserveTokens: number; /** A hosted model: its notes get room for its thoughts. */ hosted?: boolean; onCompacted?: (info: { covered: number; tokensBefore: number; tokensAfter: number; summarized: boolean }) => void }
  }
}

/** `<think>` blocks in the text become reasoning parts (shown as «Размышление») while they stream. */
export function withThinkTags(model: LanguageModel): LanguageModel {
  return wrapLanguageModel({ model: model as any, middleware: extractReasoningMiddleware({ tagName: "think" }) })
}

/**
 * A model that names a tool in other words (`read_file`, `bash`, `functions.Grep`) has it renamed to the tool it
 * means before anything else sees the call, so the chat draws the row of the real tool («Read») from the first
 * chunk, not a row of an unknown one. A name that matches nothing is left for the SDK to report.
 */
export function withToolNameRepair(model: LanguageModel): LanguageModel {
  return wrapLanguageModel({
    model: model as any,
    middleware: {
      specificationVersion: "v3",
      wrapStream: async ({ doStream, params }: { doStream: () => PromiseLike<any>; params: any }) => {
        const result = await doStream()
        const names: string[] = (params?.tools ?? []).map((tool: { name?: string }) => tool.name).filter((name: unknown): name is string => typeof name === "string")
        if (!names.length) return result
        // One id per call that is unique across chats and steps: a local model numbers its calls call_0, call_1 in every
        // request, and the broker of owner questions, the rows of the chat and the stored transcript key calls by id.
        const token = crypto.randomUUID().slice(0, 6)
        const ids = new Map<string, string>()
        const uniqueId = (id: string) => {
          if (!needsUniqueToolCallId(id)) return id
          let next = ids.get(id)
          if (!next) { next = `${id}-${token}`; ids.set(id, next) }
          return next
        }
        const rename = (chunk: any) => {
          let out = chunk
          if ((chunk?.type === "tool-input-start" || chunk?.type === "tool-call") && typeof chunk.toolName === "string") {
            const real = resolveToolName(chunk.toolName, names)
            if (real && real !== chunk.toolName) out = { ...chunk, toolName: real }
          }
          if ((chunk?.type === "tool-input-start" || chunk?.type === "tool-input-delta" || chunk?.type === "tool-input-end") && typeof chunk.id === "string") out = { ...out, id: uniqueId(chunk.id) }
          else if (chunk?.type === "tool-call" && typeof chunk.toolCallId === "string") out = { ...out, toolCallId: uniqueId(chunk.toolCallId) }
          return out
        }
        return { ...result, stream: result.stream.pipeThrough(new TransformStream({ transform: (chunk, controller) => controller.enqueue(rename(chunk)) })) }
      },
    } as any,
  })
}

/**
 * An id a model made up that other chats' calls can repeat: `call_0`, `call_1`, `0`, `functions.Read:0`. Random ids
 * (OpenAI call_ + 24 characters, Anthropic toolu_..., Mistral nine characters) are left as they are.
 */
export function needsUniqueToolCallId(id: string): boolean {
  if (/^[A-Za-z0-9]{9}$/.test(id) && !/^\d+$/.test(id)) return false
  if (/^(?:functions?\.[\w.-]+:\d+|(?:call|tool|fc)[_-]?\d{1,6}|\d{1,6}|[\w.-]+:\d{1,4})$/i.test(id)) return true
  return id.length < 12
}

/**
 * Part ids that are unique within the whole answer. The endpoint numbers text and reasoning parts from zero in every
 * step (`txt-0`, `reasoning-0`), so a turn with tool calls repeats them; clients that key parts by id (Gora Mobile
 * stops with DUPLICATE_PART) need each part to have its own. `token` tells apart the streams of one run.
 */
export function uniquePartIds(token: string): (chunk: any) => any {
  let step = 0
  return (chunk) => {
    const type = typeof chunk?.type === "string" ? chunk.type : ""
    if (type === "start-step") { step += 1; return chunk }
    if (typeof chunk?.id === "string" && (type.startsWith("text-") || type.startsWith("reasoning-"))) return { ...chunk, id: `${chunk.id}-${token}${step}` }
    return chunk
  }
}

/** Whether the newest list of the agent (its own call, or as the notes of a condensing carry it) has only done items. */
function listDone(messages: ModelMessage[]): boolean {
  const list = latestTodo(messages) || (/Todo list as the agent left it:\n((?:- \[[x~ ]\][^\n]*\n?)+)/.exec(messages.map((m) => (typeof m.content === "string" ? m.content : (m.content as any[]).map((x) => x?.text ?? "").join("\n"))).join("\n"))?.[1] ?? "")
  return list !== "" && !/^- \[[~ ]\]/m.test(list)
}

export function streamCompatibleTurn(options: CompatibleStreamOptions): ReadableStreamDefaultReader<any> {
  const unique = uniquePartIds(crypto.randomUUID().slice(0, 6))
  const kit = options.kit
  // The contract of the kit: nothing the model can call runs without passing the guard.
  if (kit) assertAllGuarded(options.tools)
  let steps = 0
  const stepTokens = { input: 0, output: 0 }
  let sawFinish = false
  const totals: UsageTotals = { cost: 0, hasCost: false }
  let compactedAt: number | null = null
  let lastSent: ModelMessage[] = options.messages
  let lastWords = ""
  const model = withThinkTags(kit ? withToolNameRepair(options.model) : options.model)
  const compactor = kit?.compaction ? createCompactor({
    windowTokens: kit.compaction.windowTokens,
    reserveTokens: kit.compaction.reserveTokens,
    onCompacted: (info) => { compactedAt = steps; kit.compaction!.onCompacted?.(info) },
    summarize: async (input) => {
      const written = await generateText({ model, system: SUMMARY_SYSTEM, prompt: summaryPrompt(input), maxOutputTokens: kit.compaction!.hosted ? HOSTED_SUMMARY_MAX_TOKENS : SUMMARY_MAX_TOKENS, maxRetries: 0, abortSignal: options.abortSignal, ...(options.providerOptions ? { providerOptions: options.providerOptions } : {}) })
      // The summary's own reported cost belongs to the turn, as its tokens do.
      addStepCost(totals, { usage: written.usage as any, providerMetadata: (written as any).providerMetadata })
      // a model that only thought still thought about the right thing: its last thoughts are better notes than none
      const thoughts = written.text.trim() ? "" : String((written as { reasoningText?: string }).reasoningText ?? "").trim()
      return { text: written.text.trim() || (thoughts.length > 200 ? thoughts.slice(-6_000) : ""), usage: { inputTokens: written.usage?.inputTokens, outputTokens: written.usage?.outputTokens } }
    },
  }) : null
  const result = streamText({
    model,
    system: options.system,
    messages: options.messages,
    tools: options.tools,
    stopWhen: kit ? stopConditions({ maxSteps: kit.maxSteps }, kit.shouldStop) : stepCountIs(options.maxSteps ?? 24),
    ...(kit ? { experimental_repairToolCall: createToolCallRepair(kit.onRepair) as any, prepareStep: composePrepareStep(createPrepareStep(options.system, kit.onRepeat), async (messages) => {
      const condensed = compactor ? await compactor.compact(messages, options.abortSignal) : undefined
      lastSent = condensed ?? messages
      kit.onSent?.(lastSent)
      return condensed
    }) as any } : {}),
    onStepFinish: (step: any) => {
      steps += 1
      if (!kit) return
      lastWords = typeof step?.text === "string" ? step.text : ""
      addStepCost(totals, step)
      // Kept per step: a turn that is stopped or fails emits no `finish`, and what it used still counts against the limits.
      stepTokens.input += Number(step?.usage?.inputTokens) || 0
      stepTokens.output += Number(step?.usage?.outputTokens) || 0
    },
    maxRetries: 0,
    ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
    ...(options.providerOptions ? { providerOptions: options.providerOptions } : {}),
    abortSignal: options.abortSignal,
    onError: options.onStreamError,
  })
  return result.toUIMessageStream({
    originalMessages: options.originalMessages,
    generateMessageId: () => crypto.randomUUID(),
    sendReasoning: true,
    // The SDK asks for metadata on every part; a chunk for each would break the sink's delta coalescing.
    // The message is labelled when it starts and completed when it finishes.
    messageMetadata: ({ part }) => {
      if (part.type === "start") return { model: options.modelId, provider: options.providerId }
      if (part.type === "finish") {
        kit?.onEnd?.({
          finishReason: String(part.finishReason ?? ""), listDone: listDone(lastSent), sinceCompaction: compactedAt === null ? null : steps - compactedAt,
          messages: lastWords.trim() ? [...lastSent, { role: "assistant", content: lastWords }] : lastSent,
        })
        return {
          model: options.modelId, provider: options.providerId,
          durationMs: Date.now() - options.startedAt,
          resultSubtype: options.isFailed() || options.abortSignal.aborted || part.finishReason === "error" ? "error" : "success",
          // The turn ran out of steps with work left: the chat shows «остановлен по лимиту шагов» and a «Продолжить» button.
          ...(kit && hitStepLimit(part.finishReason, steps, kit.maxSteps) && !kit.shouldStop?.() ? { stepLimit: { steps, max: kit.maxSteps } } : {}),
          // What the turn took: tokens (summaries of a compaction included) and, where the endpoint says, the cost.
          ...(kit ? usageMetadata((part as any).totalUsage, totals, compactor?.state.usage) : {}),
          ...(compactor?.state.compactions ? { compactions: compactor.state.compactions } : {}),
        }
      }
      return undefined
    },
    onError: options.errorText,
    onFinish: options.onFinish,
  }).pipeThrough(new TransformStream<any, any>({ flush: (controller) => {
    // Stopped or failed before `finish`: the tokens the finished steps used (and the summaries) are still reported.
    if (!kit || sawFinish) return
    const inputTokens = stepTokens.input + (compactor?.state.usage.inputTokens ?? 0)
    const outputTokens = stepTokens.output + (compactor?.state.usage.outputTokens ?? 0)
    if (inputTokens + outputTokens > 0) controller.enqueue({ type: "message-metadata", messageMetadata: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, ...(totals.hasCost ? { totalCostUsd: Math.round(totals.cost * 1e6) / 1e6 } : {}) } })
  }, transform: (chunk, controller) => {
    if (chunk?.type === "finish") sawFinish = true
    // The turn's usage as its own metadata event too: the limits estimate (usage-limits/estimate.ts) reads those.
    if (kit && chunk?.type === "finish" && chunk.messageMetadata?.totalTokens > 0) {
      const { inputTokens, outputTokens, totalTokens, totalCostUsd } = chunk.messageMetadata
      controller.enqueue({ type: "message-metadata", messageMetadata: { inputTokens, outputTokens, totalTokens, ...(totalCostUsd !== undefined ? { totalCostUsd } : {}) } })
    }
    controller.enqueue(unique(chunk))
  } })).getReader()
}
