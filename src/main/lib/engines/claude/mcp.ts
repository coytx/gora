/**
 * The MCP servers of one Claude turn: the user's configured servers (config.ts),
 * the built-in browser/UI tooling, managed delegation (mandatory), the hub
 * life server for hub/document chats and the project orchestration server.
 * User-configured servers win on name clashes with the built-ins.
 *
 * A typed Home turn is answered without waiting for anyone's processes: the CLI
 * holds the first request until every external server has started (measured on
 * 2.1.330: an 8 s server, 8 s), so those go to the helpers, and only one the
 * owner names with `@` joins the turn. Gora's everyday in-process tools are in the
 * request itself instead of waiting behind the CLI's tool search.
 */
import { applyBuiltinMcpPolicyRecord } from "../../agent-mcp/builtin-policy"
import { getBuiltinMcpServersRecord } from "../../agent-mcp/builtin-servers"
import { isVoiceTurn } from "../../../../shared/device-context"
import { isLockedTurn, LOCKED_UNSUPPORTED_MESSAGE } from "../../life/locked-turn"
import { createGoraLifeMcpServer } from "../../life/mcp-server"
import { createLogger } from "../../log"
import { createProjectMcpServer, PROJECT_MCP_SERVER_NAME } from "../../project-orchestrator/tools"
import type { EngineTurn } from "../../runs/engine"
import { createManagedClaudeMcpServer, MANAGED_SUBAGENT_MCP_SERVER_NAME } from "../../subagents/managed-tools"
import { resolveUserMcpServers } from "./config"
import { parseMentions } from "./prompt"
import { hubClaudeMcpServers } from "../../gora-plugins/hub/expose"
import { resolveProjectPathFromWorktree } from "../../claude-config"
import { isPrivateSession } from "../acp/codex-docker-mode"
import { filterBuiltinMcpForAgent } from "../../gora-agents/tools"
import type { ClaudeTurnInput, PreparedClaudeTurn } from "./adapter"

const log = createLogger("claude-mcp")

export interface ClaudeTurnMcp {
  mcpServers: Record<string, any>
  /** The hub life server alone (a locked phone gets nothing else). */
  lifeMcp: unknown | null
  /** External servers kept out of a typed Home turn: its helpers have them. */
  helperServers: string[]
}

/** The external servers of a chat (processes and remote URLs): the built-ins its policy leaves on, then the user's own. */
async function externalServers(input: { lookupPath: string; cwd: string; sessionName: string; hubChat: boolean; chatId: string }): Promise<Record<string, any>> {
  const userServers = await resolveUserMcpServers(input.lookupPath)
  const allBuiltin = getBuiltinMcpServersRecord(input.sessionName, { cwd: input.cwd })
  // Hub chats are the life assistant: no Blender (HUB_EXCLUDED_BUILTINS), the rest unless the owner turned it off for the main chat.
  // Elsewhere Gora's policy decides (default: every project).
  // A system agent's own toolset list narrows what the policy leaves on.
  const builtin = filterBuiltinMcpForAgent(await applyBuiltinMcpPolicyRecord(allBuiltin, input.hubChat ? null : input.lookupPath, { hub: input.hubChat }), input.hubChat ? null : input.chatId)
  return { ...builtin, ...userServers }
}

/** The external servers a Home helper gets: the ones Home has and does not load itself. */
export function hubHelperMcpServers(cwd: string, sessionName: string, chatId: string): Promise<Record<string, any>> {
  return externalServers({ lookupPath: cwd, cwd, sessionName, hubChat: true, chatId })
}

/** The names the owner's `@` mentions of MCP servers and tools point at, as the CLI writes server names into tool ids. */
function mentionedServers(prompt: string): Set<string> {
  return new Set(parseMentions(prompt).toolMentions.map((mention) => (mention.startsWith("mcp__") ? mention.split("__")[1]! : mention)))
}

/**
 * The Gora tools a typed Home turn has in its request: what it does turn after turn. The CLI's tool search holds the
 * others (Mac control, office files, media and studio generation, …) until the model asks for one by name. With all
 * of them the request was about 70 KB larger, every turn; with none, each first use was a model call of its own.
 */
const HOME_DIRECT_TOOLS = new Set([
  "memory_graph", "evo_memory", "reminders", "gora", "project_manager", "diary", "documents", "people", "habits", "goals", "liabilities", "weather", "send_file", "device_action",
  "Task", "subagent_catalog", "subagent_status", "subagent_send", "subagent_stop",
])

