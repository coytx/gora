/**
 * What an API agent sees of its earlier turns: the stored assistant messages replayed as real tool calls and tool
 * results (the shape the model produced them in), not as lines of text. A model that sees `Edit` called and its
 * result does not repeat the edit; a call that was cut off (the server restarted while it ran) comes back as an
 * explicit "interrupted, effect unknown" result, so the agent checks the state before it repeats the call.
 */
import type { ModelMessage } from "ai"

// i18n-ignore: a result inside the model prompt
export const INTERRUPTED_CALL_RESULT = "This call was interrupted (the server restarted or the turn was cut off while it ran): whether it took effect is unknown. Check the current state (read the file, list the folder, look at the process) before you repeat it."

/** What OpenAI-style endpoints accept as a function name. */
const VALID_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/

const toText = (value: unknown): string => {
  try { return typeof value === "string" ? value : JSON.stringify(value) ?? "" } catch { return String(value) }
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.6)
  return `${text.slice(0, head)}\n[… ${text.length - max} characters left out …]\n${text.slice(text.length - (max - head))}`
}

export interface ToolReplayOptions {
  /** Characters of one result kept for a recent message / an old one. */
  recentChars: number
  oldChars: number
  /** The message is among the newest (its results are kept longer). */
  recent: boolean
  /** Ids used so far in the replay (a duplicate gets a new one: some servers refuse two calls with one id). */
  usedIds: Set<string>
}

interface ToolPart { toolCallId: string; toolName: string; input: unknown; result: { type: "text" | "error-text"; value: string } }

function toolPartOf(part: any, options: ToolReplayOptions): ToolPart | null {
  const type = typeof part?.type === "string" ? part.type : ""
  const isTool = type.startsWith("tool-") || type === "dynamic-tool"
  if (!isTool || typeof part.toolCallId !== "string" || part.toolCallId === "") return null
  if (part.providerExecuted === true) return null
  const toolName = type === "dynamic-tool" ? String(part.toolName ?? "") : type.slice(5)
  if (!toolName) return null
  const max = options.recent ? options.recentChars : options.oldChars
  let result: ToolPart["result"]
  // Stored messages carry the canonical states (`result`, `call`: shared/acp-mcp-tool-normalizer.ts); a rebuilt one the SDK's.
  if (part.state === "output-available" || part.state === "result" || (part.state === undefined && part.output !== undefined)) result = { type: "text", value: clip(toText(part.output), max) }
  else if (part.state === "output-error") result = { type: "error-text", value: clip(String(part.errorText ?? "The tool failed."), max) }
  else if (part.state === "output-denied") result = { type: "error-text", value: "The owner refused this call." }
  else if (part.state === "input-available" || part.state === "call") result = { type: "error-text", value: INTERRUPTED_CALL_RESULT }
  else return null
  let id = part.toolCallId as string
  for (let n = 2; options.usedIds.has(id); n++) id = `${part.toolCallId}~${n}`
  options.usedIds.add(id)
  const input = part.input && typeof part.input === "object" ? part.input : {}
  return { toolCallId: id, toolName, input, result }
}

/** The model messages of one stored assistant message; null when it has no tool calls (the caller keeps its own text handling). */
export function assistantToolMessages(message: { parts?: any[]; metadata?: any }, options: ToolReplayOptions): ModelMessage[] | null {
  const parts = Array.isArray(message.parts) ? message.parts : []
  const toolParts = parts.filter((part) => typeof part?.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool") && part.toolCallId)
  if (!toolParts.length) return null
  // Only what an API agent itself did is replayed as calls: another engine's calls (Claude's, Codex's: names with spaces,
  // ids a server would refuse) stay the text lines of before. A name an endpoint would refuse keeps the whole message as text too.
  const provider = message.metadata?.provider
  if (typeof provider === "string" && !provider.startsWith("openai:")) return null
  if (toolParts.some((part) => !VALID_TOOL_NAME.test(part.type === "dynamic-tool" ? String(part.toolName ?? "") : part.type.slice(5)))) return null
  // A step is what one model request produced: its text and tool calls; the results follow it.
  const steps: any[][] = [[]]
  for (const part of parts) {
    if (part?.type === "step-start") { if (steps[steps.length - 1]!.length) steps.push([]); continue }
    steps[steps.length - 1]!.push(part)
  }
  const out: ModelMessage[] = []
  for (const step of steps) {
    const text = step.filter((part) => part?.type === "text" && typeof part.text === "string" && part.text.trim()).map((part) => part.text as string).join("\n")
    const calls = step.map((part) => toolPartOf(part, options)).filter((call): call is ToolPart => call !== null)
    if (!calls.length) { if (text) out.push({ role: "assistant", content: text }); continue }
    out.push({ role: "assistant", content: [...(text ? [{ type: "text" as const, text }] : []), ...calls.map((call) => ({ type: "tool-call" as const, toolCallId: call.toolCallId, toolName: call.toolName, input: call.input }))] })
    out.push({ role: "tool", content: calls.map((call) => ({ type: "tool-result" as const, toolCallId: call.toolCallId, toolName: call.toolName, output: call.result })) } as ModelMessage)
  }
  return out
}
