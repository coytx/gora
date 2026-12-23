/**
 * The one place that builds a Claude Agent SDK launch: the process
 * environment (login shell + custom model endpoint + the stored OAuth token
 * when no API configuration is present), the isolated `CLAUDE_CONFIG_DIR`,
 * the bundled binary, the resolved model and the base `query()` options.
 * Chat turns, subagent children and model discovery all start from here.
 */
import { demoBlocked, isDemoMode } from "../demo"
import { createLogger } from "../log"
import { getStoredClaudeOAuthToken } from "./credentials"
import { buildClaudeEnv, getBundledClaudeBinaryPath } from "./env"
import { helperModelFor } from "./helper-model"

const log = createLogger("claude-launch")

export type ClaudeCustomModel = { token: string; baseUrl: string; model?: string | null } | null | undefined

export type ClaudeConnectionMethod = "claude-subscription" | "api-key" | "custom-model"

export interface ClaudeLaunchOptions {
  cwd: string
  mode: "plan" | "agent"
  /** Requested model (alias or id); a configured custom model overrides it. */
  model?: string | null
  /** Settings → Providers custom endpoint (API key / proxy), from the runtime secrets. */
  customModel: ClaudeCustomModel
  /** Task management tools (TodoWrite, Task agents); default on. */
  enableTasks?: boolean
  /** Isolated config dir of this launch (`CLAUDE_CONFIG_DIR`); never the user's ~/.claude. */
  configDir: string
  abortController?: AbortController
}

export interface ClaudeLaunch {
  env: Record<string, string>
  /** The model the turn runs with (custom model id, else the requested one). */
  model: string | undefined
  binaryPath: string
  configDir: string
  connectionMethod: ClaudeConnectionMethod
  /** The shell/process environment already carried ANTHROPIC_* configuration (it wins over OAuth). */
  hasExistingApiConfig: boolean
  hasOAuthToken: boolean
  /** Base `query()` options; callers spread their system prompt, MCP servers and session fields over them. */
  options: {
    cwd: string
    env: Record<string, string>
    permissionMode: "plan" | "bypassPermissions"
    allowDangerouslySkipPermissions?: true
    includePartialMessages: true
    pathToClaudeCodeExecutable: string
    model?: string
    abortController?: AbortController
  }
}

export function createClaudeLaunch(input: ClaudeLaunchOptions): ClaudeLaunch {
  const custom = input.customModel ?? null
  const env = buildClaudeEnv({
    ...(custom && {
      customEnv: {
        ANTHROPIC_AUTH_TOKEN: custom.token,
        ANTHROPIC_BASE_URL: custom.baseUrl,
        // Non-Anthropic endpoints (OpenRouter, proxies): blank the API key so the
        // CLI authenticates with AUTH_TOKEN against the custom base URL instead
        // of falling back to Anthropic directly.
        ...(!custom.baseUrl.includes("anthropic.com") && { ANTHROPIC_API_KEY: "" }),
      },
    }),
    enableTasks: input.enableTasks ?? true,
  })
  // An API key or proxy already configured in the shell environment is used
  // as is (custom API proxies); the stored OAuth token only fills the gap.
  const hasExistingApiConfig = !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL)
  const token = hasExistingApiConfig ? null : getStoredClaudeOAuthToken()
  if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token
  env.CLAUDE_CONFIG_DIR = input.configDir
  const connectionMethod: ClaudeConnectionMethod = custom
    ? (!custom.baseUrl || custom.baseUrl.includes("anthropic.com") ? "api-key" : "custom-model")
    : "claude-subscription"
  const model = custom?.model || input.model || undefined
  const helperModel = hasExistingApiConfig ? null : helperModelFor(model)
  if (helperModel && !env.CLAUDE_CODE_SUBAGENT_MODEL) env.CLAUDE_CODE_SUBAGENT_MODEL = helperModel
  const binaryPath = getBundledClaudeBinaryPath()
  log.debug(`auth=${connectionMethod} existingApiConfig=${hasExistingApiConfig} oauth=${Boolean(token)} baseUrl=${env.ANTHROPIC_BASE_URL ?? "(default)"} model=${model ?? "default"} configDir=${input.configDir}`)
  return {
    env,
    model,
    binaryPath,
    configDir: input.configDir,
    connectionMethod,
    hasExistingApiConfig,
    hasOAuthToken: Boolean(token),
    options: {
      cwd: input.cwd,
      env,
      permissionMode: input.mode === "plan" ? "plan" : "bypassPermissions",
      ...(input.mode !== "plan" && { allowDangerouslySkipPermissions: true as const }),
      includePartialMessages: true,
      pathToClaudeCodeExecutable: binaryPath,
      ...(model && { model }),
      ...(input.abortController && { abortController: input.abortController }),
    },
  }
}

// Dynamic import for the ESM module, cached so a turn never re-imports it.
let cachedClaudeQuery: typeof import("@anthropic-ai/claude-agent-sdk").query | null = null

export async function getClaudeQuery() {
  // Demo mode: the Claude Agent SDK (and with it the claude binary) is never started.
  if (isDemoMode()) demoBlocked("Claude")
  if (cachedClaudeQuery) return cachedClaudeQuery
  const sdk = await import("@anthropic-ai/claude-agent-sdk")
  cachedClaudeQuery = sdk.query
  return cachedClaudeQuery
}

export function clearClaudeQueryCache(): void {
  cachedClaudeQuery = null
}