function keepDirectTools(server: unknown): void {
  const tools = (server as { instance?: { _registeredTools?: Record<string, { _meta?: Record<string, unknown> }> } } | null)?.instance?._registeredTools
  for (const [name, tool] of Object.entries(tools ?? {})) {
    if (HOME_DIRECT_TOOLS.has(name)) tool._meta = { ...tool._meta, "anthropic/alwaysLoad": true }
  }
}

export async function resolveClaudeTurnMcpServers(turn: EngineTurn<ClaudeTurnInput, PreparedClaudeTurn>, resolvedModel: string | undefined): Promise<ClaudeTurnMcp> {
  const { input, run, scope } = turn
  const hubChat = scope.hub || scope.document
  const abortController = run.abortController
  const lookupPath = input.projectPath || scope.cwd

  const typedHome = scope.hub && !scope.document && !isLockedTurn(input.deviceContext) && !isVoiceTurn(input.deviceContext)
  let mcpServers = await externalServers({ lookupPath, cwd: scope.cwd, sessionName: input.subChatId, hubChat, chatId: input.chatId })
  // With helpers switched off there is nobody to hand them to: the turn keeps them.
  let helperServers: string[] = []
  if (typedHome && input.enableTasks !== false) {
    const mentioned = mentionedServers(input.prompt)
    const named = (name: string) => mentioned.has(name.replace(/[^a-zA-Z0-9_-]/g, "_"))
    helperServers = Object.keys(mcpServers).filter((name) => !named(name))
    mcpServers = Object.fromEntries(Object.entries(mcpServers).filter(([name]) => named(name)))
  }

  // Managed delegation is mandatory: initialization errors fail this turn,
  // rather than silently reopening the SDK's native Task path.
  const managedSubagents = await createManagedClaudeMcpServer({
    parent: { runId: run.runId, subChatId: input.subChatId, chatId: input.chatId },
    provider: "claude-code",
    model: resolvedModel,
    cwd: scope.cwd,
    mode: input.mode,
    signal: abortController.signal,
    noPreview: hubChat,
    helperServers,
  })
  mcpServers = { ...mcpServers, [MANAGED_SUBAGENT_MCP_SERVER_NAME]: managedSubagents }

  let lifeMcp: unknown | null = null
  if (hubChat) {
    // Hub-only in-process life MCP (notes / diary / habits …).
    try {
      lifeMcp = await createGoraLifeMcpServer({
        sourceChatId: input.chatId,
        subChatId: input.subChatId,
        deviceContext: input.deviceContext,
        runId: run.runId,
        requestId: `${input.subChatId}:${run.runId}`,
        documentContext: input.documentContext,
        engine: "claude",
      })
      mcpServers = { ...mcpServers, "gora-life": lifeMcp }
      log.debug("injected gora-life MCP for the hub chat")
    } catch (error) {
      log.error("failed to create gora-life MCP:", error)
    }
  } else {
    // Project orchestration: project_tasks in project chats, task_report in task chats.
    try {
      const projectMcp = await createProjectMcpServer({ chatId: input.chatId, subChatId: input.subChatId, runId: run.runId })
      if (projectMcp) mcpServers = { ...mcpServers, [PROJECT_MCP_SERVER_NAME]: projectMcp }
    } catch (error) {
      log.error("failed to create gora-project MCP:", error)
    }
  }
  // The tools of the plugins' remote servers: one in-process server per plugin, so no credential or token is in this run's config.
  if (!hubChat && input.mode !== "plan" && !isLockedTurn(input.deviceContext) && !isPrivateSession(scope.cwd, input.chatId)) {
    try {
      mcpServers = { ...(await hubClaudeMcpServers({ projectPath: resolveProjectPathFromWorktree(scope.cwd) || lookupPath, signal: abortController.signal })), ...mcpServers }
    } catch (error) {
      log.error("failed to create the plugin servers:", error)
    }
  }
  if (isLockedTurn(input.deviceContext) && (!hubChat || turn.documentPrompt || !lifeMcp)) throw new Error(LOCKED_UNSUPPORTED_MESSAGE)
  if (typedHome) {
    keepDirectTools(managedSubagents)
    keepDirectTools(lifeMcp)
  }
  log.debug(`mcp servers: ${Object.keys(mcpServers).join(", ") || "(none)"}${helperServers.length ? `; for helpers: ${helperServers.join(", ")}` : ""}`)
  return { mcpServers, lifeMcp, helperServers }
}
