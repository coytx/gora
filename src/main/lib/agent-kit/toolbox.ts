/**
 * The tools an API agent gets besides its workspace tools, assembled once for the chat and for a Task child so the
 * two cannot drift apart: the owner's skills (a Skill tool and its index), MCP servers (the plugin registry and, with
 * the kit, Gora's built-ins: the browser `interix`, `scrapling`, `decisions`, Blender), the hub's plugin tools and
 * Gora's own managed tools (preview, verify, agent processes, mobile; for a child without the Task family, which
 * stays the main agent's: a child does not start children of its own).
 *
 * A turn that may not run code (plan mode, a private project, hub, document, locked phone: access is not "full") gets
 * skills at most, never an MCP server (a server reaches the host).
 */
import { createSkillTool, listSkillsForAgents, skillsGuide, type SkillIndexEntry } from "../agent-skills/api-skills"
import { getBuiltinMcpServersRecord } from "../agent-mcp/builtin-servers"
import { applyBuiltinMcpPolicyRecord } from "../agent-mcp/builtin-policy"
import { resolveProjectPathFromWorktree } from "../claude-config"
import { activeGoraMcpServers } from "../gora-plugins/active"
import { hubAiSdkTools } from "../gora-plugins/hub/expose"
import { createMcpToolset, mcpGuide, type McpToolset } from "../gora-plugins/mcp-client"
import type { GoraMcpServer } from "../gora-plugins/mcp-registry"
import { createManagedAcpTools, type ManagedSubagentToolContext } from "../subagents/managed-tools"
import type { WorkspaceAccess } from "../openai-compatible/workspace-tools"
import { pooledConnect } from "./mcp-pool"
import { guardBrowserTools } from "./browser-guard"

export interface PluginToolsInput {
  access: WorkspaceAccess
  cwd: string
  signal: AbortSignal
  /** The agent kit is on: Gora's built-in MCP servers are offered too, and connections are pooled for `poolScope`. */
  kit: boolean
  /** A chat: its connections are kept between its turns. A child passes none: its servers end with it. */
  poolScope?: string
  /** The name the browser MCP gives its session. */
  sessionName: string
  /** The plugins' remote servers through the hub: not in a hub or document turn, not on a locked phone. */
  hubTools: boolean
}

export interface PluginTools {
  tools: Record<string, any>
  skills: SkillIndexEntry[]
  serverNames: string[]
  /** MCP servers that did not start (their tools are absent this turn). */
  failedServers: string[]
  guide: string
  close(): Promise<void>
}

/** Gora's built-in MCP servers as registry servers, with the owner's MCP policy applied for this project. */
export async function builtinMcpServers(input: { cwd: string; projectPath: string; sessionName: string }): Promise<GoraMcpServer[]> {
  const record = getBuiltinMcpServersRecord(input.sessionName, { cwd: input.cwd })
  const allowed = await applyBuiltinMcpPolicyRecord(record, input.projectPath, { hub: false })
  return Object.entries(allowed).map(([name, config]) => ({ name, owner: "builtin", transport: "stdio" as const, command: config.command, args: config.args ?? [], ...(config.env ? { env: config.env } : {}) }))
}

export async function loadPluginTools(input: PluginToolsInput): Promise<PluginTools> {
  const result: PluginTools = { tools: {}, skills: [], serverNames: [], failedServers: [], guide: "", close: async () => undefined }
  if (input.access === "none") return result
  result.skills = await listSkillsForAgents({ cwd: input.cwd })
  Object.assign(result.tools, createSkillTool(result.skills))
  let mcp: McpToolset | undefined
  if (input.access === "full") {
    const projectPath = resolveProjectPathFromWorktree(input.cwd) || input.cwd
    const registry = await activeGoraMcpServers({ projectPath })
    const taken = new Set(registry.map((server) => server.name))
    const builtin = input.kit ? (await builtinMcpServers({ cwd: input.cwd, projectPath, sessionName: input.sessionName }).catch(() => [])).filter((server) => !taken.has(server.name)) : []
    mcp = await createMcpToolset([...registry, ...builtin], { signal: input.signal, ...(input.kit && input.poolScope ? { connect: pooledConnect(input.poolScope) } : {}) })
    // The browser tools refuse private addresses, as WebFetch does.
    if (input.kit) guardBrowserTools(mcp.tools)
    Object.assign(result.tools, mcp.tools)
    result.failedServers = mcp.failed
    if (input.hubTools) Object.assign(result.tools, await hubAiSdkTools({ projectPath, signal: input.signal }))
    result.serverNames = [...new Set(Object.keys(mcp.tools).map((name) => name.split("__")[1]!))]
  }
  result.guide = [skillsGuide(result.skills), mcpGuide(result.serverNames)].filter(Boolean).join("\n\n")
  result.close = async () => { await mcp?.close() }
  return result
}

// i18n-ignore: instructions for the model
/** A line for the system prompt when MCP servers did not start, so the model does not guess at tools that are not there. */
export function mcpFailureNote(failed: readonly string[]): string {
  return failed.length ? `# MCP servers that did not start\nThese servers did not start for this turn, so their tools are not available: ${failed.join(", ")}. Do not call tools of them; if the task needs one, tell the owner it is unavailable.` : ""
}

/** The tools that start and steer children (managed-tools.ts); a child has none of them. */
const SUBAGENT_FAMILY = new Set(["Task", "subagent_catalog", "subagent_recommend", "subagent_status", "subagent_stop", "subagent_send"])

