/**
 * Codex CLI integration shared by the Codex engine definition (lib/engines/acp)
 * and the `codex.*` settings router: the bundled CLI, `codex login status`,
 * `codex mcp list` snapshots (session MCP servers + settings view), model
 * discovery over ACP, usage polling from the session log and the provider env.
 */
import { createACPProvider } from "@mcpc-tech/acp-ai-provider"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { z } from "zod"
import { getRuntime } from "../runtime"
import { getClaudeShellEnvironment } from "./claude/env"
import { codexAdapterLaunch, resolveCodexNativePath } from "./codex-runtime"
import { getDatabase, projects as projectsTable } from "./db"
import { demoCodexCliResult, demoCodexModelCatalog, isDemoMode } from "./demo"
import { fetchMcpTools, fetchMcpToolsStdio, getMcpStdioDiscoveryAvailability, type McpToolInfo } from "./mcp-auth"
import { getMcpUnavailableMessage, getMcpUnavailableStatus } from "./mcp-stdio-availability"
import { isProjectPathAvailable } from "./project-runtime-paths"
import { assertProviderAvailable, getProviderRuntimeSecrets } from "./provider-availability"
import { tm } from "./i18n"
import { findCommandPath } from "./provider-connect/command-path"
import { getProviderCredentialService } from "./provider-credentials"
import { recordCodexRolloutRateLimits } from "./usage-limits/runtime"

export type CodexIntegrationState =
  | "connected_chatgpt"
  | "connected_api_key"
  | "not_logged_in"
  | "unknown"

export type CodexMcpServerForSession =
  | {
      name: string
      type?: "stdio"
      command: string
      args: string[]
      env: Array<{ name: string; value: string }>
    }
  | {
      name: string
      type: "http"
      url: string
      headers: Array<{ name: string; value: string }>
    }

type CodexMcpServerForSettings = {
  name: string
  status: "connected" | "failed" | "pending" | "needs-auth" | "unavailable" | "mac-path-missing" | "runtime-check-required"
  error?: string
  tools: McpToolInfo[]
  needsAuth: boolean
  config: Record<string, unknown>
}

