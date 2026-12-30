/**
 * Built-in MCP servers made available to every Gora agent (Claude, Codex,
 * OpenCode, Qwen). These give agents a real browser + UI-extraction toolset
 * (the `interix` browser-control MCP and the `scrapling` scraping MCP) so they
 * can open live pages, inspect them, and scaffold UI.
 *
 * Also exposes `decisions` (decisions-mcp): cheap decision-model scans (Jev,
 * Clef, …) of large file sets — locate a bug from its symptoms, classify/filter files.
 *
 * Configs are read from the user's Cursor MCP file (~/.cursor/mcp.json), then
 * the Claude Code user config (~/.claude.json), so we reuse the exact servers
 * the user already runs instead of hardcoding paths.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { tool } from "ai"
import { z } from "zod"
import { AGENT_PROVIDER_IDS } from "../../../shared/provider-policy"

export interface StdioMcpServerConfig {
  command: string
  args?: string[]
  env?: Record<string, string>
}

/** Gora's own Blender MCP (src/main/lib/agent-mcp/blender): a stdio server shipped next to the server bundle. */
export const BLENDER_SERVER_NAME = "blender"

export interface BuiltinMcpOptions {
  /** The run's working folder: the Blender MCP keeps its files in `<cwd>/blender`. */
  cwd?: string
}

function blenderMcpScript(): string | null {
  const candidates = [
    process.env.GORA_BLENDER_MCP_SCRIPT?.trim(),
    typeof __dirname === "string" ? join(__dirname, "blender-mcp.cjs") : undefined,
  ]
  return candidates.find((path): path is string => Boolean(path) && existsSync(path as string)) ?? null
}

/**
 * The Blender MCP as a stdio config, or null where Blender is not set up: it
 * needs the MCP script (shipped with the server image) and the Blender install
 * on the profile volume (`<profile>/tools/blender/current/blender`, or
 * GORA_BLENDER_BIN). Always on for every agent engine; the owner scopes it or
 * turns it off in Settings → MCP (builtin-policy.ts).
 */
export function resolveBlenderServer(options: BuiltinMcpOptions = {}): StdioMcpServerConfig | null {
  const script = blenderMcpScript()
  if (!script) return null
  const profile = process.env.GORA_PROFILE?.trim()
  const toolsRoot = process.env.GORA_BLENDER_TOOLS?.trim() || (profile ? join(profile, "tools", "blender") : "")
  const binary = process.env.GORA_BLENDER_BIN?.trim() || (toolsRoot ? join(toolsRoot, "current", "blender") : "")
  if (!binary || !existsSync(binary)) return null
  const libs = join(toolsRoot || join(binary, "..", ".."), "libs-bookworm")
  return {
    // The server runs on plain node; under Electron (a desktop with Blender configured) use the PATH one.
    command: process.versions.electron ? "node" : process.execPath,
    args: [script],
    env: {
      GORA_BLENDER_BIN: binary,
      ...(existsSync(libs) ? { GORA_BLENDER_LIBS: libs } : {}),
      ...(toolsRoot ? { GORA_BLENDER_TOOLS: toolsRoot } : {}),
      ...(options.cwd ? { GORA_BLENDER_PROJECT_DIR: options.cwd } : {}),
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    },
  }
}

/** MCP servers we surface to agents by default, in priority order. */
const BUILTIN_SERVER_NAMES = ["interix", "scrapling", "decisions"] as const

/** Built-ins that provide browser tooling (the rest are general-purpose). */
const BROWSER_SERVER_NAMES = new Set<string>(["interix", "scrapling"])

let cache: Record<string, StdioMcpServerConfig> | null = null
let cacheMtime = 0

function cursorMcpPath(): string {
  return join(homedir(), ".cursor", "mcp.json")
}

function claudeUserConfigPath(): string {
  return join(homedir(), ".claude.json")
}

function configCandidates(): string[] {
  return [cursorMcpPath(), claudeUserConfigPath()]
}

