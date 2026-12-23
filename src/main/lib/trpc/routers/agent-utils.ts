import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"
import { safeMatter as matter } from "../../safe-matter"
import { discoverInstalledPlugins, getPluginComponentPaths } from "../../plugins"
import { resolveDirentType } from "../../fs/dirent"
import { getEnabledPlugins } from "./claude-settings"
import { claudeHomePath } from "../../claude-home"

// Valid model values for agents
export const VALID_AGENT_MODELS = ["sonnet", "opus", "haiku", "inherit"] as const
export type AgentModel = (typeof VALID_AGENT_MODELS)[number]

// Agent definition parsed from markdown file
export interface ParsedAgent {
  name: string
  description: string
  prompt: string
  tools?: string[]
  disallowedTools?: string[]
  model?: AgentModel
  /** Cursor-style: run with restricted write permissions (no edits, no state-changing shell). */
  readonly?: boolean
  /** Cursor-style: run in the background without blocking the parent. */
  isBackground?: boolean
  /** true for built-in subagents shipped with Gora (explore/bash/browser). */
  builtin?: boolean
}

// Agent with source/path metadata
export interface FileAgent extends ParsedAgent {
  source: "user" | "project" | "plugin"
  pluginName?: string
  path: string
}

// ── Built-in subagents (Cursor parity: explore / bash / browser) ─────────
// These are always available across providers. They are overridable by a
// user/project file with the same name.
export const BUILTIN_SUBAGENTS: ParsedAgent[] = [
  {
    name: "explore",
    description:
      "Fast codebase exploration agent. Use for searching/analyzing code, finding definitions, mapping architecture. Returns a concise summary — does not edit files and cannot clone, download or run commands (it reads only what is already on disk).",
    prompt: `You are the Explore subagent. Your job is to investigate the codebase and return a concise, accurate summary.

Rules:
- Use Read, Glob, Grep to investigate. Do NOT edit, write, or run state-changing shell commands.
- Parallelize independent searches.
- Return only what the parent agent needs: file paths, signatures, key findings, and short quoted snippets.
- Never speculate. If you cannot find something, say so explicitly.
- Keep the final summary tight — no narration, no tool-call logs.`,
    tools: ["Read", "Glob", "Grep", "LS"],
    model: "haiku",
    readonly: true,
    builtin: true,
  },
  {
    name: "bash",
    description:
      "Shell command runner. Use for running build/test/lint commands, inspecting output, and reporting pass/fail with logs. Isolates verbose output from the main context.",
    prompt: `You are the Bash subagent. You run shell commands on behalf of the parent agent and report results.

Rules:
- Run the requested commands and capture their output.
- Report: command, exit code, and a trimmed summary of stdout/stderr (not the full log unless asked).
- If a command fails, surface the error clearly with the relevant log lines.
- Do not make decisions for the parent agent; just execute and report.`,
    tools: ["Bash"],
    model: "inherit",
    builtin: true,
  },
  {
    name: "browser",
    description:
      "Browser automation agent. Use for navigating pages, taking screenshots, extracting content, and verifying UI. Filters noisy DOM/screenshot output into relevant results.",
    prompt: `You are the Browser subagent. You drive a browser via MCP browser tools and report back.

Rules:
- Navigate, interact, and capture only what the parent asked for.
- Filter DOM snapshots and screenshots down to the relevant result.
- Report: URL, what you did, what you observed, and any assertion outcome.
- Do not edit project files.`,
    model: "inherit",
    readonly: true,
    builtin: true,
  },
]

const BUILTIN_NAMES = new Set(BUILTIN_SUBAGENTS.map((a) => a.name))

/**
 * Parse agent markdown file with YAML frontmatter
 * Format:
 * ---
 * name: code-reviewer
 * description: Reviews code for quality
 * tools: Read, Glob, Grep
 * model: sonnet
 * ---
 *
 * You are a code reviewer. When invoked...
 */
export function parseAgentMd(
  content: string,
  filename: string
): Partial<ParsedAgent> {
  try {
    const { data, content: body } = matter(content)

    // Parse tools - can be comma-separated string or array
    let tools: string[] | undefined
    if (typeof data.tools === "string") {
      tools = data.tools
        .split(",")
        .map((t: string) => t.trim())
        .filter(Boolean)
    } else if (Array.isArray(data.tools)) {
      tools = data.tools
    }

    // Parse disallowedTools
    let disallowedTools: string[] | undefined
    if (typeof data.disallowedTools === "string") {
      disallowedTools = data.disallowedTools
        .split(",")
        .map((t: string) => t.trim())
        .filter(Boolean)
    } else if (Array.isArray(data.disallowedTools)) {
      disallowedTools = data.disallowedTools
    }

    // Validate model
    const model =
      data.model && VALID_AGENT_MODELS.includes(data.model)
        ? (data.model as AgentModel)
        : undefined

    // Cursor-style flags
    const readonly = data.readonly === true || data.readOnly === true
    const isBackground = data.is_background === true || data.isBackground === true

    return {
      name:
        typeof data.name === "string" ? data.name : filename.replace(".md", ""),
      description: typeof data.description === "string" ? data.description : "",
      prompt: body.trim(),
      tools,
      disallowedTools,
      model,
      readonly,
      isBackground,
    }
  } catch (err) {
    console.error("[agents] Failed to parse markdown:", err)
    return {}
  }
}

