/**
 * The policy of the agent loop that is not about one tool: how many steps a turn may take and what happens at
 * the limit, a stop for an agent that repeats the same call, and the options streamText gets from it.
 */
import { createHash } from "node:crypto"
import { stepCountIs } from "ai"

export interface LoopLimits {
  maxSteps: number
}

/** Calls in a row with the same tool and arguments before the agent is told to change course. */
export const REPEAT_NUDGE_AT = 3
/** …and before it may no longer call tools (it must answer in words). */
export const REPEAT_STOP_AT = 5

// i18n-ignore: instructions for the model
const REPEAT_NUDGE =
  "You have made the same tool call several times in a row with the same result. Do not repeat it: try a different approach, read the error again, or tell the owner what blocks you."
// i18n-ignore: instructions for the model
const REPEAT_STOP =
  "You keep repeating the same tool call without progress. Stop calling tools: write a short message saying what you tried, what failed, and what you need from the owner."

type StepLike = { toolCalls?: ReadonlyArray<{ toolCallId?: string; toolName: string; input?: unknown }>; toolResults?: ReadonlyArray<{ toolCallId?: string; output?: unknown; result?: unknown }> }

/** A short fingerprint of a tool result. */
function fingerprint(value: unknown): string {
  let text: string
  try { text = typeof value === "string" ? value : JSON.stringify(value ?? null) ?? "" } catch { text = String(value) }
  return createHash("sha1").update(text.slice(0, 200_000)).digest("hex").slice(0, 16)
}

/** The signature of a call: the tool, its arguments and what came back (polling with a changing answer is progress). */
function signatureOf(call: { toolCallId?: string; toolName: string; input?: unknown }, results: ReadonlyArray<{ toolCallId?: string; output?: unknown; result?: unknown }> = []): string {
  const result = results.find((r) => r.toolCallId !== undefined && r.toolCallId === call.toolCallId)
  return `${call.toolName}:${JSON.stringify(call.input ?? null)}:${result ? fingerprint(result.output ?? result.result) : "-"}`
}

/** How many times the last tool call has been made in a row with the same result (counting calls of the earlier steps, newest last). */
export function trailingRepeats(steps: ReadonlyArray<StepLike>): number {
  const signatures = steps.flatMap((step) => (step.toolCalls ?? []).map((call) => signatureOf(call, step.toolResults)))
  if (!signatures.length) return 0
  const last = signatures[signatures.length - 1]!
  let count = 0
  for (let i = signatures.length - 1; i >= 0 && signatures[i] === last; i--) count++
  return count
}

/** streamText's `prepareStep`: the repeat detector. */
export function createPrepareStep(system: string, onRepeat?: (count: number) => void) {
  return ({ steps }: { steps: ReadonlyArray<any> }) => {
    const repeats = trailingRepeats(steps)
    if (repeats >= REPEAT_STOP_AT) { onRepeat?.(repeats); return { toolChoice: "none" as const, system: `${system}\n\n${REPEAT_STOP}` } }
    if (repeats >= REPEAT_NUDGE_AT) { onRepeat?.(repeats); return { system: `${system}\n\n${REPEAT_NUDGE}` } }
    return undefined
  }
}

/**
 * streamText's `prepareStep` with the compaction in front of the repeat detector: the compactor may replace the
 * messages of the step; the detector may add a nudge to the system prompt or forbid tools.
 */
export function composePrepareStep(repeat: ReturnType<typeof createPrepareStep>, compact?: (messages: any[]) => Promise<any[] | undefined>) {
  return async (options: { steps: ReadonlyArray<any>; messages?: any[] }) => {
    const base = repeat({ steps: options.steps })
    const messages = compact && options.messages ? await compact(options.messages) : undefined
    if (!messages) return base
    return { ...(base ?? {}), messages }
  }
}

/** The stop conditions of a turn: the step cap, and a stop the tools asked for (an unanswered question that ends the turn). */
export function stopConditions(limits: LoopLimits, shouldStop?: () => boolean) {
  return [stepCountIs(limits.maxSteps), () => Boolean(shouldStop?.())]
}

/** The turn ended because it ran out of steps (the last step still wanted to call tools), not because the model finished. */
export function hitStepLimit(finishReason: unknown, steps: number, maxSteps: number): boolean {
  return finishReason === "tool-calls" && steps >= maxSteps
}