export type CodexMcpSnapshot = {
  mcpServersForSession: CodexMcpServerForSession[]
  groups: Array<{
    groupName: string
    projectPath: string | null
    mcpServers: CodexMcpServerForSettings[]
  }>
  fingerprint: string
  fetchedAt: number
  toolsResolved: boolean
  entries?: CodexMcpListEntry[]
}
const codexMcpCache = new Map<string, CodexMcpSnapshot>()
const ANSI_ESCAPE_REGEX = /\u001B\[[0-?]*[ -/]*[@-~]/g
const ANSI_OSC_REGEX = /\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g
const AUTH_HINTS = [
  "not logged in",
  "authentication required",
  "auth required",
  "login required",
  "missing credentials",
  "no credentials",
  "unauthorized",
  "forbidden",
  "codex login",
  "401",
  "403",
]
export const DEFAULT_CODEX_MODEL = "" // ACP resolves the account's current model rather than a stale hardcoded catalog.
const CODEX_MCP_TOOLS_FETCH_TIMEOUT_MS = 40_000
const CODEX_USAGE_POLL_ATTEMPTS = 3
const CODEX_USAGE_POLL_INTERVAL_MS = 200

type CodexTokenUsage = {
  input_tokens?: number
  cached_input_tokens?: number
  output_tokens?: number
  total_tokens?: number
}

type CodexTokenCountInfo = {
  last_token_usage?: CodexTokenUsage
  model_context_window?: number
}

export type CodexUsageMetadata = {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  modelContextWindow?: number
}

const codexMcpListEntrySchema = z
  .object({
    name: z.string(),
    enabled: z.boolean(),
    disabled_reason: z.string().nullable().optional(),
    transport: z
      .object({
        type: z.string(),
        command: z.string().nullable().optional(),
        args: z.array(z.string()).nullable().optional(),
        env: z.record(z.string()).nullable().optional(),
        env_vars: z.array(z.string()).nullable().optional(),
        cwd: z.string().nullable().optional(),
        url: z.string().nullable().optional(),
        bearer_token_env_var: z.string().nullable().optional(),
        http_headers: z.record(z.string()).nullable().optional(),
        env_http_headers: z.record(z.string()).nullable().optional(),
      })
      .passthrough(),
    auth_status: z.string().nullable().optional(),
  })
  .passthrough()

type CodexMcpListEntry = z.infer<typeof codexMcpListEntrySchema>
export function resolveBundledCodexCliPath(): string {
  const binaryName = process.platform === "win32" ? "codex.exe" : "codex"
  const { host } = getRuntime()
  const resourcesDir = host.resources.binDir

  const binaryPath = join(resourcesDir, binaryName)
  if (existsSync(binaryPath)) {
    return binaryPath
  }

  try { return resolveCodexNativePath() } catch { /* Fall back to an explicitly installed CLI. */ }
  const installedCli = findCommandPath("codex")
  if (installedCli) return installedCli

  const hint = host.isPackaged
    ? "Binary is missing from bundled resources."
    : "Run `npm install` so the @openai/codex package is present for local dev."

  throw new Error(
    `[codex] Bundled Codex CLI not found at ${binaryPath}. ${hint}`,
  )
}

export function stripAnsi(input: string): string {
  return input.replace(ANSI_OSC_REGEX, "").replace(ANSI_ESCAPE_REGEX, "")
}
export function extractCodexError(error: unknown): { message: string; code?: string } {
  const anyError = error as any
  const message =
    anyError?.data?.message ||
    anyError?.errorText ||
    anyError?.message ||
    anyError?.error ||
    String(error)
  const code = anyError?.data?.code || anyError?.code

  return {
    message: typeof message === "string" ? message : String(message),
    code: typeof code === "string" ? code : undefined,
  }
}

export function isCodexAuthError(params: {
  message?: string | null
  code?: string | null
}): boolean {
  const searchableText = `${params.code || ""} ${params.message || ""}`.toLowerCase()
  return AUTH_HINTS.some((hint) => searchableText.includes(hint))
}
type RunCodexCliOptions = {
  cwd?: string
  /** Kill the child and reject if it has not exited within this many ms. */
  timeoutMs?: number
}

export const CODEX_STATUS_TIMEOUT_MS = 5_000

export async function runCodexCli(
  args: string[],
  options?: RunCodexCliOptions,
): Promise<{
  stdout: string
  stderr: string
  exitCode: number | null
}> {
  // Demo mode: the codex CLI is never spawned (status reads as signed in, no MCP servers, the rest is refused).
  if (isDemoMode()) return demoCodexCliResult(args)
  const codexCliPath = resolveBundledCodexCliPath()
  const cwd = options?.cwd?.trim()

  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(codexCliPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: cwd && cwd.length > 0 ? cwd : undefined,
      env: process.env,
      windowsHide: true,
    })

    let stdout = ""
    let stderr = ""
    const timeout =
      options?.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            child.kill()
            rejectPromise(
              new Error(
                `[codex] \`codex ${args.join(" ")}\` timed out after ${options.timeoutMs}ms`,
              ),
            )
          }, options.timeoutMs)
        : null
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8")
    })

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8")
    })

    child.once("error", (error) => {
      if (timeout) clearTimeout(timeout)
      rejectPromise(
        new Error(
          `[codex] Failed to execute \`codex ${args.join(" ")}\`: ${error.message}`,
        ),
      )
    })

    child.once("close", (exitCode) => {
      if (timeout) clearTimeout(timeout)
      resolvePromise({
        stdout: stripAnsi(stdout),
        stderr: stripAnsi(stderr),
        exitCode,
      })
    })
  })
}

export async function runCodexCliChecked(
  args: string[],
  options?: RunCodexCliOptions,
): Promise<{
  stdout: string
  stderr: string
}> {
  const result = await runCodexCli(args, options)
  if (result.exitCode === 0) {
    return {
      stdout: result.stdout,
      stderr: result.stderr,
    }
  }

  const message =
    result.stderr.trim() ||
    result.stdout.trim() ||
    `Codex command failed with exit code ${result.exitCode ?? "unknown"}`
  throw new Error(message)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined
  }
  return Math.trunc(value)
}

function toTimestampMs(value: unknown): number | undefined {
  if (typeof value !== "string") {
    return undefined
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    return undefined
  }
  return parsed
}

function resolveSessionsRoot(): string {
  // Match provider env precedence: shell-derived env overrides process.env.
  const shellCodexHome = getClaudeShellEnvironment().CODEX_HOME?.trim()
  if (shellCodexHome) {
    return join(shellCodexHome, "sessions")
  }

  const processCodexHome = process.env.CODEX_HOME?.trim()
  if (processCodexHome) {
    return join(processCodexHome, "sessions")
  }

  return join(homedir(), ".codex", "sessions")
}

async function findSessionFileById(sessionId: string): Promise<string | null> {
  const sessionsRoot = resolveSessionsRoot()
  const fileSuffix = `-${sessionId}.jsonl`
  const sortDesc = (values: string[]) =>
    values.sort((left, right) =>
      right.localeCompare(left, undefined, { numeric: true }),
    )
  const listNames = async (dirPath: string): Promise<string[]> => {
    try {
      return await readdir(dirPath, { encoding: "utf8" })
    } catch {
      return []
    }
  }
  const years = sortDesc(
    (await listNames(sessionsRoot)).filter((name) => /^\d{4}$/.test(name)),
  )

  for (const year of years) {
    const yearPath = join(sessionsRoot, year)
    const months = sortDesc(
      (await listNames(yearPath)).filter((name) => /^\d{2}$/.test(name)),
    )
    for (const month of months) {
      const monthPath = join(yearPath, month)
      const days = sortDesc(
        (await listNames(monthPath)).filter((name) => /^\d{2}$/.test(name)),
      )
      for (const day of days) {
        const dayPath = join(monthPath, day)
        const fileName = (await listNames(dayPath)).find((name) =>
          name.endsWith(fileSuffix),
        )
        if (fileName) {
          return join(dayPath, fileName)
        }
      }
    }
  }

  return null
}

