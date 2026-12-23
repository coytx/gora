/**
 * The system prompt sections an API agent shares with the other engines: how Gora's agents work (reply in the
 * owner's language, no promises of later reports, one question at a time), the Docker and agent-tool guides of
 * the host, RUN.md of the project and its structure map — the same functions the Claude and ACP engines call —
 * plus the working rules of the kit's own tools.
 */
import { buildAgentToolsGuide } from "../agent-tools/guide"
import { ACP_ENGINE_GUIDE } from "../engines/acp/turn-prompt"
import { buildRunGuideForCwd } from "../project-run-guide"
import { buildDockerGuide } from "../server-runtime/docker-guide"
import { buildStructureGuideForCwd } from "../structure/guide"

// i18n-ignore: instructions for the model
export const KIT_TOOL_RULES = `# Working rules
- Find code with Grep (a regular expression) and Glob (file names) before you read whole files; read a file with Read before you change it, and copy old_string for Edit exactly from the Read output.
- Several changes to one file: MultiEdit (all or nothing). A new file: Write. After a change that has tests or a build, run them with Bash and fix what fails before you report.
- For work with more than two steps keep a list with TodoWrite and mark each item done as you finish it.
- A long-running command (a dev server, a watcher, a big build): Bash with run_in_background, then BashOutput to read what it printed and KillShell to stop it. WebFetch reads a page by its URL; WebSearch (when you have it) finds pages. A skill or an MCP tool that fits the task is better than doing it by hand.
- A tool that is refused or fails tells you why in its result: read it and change your approach instead of repeating the call.
- When the work is done, stop and report in a few lines: what you changed, how you checked it, what is left.`

export interface KitPromptInput {
  cwd: string
  /** A turn with a working folder (not hub, document or locked phone). */
  workspaceTurn: boolean
  /** False when the caller's workspace context already carries the run guide. */
  runGuide?: boolean
}

/** The shared guides and the kit's rules for the system prompt of a workspace turn; empty for other turns. */
export async function kitSystemGuides(input: KitPromptInput): Promise<string> {
  if (!input.workspaceTurn) return ""
  const [runGuide, structureGuide] = await Promise.all([
    input.runGuide === false ? "" : buildRunGuideForCwd(input.cwd).catch(() => ""),
    buildStructureGuideForCwd(input.cwd).catch(() => ""),
  ])
  return [ACP_ENGINE_GUIDE, KIT_TOOL_RULES, buildDockerGuide(), buildAgentToolsGuide(), runGuide, structureGuide].filter(Boolean).join("\n\n")
}