/** Merge `mcpServers` from all candidate files; earlier files win on name clashes. */
function readCursorMcpServers(): Record<string, StdioMcpServerConfig> {
  const merged: Record<string, StdioMcpServerConfig> = {}
  for (const p of configCandidates()) {
    try {
      if (!existsSync(p)) continue
      const raw = readFileSync(p, "utf-8")
      const parsed = JSON.parse(raw)
      const servers = parsed?.mcpServers
      if (servers && typeof servers === "object") {
        for (const [name, cfg] of Object.entries(servers)) {
          if (!(name in merged)) merged[name] = cfg as StdioMcpServerConfig
        }
      }
    } catch {
      // Ignore malformed config
    }
  }
  return merged
}

/**
 * Built-in servers as a Claude-style record: { [name]: { command, args, env } }.
 * Only includes stdio servers that are actually configured on this machine.
 */
export function getBuiltinMcpServersRecord(
  sessionName?: string,
  options: BuiltinMcpOptions = {},
): Record<string, StdioMcpServerConfig> {
  const mtime = configCandidates().reduce(
    (max, p) => Math.max(max, existsSync(p) ? statSync(p).mtimeMs : 0),
    0,
  )
  if (!cache || mtime !== cacheMtime) {
    cache = null
    cacheMtime = mtime
  }
  if (!cache) {
  const all = readCursorMcpServers()
  const out: Record<string, StdioMcpServerConfig> = {}
  for (const name of BUILTIN_SERVER_NAMES) {
    const cfg = all[name]
    if (cfg && typeof cfg.command === "string" && cfg.command.trim()) {
      out[name] = {
        command: cfg.command,
        args: Array.isArray(cfg.args) ? cfg.args : [],
        ...(cfg.env && typeof cfg.env === "object" ? { env: cfg.env } : {}),
      }
    }
  }
  cache = out
  }
  const safeSession = sessionName
    ?.replace(/[^a-zA-Z0-9._-]+/g, "-")
    .slice(0, 80)
  const blender = resolveBlenderServer(options)
  return Object.fromEntries(
    Object.entries({ ...cache, ...(blender ? { [BLENDER_SERVER_NAME]: blender } : {}) }).map(([name, config]) => [
      name,
      {
        ...config,
        ...(name === "interix" && safeSession
          ? {
              env: {
                ...(config.env ?? {}),
                MCP_SESSION_NAME: `gora-${safeSession}`,
              },
            }
          : {}),
      },
    ]),
  )
}

/** Built-in servers in the ACP `McpServer` shape (for Codex/OpenCode/Qwen). */
export function getBuiltinMcpServersForAcp(sessionName?: string, options: BuiltinMcpOptions = {}): Array<{
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}> {
  const record = getBuiltinMcpServersRecord(sessionName, options)
  return Object.entries(record).map(([name, cfg]) => ({
    name,
    command: cfg.command,
    args: cfg.args ?? [],
    env: cfg.env
      ? Object.entries(cfg.env).map(([k, v]) => ({ name: k, value: String(v) }))
      : [],
  }))
}

/** Whether any built-in browser tooling is available on this machine. */
export function hasBuiltinBrowserTooling(): boolean {
  return Object.keys(getBuiltinMcpServersRecord()).some((name) => BROWSER_SERVER_NAMES.has(name))
}

export function refreshBuiltinMcpServers(): void {
  cache = null
  cacheMtime = 0
}

/**
 * System-prompt guidance appended for agents. Describes the browser tooling
 * available for opening, inspecting, and extracting/scaffolding UI from live
 * web pages.
 */
export const BROWSER_TOOLING_GUIDE = `# Browser & UI tooling (interix MCP)

You have the \`interix\` browser-automation MCP available (plus \`scrapling\` for scraping when present). Use it to open and inspect live web pages and to scaffold UI:
- \`navigate\` — open a URL in the browser (goto/back/forward/reload).
- \`screenshot\` / \`vision\` — capture and visually analyze a page.
- \`evaluate\` — run JS in the page to read its structure and data.
- \`page\` / \`scroll\` / \`wait\` — read content, scroll, and wait for elements.
- \`tailwind\` — extract a section or export a whole page as a React + Tailwind component (\`export_page_react\`, \`extract_page\`, \`extract_element\`). Pass \`savePath\` for large components so the code is written to disk.`

