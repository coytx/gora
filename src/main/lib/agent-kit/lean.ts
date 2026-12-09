/**
 * The lean turn: what a weak or local model gets instead of the full agent. Eight tools and a short prompt, because
 * every tool definition and every guide costs prompt tokens on a slow server and gives a small model more ways to
 * go wrong. Decided in profile.ts (`isLeanProfile`).
 *
 * Kept: Read, Write, Edit, Bash, Grep, Glob, AskUserQuestion and Task, the way to hand a job to another model (plan mode:
 * no Edit or Bash, ExitPlanMode instead). Dropped: MultiEdit, TodoWrite, skills, MCP servers, the web tools, preview and
 * the other managed tools, BashOutput and KillShell.
 */
import type { WorkspaceAccess } from "../openai-compatible/workspace-tools"

/** Tools a lean turn keeps (the ones that exist in this turn; nothing is added). */
export const LEAN_TOOLS = ["Read", "Write", "Edit", "Bash", "Grep", "Glob", "AskUserQuestion", "ask_main", "ExitPlanMode", "Task"] as const
const LEAN_SET = new Set<string>(LEAN_TOOLS)
/** The most tools a lean turn shows the model. */
export const LEAN_TOOL_CAP = 8

/** Remove every tool a lean turn does not keep, in place. Returns what was removed. */
export function trimToolsForLean(tools: Record<string, any>): string[] {
  const removed: string[] = []
  for (const name of Object.keys(tools)) {
    if (!LEAN_SET.has(name)) { delete tools[name]; removed.push(name) }
  }
  // Bash without a way to read a background shell: «run_in_background» would start a job the model can never read or stop (a live run
  // did exactly that and ended up polling with `sleep`), so a lean turn runs every command in the foreground.
  const bash = tools.Bash
  if (bash && !tools.BashOutput && typeof bash.inputSchema?.omit === "function") {
    const run = bash.execute
    tools.Bash = { ...bash, inputSchema: bash.inputSchema.omit({ run_in_background: true }), ...(run ? { execute: (args: any, options: any) => run(args && typeof args === "object" ? { ...args, run_in_background: undefined } : args, options) } : {}) }
  }
  // Over the cap (it cannot be, with the tools a turn has): the hand-off and the questions give way before the editing tools.
  const order = ["Task", "AskUserQuestion"]
  for (const name of order) {
    if (Object.keys(tools).length <= LEAN_TOOL_CAP) break
    if (tools[name]) { delete tools[name]; removed.push(name) }
  }
  return removed
}

// i18n-ignore: instructions for the model
const RULES = `# How to work
- Look before you change: Grep finds code by a regular expression, Glob finds files by name, Read shows a file. Read a file before you Edit it and copy old_string exactly from the Read output.
- Make the change with Edit (one place) or Write (a new file). Then run the project's tests or build with Bash and fix what fails.
- Call one tool at a time and read its result. If a tool is refused or fails, read why and change your approach; do not repeat the same call.
- When the work is done, stop and answer in a few lines: what you changed, how you checked it, what is left.`

export interface LeanPromptInput {
  access: WorkspaceAccess
  cwd: string
  plan: boolean
  /** Task is among the tools. */
  delegates: boolean
}

/** The whole system prompt of a lean turn (the caller adds hook context after it). */
export function leanSystemPrompt(input: LeanPromptInput): string {
  const where = input.access === "none" ? "" : `\nThe project folder is ${input.cwd}; every path is inside it.`
  const mode = input.plan
    ? "\nPlan mode: you only look. Write a short plan (about 15 lines) into a .md file, then call ExitPlanMode with that plan. Do not change code and do not run commands."
    : input.access === "read" || input.access === "files" ? "\nYou may read this folder but not run commands." : ""
  const helper = input.delegates ? "\nTask hands a separate job to a helper model and returns its report." : ""
  return `You are the Gora project assistant. You work with tools in the owner's project; answer in the owner's language.${where}${mode}${helper}\n\n${RULES}`
}

/** The step cap and the history window a lean turn uses are in profile.ts (LEAN_MAX_STEPS) and runtime.ts. */
