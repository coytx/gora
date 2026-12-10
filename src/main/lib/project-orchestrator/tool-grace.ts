/**
 * How long the stall watchdog believes a tool call that has not returned is «work in flight» (a build, a test run)
 * and not a hang. A build or a deploy watch may run for the Bash limit and more; a tool with its own short timeout
 * (a screenshot has 45 s) that is still out after a few minutes is stuck, so the watchdog may flag the task.
 */

/** Builds, test runs, deploy watches, subagent calls and anything unknown. */
export const LONG_TOOL_GRACE_MS = 45 * 60_000
/** A tool that has its own short timeout and an outer deadline. */
export const SCREENSHOT_GRACE_MS = 4 * 60_000
/** File and web tools: instant or bounded by their own timeouts. */
export const SHORT_TOOL_GRACE_MS = 5 * 60_000

const SHORT_TOOLS = new Set(["read", "write", "edit", "multiedit", "notebookedit", "glob", "grep", "ls", "webfetch", "websearch", "todowrite", "send_file"])

/** `mcp__server__screenshot` and `screenshot` are the same tool. */
function baseName(toolName: string): string {
  const parts = toolName.toLowerCase().split("__")
  return parts[parts.length - 1] ?? ""
}

export function toolGraceMs(toolName?: string | null): number {
  if (!toolName) return LONG_TOOL_GRACE_MS
  const name = baseName(toolName)
  if (name === "screenshot") return SCREENSHOT_GRACE_MS
  if (SHORT_TOOLS.has(name)) return SHORT_TOOL_GRACE_MS
  return LONG_TOOL_GRACE_MS
}