/** Gora's managed tools for a Task child: everything the main agent has except the Task family (nested Task is off). */
export function childManagedTools(context: ManagedSubagentToolContext): Record<string, any> {
  return Object.fromEntries(Object.entries(createManagedAcpTools(context)).filter(([name]) => !SUBAGENT_FAMILY.has(name)))
}

export interface AgentToolLimits { tools?: string[]; disallowedTools?: string[]; readonly?: boolean }

const KEEP_ALWAYS = new Set(["ask_main", "AskUserQuestion", "Skill", "TodoWrite"])
/** A read-only child keeps these and nothing else: an allow-list, so a tool added later (MCP, preview, mobile) is not silently allowed. */
const READONLY_TOOLS = new Set(["Read", "Glob", "Grep", "WebFetch", "WebSearch", ...KEEP_ALWAYS])
/** BashOutput and KillShell belong to Bash: whoever may run Bash may read and stop its shells. */
const toolFamily = (name: string) => (name === "BashOutput" || name === "KillShell" ? "bash" : name.toLowerCase())

interface LimitEntry { name: string; pattern: string | null }
/** `Bash(git:*)` -> { bash, "git:*" }; `mcp__interix` stays a prefix: how an agent definition names a tool. */
const parseEntry = (value: string): LimitEntry => {
  const open = value.indexOf("(")
  const close = value.lastIndexOf(")")
  return open < 0 ? { name: value.trim().toLowerCase(), pattern: null } : { name: value.slice(0, open).trim().toLowerCase(), pattern: close > open ? value.slice(open + 1, close).trim() : "" }
}
const matches = (entry: LimitEntry, name: string) => { const n = toolFamily(name); return n === entry.name || (entry.name.startsWith("mcp__") && n.startsWith(entry.name)) }

/** A shell command that chains or substitutes another one: a prefix rule cannot vouch for it. */
const SHELL_CHAINING = /[;&|`\n\r<>]|\$\(|\$\{/

/** Whether `command` is covered by a Claude-style Bash pattern: `git:*` (a command starting with `git`) or an exact command. Never a chained command. */
export function bashPatternAllows(pattern: string, command: string): boolean {
  const text = command.trim()
  if (!pattern || !text || SHELL_CHAINING.test(text)) return false
  if (pattern.endsWith(":*")) { const prefix = pattern.slice(0, -2).trim(); return prefix.length > 0 && (text === prefix || text.startsWith(`${prefix} `)) }
  return text === pattern
}

/** Bash limited to the commands the patterns allow (and, for a deny pattern, not those). */
function limitBash(tool: any, allowPatterns: string[], denyPatterns: string[]): void {
  const execute = tool.execute
  if (!execute) return
  tool.execute = async (args: any, options: any) => {
    const command = String(args?.command ?? "")
    if (denyPatterns.some((pattern) => bashPatternAllows(pattern, command) || (pattern.endsWith(":*") && new RegExp(`(^|[\\s;&|(\`])${pattern.slice(0, -2).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`).test(command)))) throw new Error("This command is not allowed for this agent type.") // i18n-ignore: tool refusal read by the model
    if (allowPatterns.length && !allowPatterns.some((pattern) => bashPatternAllows(pattern, command))) throw new Error(`This agent type may run only these commands with Bash: ${allowPatterns.join(", ")} (one command, no chaining).`) // i18n-ignore: tool refusal read by the model
    return execute(args, options)
  }
}

/**
 * A configured agent type's own tool limits (its `tools` allow-list, `disallowedTools` and `readonly`), enforced on the whole
 * set of a child, not only said in its brief. The tools for talking to the main agent and the skills stay. A pattern on
 * Bash (`Bash(git:*)`) keeps Bash but only for matching commands (no chaining); a pattern on any other tool cannot be
 * enforced, so an allow entry like that grants nothing and a deny entry removes the tool. Returns what was removed.
 */
export function limitToolsToAgent(tools: Record<string, any>, limits: AgentToolLimits): string[] {
  const allow = (limits.tools ?? []).map(parseEntry).filter((entry) => entry.name)
  const deny = (limits.disallowedTools ?? []).map(parseEntry).filter((entry) => entry.name)
  const removed: string[] = []
  const bashAllow = allow.filter((entry) => entry.name === "bash")
  const bashAllowAll = bashAllow.some((entry) => entry.pattern === null)
  const allowPatterns = bashAllowAll ? [] : bashAllow.map((entry) => entry.pattern ?? "").filter(Boolean)
  const denyPatterns = deny.filter((entry) => entry.name === "bash" && entry.pattern).map((entry) => entry.pattern!)
  for (const name of Object.keys(tools)) {
    if (KEEP_ALWAYS.has(name)) continue
    const denied = deny.some((entry) => matches(entry, name) && (entry.pattern === null || toolFamily(name) !== "bash"))
    const allowed = allow.length === 0 || allow.some((entry) => matches(entry, name) && (entry.pattern === null || toolFamily(name) === "bash"))
    const blocked = !allowed || denied || (limits.readonly === true && !READONLY_TOOLS.has(name))
    if (blocked) { delete tools[name]; removed.push(name) }
  }
  if (tools.Bash && (allowPatterns.length || denyPatterns.length)) limitBash(tools.Bash, allowPatterns, denyPatterns)
  return removed
}