/**
 * System-prompt note for agents when the Blender MCP is on. (The MCP server also
 * ships the same advice as its own instructions, which the ACP engines read.)
 */
export const BLENDER_TOOLING_GUIDE = `# Blender

You have a headless Blender (CPU only) through the \`blender\` MCP: build and inspect 3D scenes, render, export. The scene is <project>/blender/<scene>.blend and is saved after every change.
- Build with \`create_primitive\`, \`add_light\`, \`set_material\`, \`set_camera\` / \`frame_selected\`; use \`run_python\` (bpy) for anything else, and \`scene_info\` to check the result.
- Always look at what you made: \`render_preview\` returns a small PNG path; show it to the user with the \`show_image\` tool and paste the markdown it returns. Never just list the path.
- \`export_model\` writes glb/fbx/obj/stl/usd under <project>/blender/exports; the user can open a .glb in the Files viewer with an interactive 3D preview.
- \`render_final\` is a slow background job that keeps running after your turn ends (poll it with \`render_job\` now or in a later turn; tell the user the job id and the output folder); iterate with previews and ask before long renders. The CPU is shared.`

// Shared Task contract. The active runtime resolves Settings defaults and
// explicit overrides; this module never picks an engine or constructs a model.

/** Name of the in-process Task tool exposed to ACP agents. */
export const TASK_TOOL_NAME = "Task"
const TASK_TOOL_BASE =
  "Create one managed coding subagent for a focused subtask. Call Task several times in ONE message to run independent subtasks at the same time " +
  "(one call per message runs them one after another). Omit provider/model to use " +
  "the runtime profile's Settings default; set either field to override it for this child. " +
  "Read subagent_catalog for available providers and exact model IDs; set effort only to a level " +
  "that model lists there (or \"ultra\" where listed). Supply a stable " +
  "idempotencyKey: reuse it on retries, use a new key for a separate intentional task. " +
  "The \"explore\" type is read-only over files already on disk: it cannot git clone, download or run commands, so work that must fetch a remote repository " +
  "(a GitHub URL) goes to \"bash\" or another type that can run commands (an explore Task whose prompt names such a repository is refused at once). " +
  "This never creates a top-level Gora workspace, never calls chats.create, and never " +
  "adds an item to Gora's workspace list. Use the workspaces tool—not Task—when the " +
  "user asks to create a workspace. "
export const TASK_TOOL_DESCRIPTION = TASK_TOOL_BASE +
  "With wait (the default except on ACP agents such as Codex and Kimi) the child execution's " +
  "final text is returned here; otherwise Task returns {runId, status} at once while the child " +
  "keeps running: follow it with subagent_status and stop it with subagent_stop."
/** The same tool in a turn of the main chat, where it does not wait (subagents/managed-tools.ts). */
export const HUB_TASK_TOOL_DESCRIPTION = TASK_TOOL_BASE +
  "In this main chat Task returns {runId, status} at once (wait is false unless you set it) while the child keeps running after your turn: " +
  "end your turn, its result comes back to this chat by itself as a new turn. Set wait: true only for a quick child whose answer this very reply needs. " +
  "Follow it with subagent_status and stop it with subagent_stop."

/** Input the ACP agent sends when calling the Task tool. */
export interface TaskToolInput {
  subagent_type: string
  description: string
  prompt: string
  /** Optional provider override; omission is resolved by the active profile. */
  provider?: string
  /** Optional model id for that provider. */
  model?: string
  /** Optional reasoning level (or `ultra`) the chosen model lists in subagent_catalog. */
  effort?: string
  /** Stable caller-supplied invocation identity (required by current tool adapters). */
  idempotencyKey?: string
  /** Wait for the child's final text; false returns its runId at once (default: false for ACP parents only). */
  wait?: boolean
  /** The kind of work (implement, review, bulk, ...): the owner's priorities and the engine profiles pick by it when no provider is named. */
  taskKind?: string
  /** What the engine must be able to do; engines that cannot are not chosen. */
  requires?: Array<"tools" | "vision" | "long-context" | "readonly">
}