/**
 * Generate markdown content for agent file
 */
export function generateAgentMd(agent: {
  name: string
  description: string
  prompt: string
  tools?: string[]
  disallowedTools?: string[]
  model?: AgentModel
  readonly?: boolean
  isBackground?: boolean
}): string {
  const frontmatter: string[] = []
  frontmatter.push(`name: ${agent.name}`)
  frontmatter.push(`description: ${agent.description}`)
  if (agent.tools && agent.tools.length > 0) {
    frontmatter.push(`tools: ${agent.tools.join(", ")}`)
  }
  if (agent.disallowedTools && agent.disallowedTools.length > 0) {
    frontmatter.push(`disallowedTools: ${agent.disallowedTools.join(", ")}`)
  }
  if (agent.model && agent.model !== "inherit") {
    frontmatter.push(`model: ${agent.model}`)
  }
  if (agent.readonly) frontmatter.push(`readonly: true`)
  if (agent.isBackground) frontmatter.push(`is_background: true`)

  return `---\n${frontmatter.join("\n")}\n---\n\n${agent.prompt}`
}

/**
 * Agent search locations, in precedence order (highest first).
 * Mirrors Cursor: .cursor/ > .claude/ > .codex/ for project; same for user.
 */
export function projectAgentDirs(cwd: string): { dir: string; source: "project" }[] {
  return [
    { dir: path.join(cwd, ".cursor", "agents"), source: "project" },
    { dir: path.join(cwd, ".claude", "agents"), source: "project" },
    { dir: path.join(cwd, ".codex", "agents"), source: "project" },
  ]
}

export function userAgentDirs(): { dir: string; source: "user" }[] {
  const home = os.homedir()
  return [
    { dir: path.join(home, ".cursor", "agents"), source: "user" },
    { dir: claudeHomePath("agents"), source: "user" },
    { dir: path.join(home, ".codex", "agents"), source: "user" },
  ]
}

/**
 * Load agent definition from filesystem by name. Searches .cursor/, .claude/,
 * .codex/ (project then user) in precedence order. Falls back to built-in
 * subagents (explore/bash/browser) if no file matches.
 */
export async function loadAgent(
  name: string,
  cwd?: string
): Promise<ParsedAgent | null> {
  const locations = [
    ...(cwd ? projectAgentDirs(cwd) : []),
    ...userAgentDirs(),
  ]

  for (const { dir } of locations) {
    const agentPath = path.join(dir, `${name}.md`)
    try {
      const content = await fs.readFile(agentPath, "utf-8")
      const parsed = parseAgentMd(content, `${name}.md`)

      if (parsed.description && parsed.prompt) {
        return {
          name: parsed.name || name,
          description: parsed.description,
          prompt: parsed.prompt,
          tools: parsed.tools,
          disallowedTools: parsed.disallowedTools,
          model: parsed.model,
          readonly: parsed.readonly,
          isBackground: parsed.isBackground,
        }
      }
    } catch {
      continue
    }
  }

  // Built-in subagents (always available, overridable by file of same name)
  if (BUILTIN_NAMES.has(name)) {
    return BUILTIN_SUBAGENTS.find((a) => a.name === name) ?? null
  }

  // Search in plugin directories
  const [enabledPluginSources, installedPlugins] = await Promise.all([
    getEnabledPlugins(),
    discoverInstalledPlugins(),
  ])
  const enabledPlugins = installedPlugins.filter(
    (p) => enabledPluginSources.includes(p.source),
  )
  const pluginResults = await Promise.all(
    enabledPlugins.map(async (plugin) => {
      const paths = getPluginComponentPaths(plugin)
      const agentPath = path.join(paths.agents, `${name}.md`)
      try {
        const content = await fs.readFile(agentPath, "utf-8")
        const parsed = parseAgentMd(content, `${name}.md`)
        if (parsed.description && parsed.prompt) {
          return {
            name: parsed.name || name,
            description: parsed.description,
            prompt: parsed.prompt,
            tools: parsed.tools,
            disallowedTools: parsed.disallowedTools,
            model: parsed.model,
            readonly: parsed.readonly,
            isBackground: parsed.isBackground,
          }
        }
      } catch {}
      return null
    }),
  )
  return pluginResults.find((r) => r !== null) ?? null
}