async function readLatestTokenCountInfo(
  filePath: string,
  options?: { notBeforeTimestampMs?: number },
): Promise<CodexTokenCountInfo | null> {
  let rawContent = ""
  try {
    rawContent = await readFile(filePath, "utf8")
  } catch {
    return null
  }

  const lines = rawContent.split("\n")
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const rawLine = lines[index]?.trim()
    if (!rawLine) continue

    let parsedLine: any
    try {
      parsedLine = JSON.parse(rawLine)
    } catch {
      continue
    }

    if (
      parsedLine?.type !== "event_msg" ||
      parsedLine?.payload?.type !== "token_count"
    ) {
      continue
    }

    const eventTimestampMs = toTimestampMs(parsedLine?.timestamp)
    const notBeforeTimestampMs = options?.notBeforeTimestampMs
    if (
      notBeforeTimestampMs !== undefined &&
      (eventTimestampMs === undefined || eventTimestampMs < notBeforeTimestampMs)
    ) {
      continue
    }

    const rawInfo = parsedLine.payload?.info
    if (!rawInfo || typeof rawInfo !== "object") continue

    const rawTokenUsage = (rawInfo as any).last_token_usage
    let lastTokenUsage: CodexTokenUsage | undefined
    if (rawTokenUsage && typeof rawTokenUsage === "object") {
      const tokenUsage = rawTokenUsage as any
      const parsedTokenUsage: CodexTokenUsage = {
        input_tokens: toNonNegativeInt(tokenUsage.input_tokens),
        cached_input_tokens: toNonNegativeInt(tokenUsage.cached_input_tokens),
        output_tokens: toNonNegativeInt(tokenUsage.output_tokens),
        total_tokens: toNonNegativeInt(tokenUsage.total_tokens),
      }
      if (Object.values(parsedTokenUsage).some((tokenCount) => tokenCount !== undefined)) {
        lastTokenUsage = parsedTokenUsage
      }
    }

    const modelContextWindow = toNonNegativeInt(
      (rawInfo as any).model_context_window,
    )

    const info: CodexTokenCountInfo = {
      last_token_usage: lastTokenUsage,
      model_context_window: modelContextWindow,
    }
    if (!info.last_token_usage && info.model_context_window === undefined) continue

    return info
  }

  return null
}

function mapToUsageMetadata(info: CodexTokenCountInfo): CodexUsageMetadata | null {
  const perMessageUsage = info.last_token_usage

  if (!perMessageUsage && info.model_context_window === undefined) {
    return null
  }

  const inputTokens =
    perMessageUsage?.input_tokens !== undefined
      ? Math.max(
          0,
          perMessageUsage.input_tokens - (perMessageUsage.cached_input_tokens ?? 0),
        )
      : undefined
  const outputTokens = perMessageUsage?.output_tokens
  const totalTokens =
    perMessageUsage?.total_tokens ??
    (perMessageUsage?.input_tokens !== undefined || perMessageUsage?.output_tokens !== undefined
      ? (perMessageUsage?.input_tokens ?? 0) + (perMessageUsage?.output_tokens ?? 0)
      : undefined
    )

  const usageMetadata: CodexUsageMetadata = {}
  if (inputTokens !== undefined) usageMetadata.inputTokens = inputTokens
  if (outputTokens !== undefined) usageMetadata.outputTokens = outputTokens
  if (totalTokens !== undefined) usageMetadata.totalTokens = totalTokens
  if (info.model_context_window !== undefined) {
    usageMetadata.modelContextWindow = info.model_context_window
  }

  return Object.keys(usageMetadata).length > 0 ? usageMetadata : null
}

/**
 * The newest `rate_limits` of each limit id in a rollout's `token_count`
 * events (what the ChatGPT plan reported during the turn).
 */
export async function readRolloutRateLimits(filePath: string): Promise<unknown[]> {
  let rawContent = ""
  try {
    rawContent = await readFile(filePath, "utf8")
  } catch {
    return []
  }
  const byId = new Map<string, unknown>()
  const lines = rawContent.split("\n")
  for (let index = lines.length - 1; index >= 0 && byId.size < 4; index -= 1) {
    const rawLine = lines[index]
    if (!rawLine || !rawLine.includes("\"rate_limits\"")) continue
    try {
      const parsed = JSON.parse(rawLine)
      const limits = parsed?.type === "event_msg" && parsed?.payload?.type === "token_count" ? parsed.payload.rate_limits : null
      if (!limits || typeof limits !== "object") continue
      const id = typeof limits.limit_id === "string" ? limits.limit_id : "codex"
      if (!byId.has(id)) byId.set(id, limits)
    } catch {
      // Not JSON: skip the line.
    }
  }
  return [...byId.values()]
}