export const taskToolInputShape = {
  subagent_type: z.string().describe("Subagent role, such as explore (read-only search of files already on disk: it cannot clone or download), bash (runs commands: clone, build, test), browser, or a configured custom agent."),
  description: z.string().describe("Short user-facing description of the delegated task."),
  prompt: z.string().describe("Complete task context for an isolated child session."),
  provider: z.string().min(1).max(200).refine((value) => value.trim().length > 0, "provider must not be blank").optional().describe(
    `Optional provider override (${AGENT_PROVIDER_IDS.join(", ")}, an enabled custom ACP id, a local model acp:local-…, or an API agent openai:<connectionId> that subagent_catalog lists). ` +
    "Omit and the child runs on your own engine, model and reasoning level (the Settings subagent default applies only when your engine cannot take work); a note on the result says when it ran elsewhere and why. See subagent_catalog.",
  ),
  model: z.string().min(1).max(500).refine((value) => value.trim().length > 0, "model must not be blank").optional().describe("Exact opaque model ID for the selected provider. Omit to use its configured default."),
  effort: z.string().min(1).max(40).refine((value) => value.trim().length > 0, "effort must not be blank").optional().describe(
    "Optional reasoning level for this child: one of the efforts subagent_catalog lists for the chosen model " +
    "(Claude: low…max; Codex: its id suffixes; Kimi: its thinking values), or \"ultra\" where that model has ultra " +
    "(native: Claude ultracode, Codex [ultra]; else its level plus a fan-out), or \"ultra:<level>\" for ultra at that level. " +
    "Refused when the model does not offer it. Omit for the model's default.",
  ),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0, "idempotencyKey must not be blank")
    .describe("Stable key for this intentional Task invocation, at most 200 characters. Reuse on retry; change for a new task."),
  taskKind: z.string().min(1).max(40).optional().describe(
    "The kind of work, e.g. explore, implement, refactor, review, test, debug, research, docs, design, bulk. With no provider/model, Gora picks the engine for it by the owner's routing rules and the models' strengths (see subagent_recommend). Open set.",
  ),
  requires: z.array(z.enum(["tools", "vision", "long-context", "readonly"])).max(4).optional().describe(
    "What the engine must be able to do (vision: read images; long-context: 200k+ tokens; readonly: safe for plan-mode work). Engines that cannot are left out.",
  ),
  wait: z.boolean().optional().describe(
    "true: return the child's final text (the default on Claude and OpenAI-compatible endpoints). false: return " +
    "{runId, status} at once while the child keeps running (the default on ACP agents such as Codex and Kimi); " +
    "follow it with subagent_status.",
  ),
}

const taskToolInputSchema = z.object(taskToolInputShape)

export const hubTaskToolInputShape = {
  ...taskToolInputShape,
  wait: z.boolean().optional().describe(
    "false (the default in this main chat): return {runId, status} at once; the result comes back by itself. " +
    "true: keep this turn open until the child ends and return its final text.",
  ),
}

/**
 * Spawn function invoked when an ACP agent calls the Task tool. Must return
 * the subagent's final text result after durable managed admission.
 */
export type TaskToolSpawnFn = (input: TaskToolInput) => Promise<string>

/** The concrete MCP result handler shared by AI SDK and Claude SDK adapters. */
export async function executeTaskMcpTool(input: unknown, spawn: TaskToolSpawnFn) {
  try {
    // ACP's installed ToolProxy calls execute directly, without parsing the
    // advertised schema. Validate here before any child can be admitted.
    const text = await spawn(taskToolInputSchema.parse(input))
    return { content: [{ type: "text" as const, text: text ?? "" }] }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      content: [{ type: "text" as const, text: `Task subagent failed: ${message}` }],
      isError: true,
    }
  }
}

/**
 * Build the in-process "Task" MCP tool. The tool is registered host-side via
 * `acpTools()` so the ACP agent can discover and invoke it; its `execute`
 * runs in the Gora main process and delegates to the provided spawn fn.
 */
export function createTaskMcpTool(spawn: TaskToolSpawnFn, hub = false) {
  return tool({
    description: hub ? HUB_TASK_TOOL_DESCRIPTION : TASK_TOOL_DESCRIPTION,
    inputSchema: hub ? z.object(hubTaskToolInputShape) : taskToolInputSchema,
    execute: (input) => executeTaskMcpTool(input, spawn),
  })
}
