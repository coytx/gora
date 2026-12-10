/**
 * Pure helpers for the Task cards of an assistant message: which parts nest
 * under a Task, and how a managed Task call of any provider becomes the one
 * `tool-Task` part the card renders.
 */

/** Claude's tool_use ids: the parent half of a nested part id `<parent>:<child>` (transform.ts, makeCompositeId). */
const CLAUDE_TOOL_USE_ID = /^toolu_/

/**
 * Whether a part id `<parentId>:…` belongs to a Task card: its parent is a Task
 * part of the message (it nests there), or looks like a Claude tool_use id (the
 * Task part itself is missing: an "Incomplete task" card). Any other prefix is a
 * plain id that happens to contain a colon (Codex `guardian_assessment:…`): not a
 * subagent, the part stays an ordinary one.
 */
export function shouldGroupOrphan(parentId: string, taskPartIds: ReadonlySet<string>): boolean {
  return taskPartIds.has(parentId) || CLAUDE_TOOL_USE_ID.test(parentId)
}

/**
 * The types a managed Task call arrives as, besides the SDK's own `tool-Task`:
 * Claude's MCP name, and the ACP tool proxy's (Codex, Kimi) as the provider
 * writes it and as the MCP normalizer rewrites it.
 */
const MANAGED_TASK_PART_TYPES: ReadonlySet<string> = new Set([
  "tool-mcp__gora-subagents__Task",
  "tool-mcp.acp-ai-sdk-tools.Task",
  "tool-mcp__acp-ai-sdk-tools__Task",
])

/** Kimi/Qwen call their delegation tool «Agent»: the same card as Task. */
const AGENT_PART_TYPES: ReadonlySet<string> = new Set(["tool-Agent"])

/** The ACP proxy's `{ toolCallId, toolName, args }` wrapper around the real input (the parts of Kimi's «Subagent task» keep it). */
function proxiedArgs(input: any): any {
  if (input && typeof input === "object" && typeof input.toolName === "string" && input.args && typeof input.args === "object" && !Array.isArray(input.args)) return input.args
  return input
}

/**
 * A managed Task reads like the SDK Task tool, whichever provider called it.
 * Codex wraps the call as `{ server, tool, arguments }`: the card reads the
 * arguments. Kimi's `tool-Agent` and a `tool-Task` that still carries the
 * proxy wrapper `{ toolCallId, toolName, args }` read the same way. Any other part is returned as it is.
 */
export function normalizeManagedTaskPart(part: any): any {
  if (!part || typeof part !== "object") return part
  if (part.type === "tool-Task") {
    const unwrapped = proxiedArgs(part.input)
    return unwrapped === part.input ? part : { ...part, input: unwrapped }
  }
  if (!MANAGED_TASK_PART_TYPES.has(part.type) && !AGENT_PART_TYPES.has(part.type)) return part
  const input = part.input
  const args = input && typeof input === "object" && input.arguments && typeof input.arguments === "object" ? input.arguments : proxiedArgs(input)
  return { ...part, type: "tool-Task", input: args }
}