export async function pollCodexUsage(
  sessionId: string,
  options?: { notBeforeTimestampMs?: number },
): Promise<CodexUsageMetadata | null> {
  let sessionFilePath: string | null = null

  for (let attempt = 0; attempt < CODEX_USAGE_POLL_ATTEMPTS; attempt += 1) {
    if (!sessionFilePath) {
      sessionFilePath = await findSessionFileById(sessionId)
    }

    if (sessionFilePath) {
      const latestInfo = await readLatestTokenCountInfo(sessionFilePath, options)
      if (latestInfo) {
        const usageMetadata = mapToUsageMetadata(latestInfo)
        if (usageMetadata) {
          // The plan's rate limits ride on the same token_count events.
          for (const limits of await readRolloutRateLimits(sessionFilePath)) recordCodexRolloutRateLimits(limits)
          return usageMetadata
        }
      }
    }

    if (attempt < CODEX_USAGE_POLL_ATTEMPTS - 1) {
      await sleep(CODEX_USAGE_POLL_INTERVAL_MS)
    }
  }

  return null
}
function getCodexMcpAuthState(authStatus: string | null | undefined): {
  supportsAuth: boolean
  authenticated: boolean
  needsAuth: boolean
} {
  const normalized = (authStatus || "").trim().toLowerCase()

  // Exact CLI values from codex-rs/protocol/src/protocol.rs (McpAuthStatus):
  // unsupported | not_logged_in | bearer_token | o_auth
  switch (normalized) {
    case "":
    case "none":
    case "unsupported":
      return { supportsAuth: false, authenticated: false, needsAuth: false }
    case "not_logged_in":
      return { supportsAuth: true, authenticated: false, needsAuth: true }
    case "bearer_token":
    case "o_auth":
      return { supportsAuth: true, authenticated: true, needsAuth: false }
    default:
      // Unknown/forward-compatible value: don't force needs-auth.
      return { supportsAuth: true, authenticated: false, needsAuth: false }
  }
}

function objectToPairs(
  value: Record<string, string> | null | undefined,
): Array<{ name: string; value: string }> | undefined {
  if (!value) return undefined
  const pairs = Object.entries(value)
    .filter(([name, val]) => typeof name === "string" && typeof val === "string")
    .map(([name, val]) => ({ name, value: val }))

  return pairs.length > 0 ? pairs : undefined
}

