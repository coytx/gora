/**
 * Tool permission rules shared by the engines: the pure part of what used to live inside the Claude engine's
 * `canUseTool` (engines/claude/approvals.ts). The Claude adapter and the API agent (agent-kit/guard.ts) read the
 * same rules, so the plan mode of one cannot drift from the other.
 *
 * Pure: no database, no engine state. The dev-server cap is a lookup in agent-processes and stays there.
 */

/**
 * The answer to ExitPlanMode in plan mode. The owner approves the plan from the plan card, so the call is
 * refused, but calmly: a shouted «DONT IMPLEMENT… FINISH CURRENT MESSAGE» made the model write a second,
 * defensive message after its summary («план готов, но я ничего не запускал») in every plan turn.
 */
export const EXIT_PLAN_MODE_DENIAL =
  "The plan is shown to the user in the plan card; they will approve it there. Do not start implementing. " +
  "End your turn now: do not repeat or restate the plan, and do not add a note that nothing was run."

/** Tools that run code or change things outside the plan file: never in plan mode. */
export const PLAN_MODE_BLOCKED_TOOLS: ReadonlySet<string> = new Set(["Bash", "NotebookEdit"])

/** Tools that write a file: in plan mode only a ".md" file. */
export const PLAN_MODE_FILE_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit"])

/**
 * The Blender MCP writes into the project (scenes, previews, exports, renders) and runs arbitrary Python, so in
 * plan mode only its read-only tools pass: scene_info, list_outputs and render_job (status, list, log).
 */
const BLENDER_TOOL_PREFIX = "mcp__blender__"
const PLAN_MODE_BLENDER_READ_TOOLS = new Set(["scene_info", "list_outputs"])
export function blenderBlockedInPlanMode(toolName: string, toolInput: Record<string, unknown>): boolean {
  if (!toolName.startsWith(BLENDER_TOOL_PREFIX)) return false
  const tool = toolName.slice(BLENDER_TOOL_PREFIX.length)
  if (PLAN_MODE_BLENDER_READ_TOOLS.has(tool)) return false
  if (tool === "render_job") return toolInput.action === "cancel"
  return true
}

/**
 * Why a tool call may not run in plan mode, or null. Plan mode only edits .md files, runs nothing and never
 * leaves the plan. `exitPlanModeIsOurs`: the engine has its own ExitPlanMode tool that answers the call itself
 * (the API agent's), so it is not refused here.
 */
export function planModeDenial(toolName: string, toolInput: Record<string, unknown>, options: { exitPlanModeIsOurs?: boolean } = {}): string | null {
  if (PLAN_MODE_FILE_TOOLS.has(toolName)) {
    const filePath = typeof toolInput.file_path === "string" ? toolInput.file_path : ""
    return /\.md$/i.test(filePath) ? null : 'Only ".md" files can be modified in plan mode.'
  }
  if (toolName === "ExitPlanMode") return options.exitPlanModeIsOurs ? null : EXIT_PLAN_MODE_DENIAL
  if (PLAN_MODE_BLOCKED_TOOLS.has(toolName) || blenderBlockedInPlanMode(toolName, toolInput)) return `Tool "${toolName}" blocked in plan mode.`
  return null
}