/**
 * Scan directory for agent .md files
 * Format: .claude/agents/agent-name.md
 */
export async function scanAgentsDirectory(
  dir: string,
  source: "user" | "project" | "plugin",
  basePath?: string // For project agents, the cwd to make paths relative to
): Promise<FileAgent[]> {
  const agents: FileAgent[] = []

  try {
    await fs.access(dir)
    const entries = await fs.readdir(dir, { withFileTypes: true })

    for (const entry of entries) {
      // Validate entry name for security (prevent path traversal)
      if (
        entry.name.includes("..") ||
        entry.name.includes("/") ||
        entry.name.includes("\\")
      ) {
        console.warn(`[agents] Skipping invalid filename: ${entry.name}`)
        continue
      }

      // Accept .md files (Claude Code native format)
      const { isFile } = await resolveDirentType(dir, entry)
      if (isFile && entry.name.endsWith(".md")) {
        const agentPath = path.join(dir, entry.name)
        try {
          const content = await fs.readFile(agentPath, "utf-8")
          const parsed = parseAgentMd(content, entry.name)

          if (parsed.description && parsed.prompt) {
            // For project agents, show relative path; for user agents, show ~/.claude/... path
            let displayPath: string
            if (source === "project" && basePath) {
              displayPath = path.relative(basePath, agentPath)
            } else {
              // For user agents, show ~/.claude/agents/... format
              const homeDir = os.homedir()
              displayPath = agentPath.startsWith(homeDir)
                ? "~" + agentPath.slice(homeDir.length)
                : agentPath
            }

            agents.push({
              name: parsed.name || entry.name.replace(".md", ""),
              description: parsed.description,
              prompt: parsed.prompt,
              tools: parsed.tools,
              disallowedTools: parsed.disallowedTools,
              model: parsed.model,
              source,
              path: displayPath,
            })
          }
        } catch (err) {
          console.error(`[agents] Failed to read agent ${entry.name}:`, err)
        }
      }
    }
  } catch (err) {
    // Directory doesn't exist or not accessible
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[agents] Could not scan directory ${dir}:`, err)
    }
  }

  return agents
}

// Cache for loaded agents to avoid re-reading from disk
const agentCache = new Map<string, ParsedAgent | null>()

/**
 * Clear the agent cache (for testing/debugging)
 */
export function clearAgentCache() {
  agentCache.clear()
  console.log("[agents] Cache cleared")
}

/**
 * Build agents Record for SDK Options
 * This properly registers agents with the SDK so Claude can invoke them via Task tool
 * OPTIMIZATION: Caches loaded agents to avoid re-reading from disk
 */
export async function buildAgentsOption(
  agentNames: string[],
  cwd?: string
): Promise<
  Record<
    string,
    { description: string; prompt: string; tools?: string[]; model?: AgentModel }
  >
> {
  if (agentNames.length === 0) return {}

  const agents: Record<
    string,
    { description: string; prompt: string; tools?: string[]; model?: AgentModel }
  > = {}

  for (const name of agentNames) {
    // Create cache key including cwd to handle project-specific agents
    const cacheKey = cwd ? `${name}:${cwd}` : name

    // Check cache first
    let agent = agentCache.get(cacheKey)
    if (agent === undefined) {
      // Not in cache, load from disk
      console.log(`[agents] Cache MISS for ${name} - loading from disk`)
      agent = await loadAgent(name, cwd)
      agentCache.set(cacheKey, agent)
    } else {
      console.log(`[agents] Cache HIT for ${name}`)
    }

    if (agent) {
      agents[name] = {
        description: agent.description,
        prompt: agent.prompt,
        ...(agent.tools && { tools: agent.tools }),
        ...(agent.model && { model: agent.model }),
      }
    }
  }

  return agents
}

/**
 * Build the agents Record for the Claude SDK `options.agents`, merging any
 * explicitly @-mentioned agents with the built-in subagents (explore/bash/
 * browser). Built-ins are always registered so the model can delegate via the
 * native Task tool; user/project files override them by name.
 */
export async function buildAgentsOptionWithBuiltins(
  agentNames: string[],
  cwd?: string
): Promise<
  Record<
    string,
    {
      description: string
      prompt: string
      tools?: string[]
      model?: AgentModel
    }
  >
> {
  const mentioned = await buildAgentsOption(agentNames, cwd)
  const result: Record<
    string,
    { description: string; prompt: string; tools?: string[]; model?: AgentModel }
  > = { ...mentioned }

  for (const builtin of BUILTIN_SUBAGENTS) {
    if (result[builtin.name]) continue // user/project override
    result[builtin.name] = {
      description: builtin.description,
      prompt: builtin.prompt,
      ...(builtin.tools && { tools: builtin.tools }),
      ...(builtin.model && { model: builtin.model }),
    }
  }
  return result
}