function resolveCodexStdioEnv(
  transport: CodexMcpListEntry["transport"],
): Record<string, string> | undefined {
  const merged: Record<string, string> = {}

  if (transport.env) {
    for (const [name, value] of Object.entries(transport.env)) {
      if (typeof name === "string" && typeof value === "string") {
        merged[name] = value
      }
    }
  }

  if (Array.isArray(transport.env_vars)) {
    for (const envName of transport.env_vars) {
      const value = process.env[envName]
      if (typeof value === "string" && value.length > 0 && !merged[envName]) {
        merged[envName] = value
      }
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined
}

function resolveCodexHttpHeaders(
  transport: CodexMcpListEntry["transport"],
): Record<string, string> | undefined {
  const merged: Record<string, string> = {}

  if (transport.http_headers) {
    for (const [name, value] of Object.entries(transport.http_headers)) {
      if (typeof name === "string" && typeof value === "string") {
        merged[name] = value
      }
    }
  }

  if (transport.env_http_headers) {
    for (const [headerName, envName] of Object.entries(transport.env_http_headers)) {
      if (typeof headerName !== "string" || typeof envName !== "string") continue
      const value = process.env[envName]
      if (typeof value === "string" && value.length > 0) {
        merged[headerName] = value
      }
    }
  }

  const bearerEnvVar = transport.bearer_token_env_var?.trim()
  if (bearerEnvVar && !merged.Authorization) {
    const token = process.env[bearerEnvVar]?.trim()
    if (token) {
      merged.Authorization = `Bearer ${token}`
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined
}

function normalizeCodexTools(tools: McpToolInfo[]): McpToolInfo[] {
  const unique = new Map<string, McpToolInfo>()
  for (const tool of tools) {
    if (typeof tool?.name === "string" && tool.name.trim()) {
      const name = tool.name.trim()
      unique.set(name, {
        name,
        ...(tool.description ? { description: tool.description } : {}),
      })
    }
  }
  return [...unique.values()]
}

async function fetchCodexMcpTools(entry: CodexMcpListEntry): Promise<McpToolInfo[]> {
  const transportType = entry.transport.type.trim().toLowerCase()
  const timeoutPromise = new Promise<McpToolInfo[]>((_, reject) =>
    setTimeout(() => reject(new Error("Timeout")), CODEX_MCP_TOOLS_FETCH_TIMEOUT_MS),
  )

  const fetchPromise = (async (): Promise<McpToolInfo[]> => {
    if (transportType === "stdio") {
      const command = entry.transport.command
      if (!command) return []
      return await fetchMcpToolsStdio({
        command,
        args: entry.transport.args || undefined,
        env: resolveCodexStdioEnv(entry.transport),
      })
    }

    if (
      transportType === "streamable_http" ||
      transportType === "http" ||
      transportType === "sse"
    ) {
      const url = entry.transport.url?.trim()
      if (!url) return []
      return await fetchMcpTools(url, resolveCodexHttpHeaders(entry.transport))
    }

    return []
  })()

  try {
    const tools = await Promise.race([fetchPromise, timeoutPromise])
    return normalizeCodexTools(tools)
  } catch {
    return []
  }
}

function resolveCodexLookupPath(pathCandidate: string | null | undefined): string {
  return pathCandidate && pathCandidate.trim() ? pathCandidate.trim() : "__global__"
}

export function getCodexMcpFingerprint(servers: CodexMcpServerForSession[]): string {
  return createHash("sha256").update(JSON.stringify(servers)).digest("hex")
}

// Cache the baseline config/probe result, never filesystem eligibility. An
// unavailable executable can disappear/reappear while a snapshot is cached.
function refreshCodexMcpAvailability(snapshot: CodexMcpSnapshot, forSession = false): CodexMcpSnapshot {
  const candidates = snapshot.mcpServersForSession.map(server => {
    const entry = snapshot.entries?.find(entry => entry.name === server.name)
    return server.type === "stdio" && entry
      ? { ...server, env: objectToPairs(resolveCodexStdioEnv(entry.transport)) ?? [] }
      : server
  })
  // Discovery's SDK cwd/env are not the native session's cwd/env. Session
  // candidates are checked after builtin merge at the actual provider boundary.
  if (forSession) return { ...snapshot, mcpServersForSession: candidates, fingerprint: getCodexMcpFingerprint(candidates) }
  const availability = new Map<string, ReturnType<typeof getMcpStdioDiscoveryAvailability>>()
  for (const server of candidates) {
    if (server.type === "http") continue
    availability.set(server.name, getMcpStdioDiscoveryAvailability({
      command: server.command, args: server.args, env: Object.fromEntries(server.env.map(item => [item.name, item.value])),
    }))
  }
  const servers = candidates.filter(server => availability.get(server.name)?.available !== false)
  return {
    ...snapshot,
    mcpServersForSession: servers,
    fingerprint: getCodexMcpFingerprint(servers),
    groups: snapshot.groups.map(group => ({ ...group, mcpServers: group.mcpServers.map(server => {
      const result = availability.get(server.name)
      if (result?.available === false) return { ...server, status: getMcpUnavailableStatus(result), tools: [], needsAuth: false, error: getMcpUnavailableMessage(result, "discovery") }
      const native = snapshot.entries?.find(entry => entry.name === server.name)
      // The CLI list omits required/environment_id, so SDK tool discovery is
      // not proof of native-session availability, even for absolute commands.
      if (server.status === "connected" && native?.enabled && native.transport.type === "stdio") {
        return { ...server, status: "runtime-check-required" as const,
          error: tm("srvMisc.codexCli.runtimeCheckPending") }
      }
      return server
    }) })),
  }
}

export async function resolveCodexMcpSnapshot(params: {
  lookupPath?: string | null
  forceRefresh?: boolean
  includeTools?: boolean
  forSession?: boolean
}): Promise<CodexMcpSnapshot> {
  const lookupPath = resolveCodexLookupPath(params.lookupPath)
  const cached = codexMcpCache.get(lookupPath)
  const shouldIncludeTools = Boolean(params.includeTools)
  if (
    cached &&
    !params.forceRefresh &&
    (!shouldIncludeTools || cached.toolsResolved)
  ) {
    return refreshCodexMcpAvailability(cached, params.forSession)
  }

  const result = await runCodexCliChecked(["mcp", "list", "--json"], {
    cwd: lookupPath === "__global__" ? undefined : lookupPath,
  })

  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error("Failed to parse Codex MCP list JSON output.")
  }

  const entries = z.array(codexMcpListEntrySchema).parse(parsed)
  const mcpServersForSession: CodexMcpServerForSession[] = []
  const mcpServersForSettings: CodexMcpServerForSettings[] = []

  const convertedEntries = await Promise.all(
    entries.map(async (entry) => {
      const transportType = entry.transport.type.trim().toLowerCase()
      const authState = getCodexMcpAuthState(entry.auth_status)
      const includeInSession = entry.enabled
      const resolvedStdioEnv = resolveCodexStdioEnv(entry.transport)
      const resolvedHttpHeaders = resolveCodexHttpHeaders(entry.transport)
      let status: CodexMcpServerForSettings["status"] = !entry.enabled
        ? "failed"
        : authState.needsAuth
          ? "needs-auth"
          : "connected"

      const settingsConfig: Record<string, unknown> = {
        transportType: entry.transport.type,
        authStatus: entry.auth_status ?? "unknown",
        enabled: entry.enabled,
        disabledReason: entry.disabled_reason ?? undefined,
      }

      let sessionServer: CodexMcpServerForSession | null = null
      if (transportType === "stdio") {
        const command = entry.transport.command || undefined
        const args = entry.transport.args || undefined
        if (includeInSession && command) {
          const envPairs = objectToPairs(resolvedStdioEnv) || []
          sessionServer = {
            name: entry.name,
            type: "stdio",
            command,
            args: Array.isArray(args) ? args : [],
            env: envPairs,
          }
        }

        settingsConfig.command = command
        settingsConfig.args = args
        settingsConfig.env = entry.transport.env || undefined
        settingsConfig.envVars = entry.transport.env_vars || undefined
      } else if (
        transportType === "streamable_http" ||
        transportType === "http" ||
        transportType === "sse"
      ) {
        const url = entry.transport.url || undefined
        const headers = objectToPairs(resolvedHttpHeaders)
        if (includeInSession && url) {
          sessionServer = {
            name: entry.name,
            type: "http",
            url,
            headers: headers || [],
          }
        }

        settingsConfig.url = url
        settingsConfig.headers = entry.transport.http_headers || undefined
        settingsConfig.envHttpHeaders = entry.transport.env_http_headers || undefined
        settingsConfig.bearerTokenEnvVar =
          entry.transport.bearer_token_env_var || undefined
      }

      const shouldProbeTools =
        shouldIncludeTools &&
        includeInSession &&
        !authState.needsAuth &&
        (
          // Probe unauthenticated/public servers and stdio servers.
          !authState.supportsAuth ||
          transportType === "stdio" ||
          // For auth-capable HTTP, only probe if explicit auth header is available.
          Boolean(resolvedHttpHeaders?.Authorization)
        )
      const tools = shouldProbeTools ? await fetchCodexMcpTools(entry) : []
      if (shouldProbeTools && tools.length === 0) {
        status = "failed"
      }

      return {
        sessionServer,
        settingsServer: {
          name: entry.name,
          status,
          tools,
          needsAuth: authState.needsAuth,
          config: settingsConfig,
        } satisfies CodexMcpServerForSettings,
      }
    }),
  )

  for (const converted of convertedEntries) {
    if (converted.sessionServer) {
      mcpServersForSession.push(converted.sessionServer)
    }
    mcpServersForSettings.push(converted.settingsServer)
  }

  const snapshot: CodexMcpSnapshot = {
    mcpServersForSession,
    groups: [
      {
        groupName: "Global",
        projectPath: null,
        mcpServers: mcpServersForSettings,
      },
    ],
    fingerprint: getCodexMcpFingerprint(mcpServersForSession),
    fetchedAt: Date.now(),
    toolsResolved: shouldIncludeTools,
    entries,
  }

  codexMcpCache.set(lookupPath, snapshot)
  return refreshCodexMcpAvailability(snapshot, params.forSession)
}

export function clearCodexMcpCache(): void {
  codexMcpCache.clear()
}

function getCodexServerIdentity(
  server: CodexMcpServerForSettings,
): string {
  const config = server.config as Record<string, unknown>
  return JSON.stringify({
    enabled: config.enabled ?? null,
    disabledReason: config.disabledReason ?? null,
    transportType: config.transportType ?? null,
    command: config.command ?? null,
    args: config.args ?? null,
    env: config.env ?? null,
    envVars: config.envVars ?? null,
    url: config.url ?? null,
    headers: config.headers ?? null,
    envHttpHeaders: config.envHttpHeaders ?? null,
    bearerTokenEnvVar: config.bearerTokenEnvVar ?? null,
    authStatus: config.authStatus ?? null,
  })
}

export async function getAllCodexMcpConfigHandler() {
  if (isDemoMode()) return { groups: [] as CodexMcpSnapshot["groups"] }
  const globalSnapshot = await resolveCodexMcpSnapshot({ includeTools: true })
  const globalServers = globalSnapshot.groups[0]?.mcpServers || []
  const globalByName = new Map(
    globalServers.map((server) => [server.name, getCodexServerIdentity(server)]),
  )

  const groups: CodexMcpSnapshot["groups"] = [...globalSnapshot.groups]

  // Only enumerate projects the app knows about (DB-backed projects).
  // Do not scan ~/.codex/config.toml project entries.
  const projectPathSet = new Set<string>()

  try {
    const db = getDatabase()
    const dbProjects = db.select({ path: projectsTable.path }).from(projectsTable).all()
    for (const project of dbProjects) {
      if (typeof project.path === "string" && project.path.trim().length > 0) {
        // A project kept with a path from another machine: `codex mcp list`
        // with that cwd would only fail with spawn ENOENT.
        if (!isProjectPathAvailable(project.path, { purpose: "the Codex MCP probe" })) continue
        projectPathSet.add(project.path)
      }
    }
  } catch (error) {
    console.error("[codex.getAllMcpConfig] Failed to read projects from DB:", error)
  }

  const projectPaths = [...projectPathSet].sort((a, b) => a.localeCompare(b))
  const projectResults = await Promise.allSettled(
    projectPaths.map(async (projectPath) => {
      const projectSnapshot = await resolveCodexMcpSnapshot({
        lookupPath: projectPath,
        includeTools: true,
      })
      const effectiveServers = projectSnapshot.groups[0]?.mcpServers || []
      const projectOnlyServers = effectiveServers.filter((server) => {
        const globalIdentity = globalByName.get(server.name)
        if (!globalIdentity) return true
        return globalIdentity !== getCodexServerIdentity(server)
      })

      if (projectOnlyServers.length === 0) {
        return null
      }

      return {
        groupName: basename(projectPath) || projectPath,
        projectPath,
        mcpServers: projectOnlyServers,
      }
    }),
  )

  for (const result of projectResults) {
    if (result.status === "fulfilled" && result.value) {
      groups.push(result.value)
      continue
    }
    if (result.status === "rejected") {
      console.error("[codex.getAllMcpConfig] Failed to resolve project MCP snapshot:", result.reason)
    }
  }

  return { groups }
}

export function normalizeCodexIntegrationState(rawOutput: string): CodexIntegrationState {
  const normalizedOutput = rawOutput.toLowerCase()

  if (normalizedOutput.includes("logged in using chatgpt")) {
    return "connected_chatgpt"
  }

  if (
    normalizedOutput.includes("logged in using an api key") ||
    normalizedOutput.includes("logged in using api key")
  ) {
    return "connected_api_key"
  }

  if (normalizedOutput.includes("not logged in")) {
    return "not_logged_in"
  }

  return "unknown"
}

export type CodexIntegrationSnapshot = {
  state: CodexIntegrationState
  isConnected: boolean
  rawOutput: string
  exitCode: number | null
}

const CODEX_STATUS_CACHE_TTL_MS = 60_000
let codexStatusCache: {
  snapshot: CodexIntegrationSnapshot
  expiresAt: number
} | null = null
let codexStatusInFlight: Promise<CodexIntegrationSnapshot> | null = null
let codexStatusGeneration = 0

/** Drop the cached `codex login status` result (login/logout/credential change). */
export function invalidateCodexIntegrationCache(): void {
  codexStatusCache = null
  codexStatusInFlight = null
  codexStatusGeneration += 1
}

/**
 * Always runs `codex login status` (deduped with any in-flight probe) and
 * refreshes the cache. Used by the Settings integration query.
 */
export async function getCodexIntegrationSnapshot(): Promise<CodexIntegrationSnapshot> {
  if (codexStatusInFlight) return codexStatusInFlight
  const generation = codexStatusGeneration
  const pending = (async () => {
    const result = await runCodexCli(["login", "status"], {
      timeoutMs: CODEX_STATUS_TIMEOUT_MS,
    })
    const rawOutput = [result.stdout, result.stderr]
      .filter((chunk) => chunk.trim().length > 0)
      .join("\n")
      .trim()
    const state = normalizeCodexIntegrationState(rawOutput)
    const snapshot: CodexIntegrationSnapshot = {
      state,
      isConnected:
        state === "connected_chatgpt" || state === "connected_api_key",
      rawOutput,
      exitCode: result.exitCode,
    }
    if (generation === codexStatusGeneration) {
      codexStatusCache = {
        snapshot,
        expiresAt: Date.now() + CODEX_STATUS_CACHE_TTL_MS,
      }
    }
    return snapshot
  })()
  codexStatusInFlight = pending
  try {
    return await pending
  } finally {
    if (codexStatusInFlight === pending) codexStatusInFlight = null
  }
}

/**
 * Cached variant for hot paths (per-turn provider availability checks):
 * reuses a status probe for up to CODEX_STATUS_CACHE_TTL_MS.
 */
export async function getCachedCodexIntegrationSnapshot(): Promise<CodexIntegrationSnapshot> {
  if (codexStatusCache && codexStatusCache.expiresAt > Date.now()) {
    return codexStatusCache.snapshot
  }
  return getCodexIntegrationSnapshot()
}
export function extractCodexModelId(rawModel: unknown): string | undefined {
  if (typeof rawModel !== "string" || rawModel.length === 0) {
    return undefined
  }

  const normalizedModel = rawModel.trim()

  if (!normalizedModel || normalizedModel === "codex") {
    return undefined
  }

  return normalizedModel
}

export function getCodexAuthFingerprint(authConfig?: { apiKey: string }): string | null {
  const apiKey = authConfig?.apiKey?.trim()
  if (!apiKey) return null
  return createHash("sha256").update(apiKey).digest("hex")
}

export function buildCodexProviderEnv(authConfig?: { apiKey: string }): Record<string, string> {
  // Prefer shell-derived values (notably PATH) so stdio MCP dependencies
  // like pipx/npx resolve the same way as in MCP tool probing.
  const env: Record<string, string> = {}

  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") {
      env[key] = value
    }
  }

  const shellEnv = getClaudeShellEnvironment()
  for (const [key, value] of Object.entries(shellEnv)) {
    if (typeof value === "string") {
      env[key] = value
    }
  }

  const apiKey = authConfig?.apiKey?.trim()
  if (!apiKey) {
    return env
  }

  return {
    ...env,
    CODEX_API_KEY: apiKey,
  }
}

export function getCodexAuthMethodId(authConfig?: {
  apiKey: string
}): "api-key" | undefined {
  const apiKey = authConfig?.apiKey?.trim()
  if (!apiKey) {
    return undefined
  }

  // Official ACP uses one api-key method for CODEX_API_KEY/OPENAI_API_KEY.
  return "api-key"
}
type CodexModelCatalog = {models:Array<{id:string;name:string}>;defaultModelId:string}
/** A discovery starts a codex-acp process, so an answer is kept this long, and served once more while the next one runs. */
const CATALOG_TTL_MS = 10 * 60_000
let catalogCache: {key:string;expiresAt:number;value:CodexModelCatalog} | null = null
/** One discovery per key at a time: concurrent callers share it. */
const catalogPending = new Map<string, Promise<CodexModelCatalog>>()
export async function getCodexModelCatalog(): Promise<CodexModelCatalog> {
  // Demo mode: a canned catalog, no codex-acp spawn.
  if (isDemoMode()) return demoCodexModelCatalog()
  await assertProviderAvailable("codex")
  const secrets=await getProviderRuntimeSecrets()
  const authConfig=secrets.codexApiKey ? {apiKey:secrets.codexApiKey} : undefined
  const launch=codexAdapterLaunch()
  const env: Record<string, string>={...buildCodexProviderEnv(authConfig),...launch.env}
  const cliHome=env.CODEX_HOME?.trim() || join(homedir(),".codex")
  const cliAuthStat=await stat(join(cliHome,"auth.json")).then(value=>({mtimeMs:value.mtimeMs,size:value.size,ino:value.ino})).catch(()=>null)
  const key=createHash("sha256").update(JSON.stringify({
    profileRoot:getRuntime().host.paths.profileRoot,
    credentialRevision:getProviderCredentialService().revision,
    auth:getCodexAuthFingerprint(authConfig),cliHome,cliAuthStat,
    environmentKey:env.CODEX_API_KEY ?? env.OPENAI_API_KEY ?? null,
    endpoint:env.OPENAI_BASE_URL ?? env.CODEX_BASE_URL ?? null,
    command:launch.command,args:launch.args,
  })).digest("hex")
  const known=catalogCache?.key === key ? catalogCache : null
  if(known && known.expiresAt > Date.now()) return known.value
  let pending=catalogPending.get(key)
  if(!pending) {
    pending=discoverCodexModels(launch,env,authConfig)
      .then(value=>{catalogCache={key,expiresAt:Date.now()+CATALOG_TTL_MS,value};return value})
      // A failed refresh drops the old answer: the next caller waits and sees the error.
      .catch(error=>{if(catalogCache?.key === key) catalogCache=null;throw error})
      .finally(()=>{catalogPending.delete(key)})
    catalogPending.set(key,pending)
  }
  if(!known) return pending
  pending.catch(error=>console.warn("[codex] model refresh failed:",error instanceof Error ? error.message : error))
  return known.value
}

async function discoverCodexModels(launch: ReturnType<typeof codexAdapterLaunch>, env: Record<string, string>, authConfig?: { apiKey: string }): Promise<CodexModelCatalog> {
  const provider=createACPProvider({...launch,env,authMethodId:getCodexAuthMethodId(authConfig),session:{cwd:homedir(),mcpServers:[]},persistSession:false})
  let timer:ReturnType<typeof setTimeout> | undefined
  try {
    const session=await Promise.race([provider.initSession(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Codex model discovery timed out")),15000)})])
    const models=(session.models?.availableModels ?? []).map(model=>({id:model.modelId,name:model.name}))
    return {models,defaultModelId:session.models?.currentModelId ?? ""}
  } finally {if(timer)clearTimeout(timer);provider.cleanup()}
}
