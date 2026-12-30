import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { PrivateInvocation, PrivateProviderAdapter } from "./contracts"
import { createPrivateCodexDiagnostics, privateCodexFailure } from "./provider-diagnostics"
export { getPrivateCodexFailureDiagnostic } from "./provider-diagnostics"

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_PROMPT_BYTES = 32 * 1024 * 1024
export const CODEX_PRIVATE_CONFIG = Object.freeze([
  'history.persistence="none"',
  'web_search="disabled"',
  'approval_policy="never"',
  "mcp_servers={}",
  "agents.enabled=false",
  "analytics.enabled=false",
  'otel.exporter="none"',
  'otel.metrics_exporter="none"',
  "otel.log_user_prompt=false",
  ...[
    "shell_tool",
    "unified_exec",
    "shell_snapshot",
    "apps",
    "plugins",
    "memories",
    "multi_agent",
    "multi_agent_v2",
    "computer_use",
    "browser_use",
    "in_app_browser",
    "image_generation",
    "view_image",
    "js_repl",
    "code_mode",
    "code_mode_host",
    "goals",
    "hooks",
    "artifact",
    "remote_control",
    "remote_plugin",
    "workspace_dependencies",
    "in_app_chat",
    "in_app_local_automation",
    "tool_suggest",
    "skill_search",
  ].map((name) => `features.${name}=false`),
])
export function codexPrivateArguments(modelId: string, cwd: string, extraConfig: readonly string[] = []): string[] {
  // ACP's installed ModelId serializer uses exact `model[effort]` IDs. This
  // transport mapping preserves the selection; it never chooses another model.
  const match = modelId.match(/^([^\[]+?)(?:\[([^\]]+)\])?$/)
  if (!match) throw new Error("PRIVATE_CODEX_MODEL_ID_INVALID")
  const nativeModel = match[1],
    effort = match[2]
  return [
    "exec",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--strict-config",
    "--json",
    "--color",
    "never",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    "--model",
    nativeModel,
    "--cd",
    cwd,
    ...[...CODEX_PRIVATE_CONFIG, ...extraConfig].flatMap((value) => ["--config", value]),
    ...(effort
      ? ["--config", `model_reasoning_effort=${JSON.stringify(effort)}`]
      : []),
    "-",
  ]
}
type Environment = Record<string, string | undefined>
const SAFE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "PATHEXT",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_HOME",
  "OPENAI_BASE_URL",
  "CODEX_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
])
function environment(raw: Environment): Environment {
  return Object.fromEntries(
    Object.entries(raw).filter(
      ([key, value]) => value !== undefined && SAFE_ENV_KEYS.has(key),
    ),
  )
}
interface AdapterOptions {
  binary: string
  env(): Environment | Promise<Environment>
  scope(): string | Promise<string>
  nativeLogRoots: readonly string[]
  /** Codex only: further `--config` values, on top of the private ones. */
  extraConfig?: readonly string[]
}
async function fingerprint(options: AdapterOptions, policy: unknown) {
  if (!isAbsolute(options.binary))
    throw new Error("PRIVATE_EXECUTABLE_MUST_BE_ABSOLUTE")
  return createHash("sha256")
    .update(await readFile(options.binary))
    .update(
      JSON.stringify({
        executablePath: await realpath(options.binary),
        policy,
        scope: await options.scope(),
        nativeLogRoots: options.nativeLogRoots,
      }),
    )
    .digest("hex")
}
async function isolated<T>(
  prefix: string,
  input: PrivateInvocation,
  fn: (directory: string) => Promise<T>,
) {
  input.signal.throwIfAborted()
  if (Buffer.byteLength(input.prompt) > MAX_PROMPT_BYTES)
    throw new Error("PRIVATE_INPUT_TOO_LARGE")
  const directory = await mkdtemp(join(tmpdir(), prefix))
  await chmod(directory, 0o700)
  try {
    const result = await fn(directory)
    await input.inspectBeforeCleanup?.([directory])
    return result
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
/** Codex reports the switched-off code mode of newer models as an item of type "error": that is this policy at work, not a tool call. */
const isCodeModeNotice = (item: { type?: unknown; message?: unknown }) =>
  item.type === "error" && typeof item.message === "string" && item.message.startsWith("Code Mode is unavailable because code-mode host is disabled")
/** No ACP session, resume ID, normal transcript writer, tool callback or MCP server. */
export function createCodexPrivateAdapter(
  options: AdapterOptions,
): PrivateProviderAdapter {
  return {
    providerId: "codex",
    mode: "codex-exec-ephemeral",
    executablePath: options.binary,
    nativeLogRoots: options.nativeLogRoots,
    fingerprint: () => fingerprint(options, CODEX_PRIVATE_CONFIG),
    execute: (input) =>
      isolated("gora-private-codex-", input, async (directory) => {
        const env = environment(await options.env())
        await input.beforeDelivery?.()
        input.signal.throwIfAborted()
        // Private inputs use stdin, never argv, a temporary prompt file or environment.
        return new Promise<string>((resolve, reject) => {
          const diagnostics = createPrivateCodexDiagnostics()
          let child: ChildProcessWithoutNullStreams
          try {
            child = spawn(
              options.binary,
              codexPrivateArguments(input.modelId, directory, options.extraConfig),
              {
                cwd: directory,
                env,
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
              },
            )
          } catch (error) {
            diagnostics.spawnError(error)
            reject(privateCodexFailure("PRIVATE_PROVIDER_START_FAILED", diagnostics, { code: null, signal: null, completed: false, finalPresent: false, aborted: input.signal.aborted }))
            return
          }
          let pending = "",
            final = "",
            total = 0,
            completed = false,
            failure = false
          const abort = () => {
            failure = true
            child.kill("SIGTERM")
          }
          input.signal.addEventListener("abort", abort, { once: true })
          const fail = () => {
            failure = true
            child.kill("SIGTERM")
          }
          const line = (text: string) => {
            if (!text.trim()) return
            try {
              const event = JSON.parse(text)
              if (event.type === "turn.completed") {
                completed = true
                const { input_tokens: promptTokens, output_tokens: completionTokens } = event.usage ?? {}
                if (Number.isInteger(promptTokens) && Number.isInteger(completionTokens)) input.onUsage?.({ promptTokens, completionTokens })
              }
              if (event.type === "turn.failed" || event.type === "error") {
                diagnostics.flag(event.type === "turn.failed" ? "turnFailed" : "nativeError")
                // Exact codex-cli0.160.1 exec schema, not arbitrary event fields.
                if (event.type === "error" && typeof event.message === "string") diagnostics.nativeErrorMessage(event.message)
                if (event.type === "turn.failed" && typeof event.error?.message === "string") diagnostics.nativeErrorMessage(event.error.message)
                const native = event.type === "error" ? event.message : event.error?.message
                if (typeof native === "string") input.onNativeError?.(native)
                failure = true
              }
              if (
                event.type === "item.completed" &&
                event.item?.type === "agent_message"
              )
                final = String(event.item.text ?? "")
              if (
                event.item &&
                !["agent_message", "reasoning"].includes(event.item.type) &&
                !isCodeModeNotice(event.item)
              ) {
                diagnostics.flag("toolRejected")
                diagnostics.rejectedItem(event.item.type, event.item.type === "error" ? event.item.message : undefined)
                fail()
              }
            } catch {
              diagnostics.flag("malformedJson")
              fail()
            }
          }
          child.stdout.setEncoding("utf8")
          child.stdout.on("data", (chunk: string) => {
            total += Buffer.byteLength(chunk)
            diagnostics.stdout(Buffer.byteLength(chunk))
            if (total > MAX_OUTPUT_BYTES) {
              diagnostics.flag("outputLimited")
              fail()
              return
            }
            pending += chunk
            let at: number
            while ((at = pending.indexOf("\n")) >= 0) {
              line(pending.slice(0, at))
              pending = pending.slice(at + 1)
            }
          })
          // Native diagnostics may contain prompts. They never reach logs or errors.
          child.stderr.on("data", (chunk: Buffer) => diagnostics.stderr(chunk))
          child.stdin.on("error", () => {})
          child.once("error", (error) => {
            diagnostics.spawnError(error)
            failure = true
          })
          const killTimer = setInterval(() => {
            if (failure) child.kill("SIGKILL")
          }, 1000)
          killTimer.unref?.()
          child.once("close", (code, signal) => {
            clearInterval(killTimer)
            input.signal.removeEventListener("abort", abort)
            if (pending) line(pending)
            const close = { code, signal, completed, finalPresent: Boolean(final), aborted: input.signal.aborted }
            if (input.signal.aborted)
              reject(privateCodexFailure("PRIVATE_EXECUTION_CANCELLED", diagnostics, close))
            else if (failure || code !== 0 || !completed || !final)
              reject(privateCodexFailure("PRIVATE_PROVIDER_FAILED", diagnostics, close))
            else {
              try { diagnostics.dispose() } catch { /* Metadata cleanup cannot replace private output. */ }
              resolve(final)
            }
            pending = ""
            final = ""
          })
          if (input.signal.aborted) abort()
          else child.stdin.end(input.prompt)
        })
      }),
  }
}
type ClaudeSession = AsyncIterable<unknown> & { close(): void | Promise<void> }
export interface ClaudePrivateOptions extends AdapterOptions {
  /** Further SDK options (instructions, effort, thinking); the policy always wins over them. */
  extraOptions?: Record<string, unknown>
  query?(input: {
    prompt: string
    options: Record<string, unknown>
  }): ClaudeSession
}
export function createClaudePrivateAdapter(
  options: ClaudePrivateOptions,
): PrivateProviderAdapter {
  const policy = {
    persistSession: false,
    tools: [],
    strictMcpConfig: true,
    settingSources: [],
    permissionMode: "dontAsk",
    maxTurns: 1,
  }
  return {
    providerId: "claude-code",
    mode: "claude-no-session-persistence",
    nativeLogRoots: options.nativeLogRoots,
    fingerprint: () => fingerprint(options, policy),
    execute: (input) =>
      isolated("gora-private-claude-", input, async (directory) => {
        const query =
          options.query ??
          ((await import("@anthropic-ai/claude-agent-sdk"))
            .query as unknown as NonNullable<ClaudePrivateOptions["query"]>)
        const env = {
          ...environment(await options.env()),
          CLAUDE_CONFIG_DIR: directory,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_TELEMETRY: "1",
          DISABLE_ERROR_REPORTING: "1",
          CLAUDE_CODE_ENABLE_TASKS: "false",
        }
        await input.beforeDelivery?.()
        input.signal.throwIfAborted()
        const abortController = new AbortController()
        const abort = () => abortController.abort()
        input.signal.addEventListener("abort", abort, { once: true })
        if (input.signal.aborted) abort()
        let nativeChild: ChildProcess | undefined,
          nativeExited: Promise<void> | undefined,
          session: ClaudeSession | undefined
        const closeNative = async () => {
          if (!nativeExited || !nativeChild) return
          let killTimer: ReturnType<typeof setTimeout> | undefined,
            timeoutTimer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              nativeExited,
              new Promise<never>((_, reject) => {
                killTimer = setTimeout(() => nativeChild?.kill("SIGKILL"), 3000)
                timeoutTimer = setTimeout(
                  () =>
                    reject(new Error("PRIVATE_NATIVE_PROCESS_DID_NOT_EXIT")),
                  6500,
                )
              }),
            ])
          } finally {
            if (killTimer) clearTimeout(killTimer)
            if (timeoutTimer) clearTimeout(timeoutTimer)
          }
        }
        let final = "",
          size = 0,
          success = false
        try {
          session = query({
            prompt: input.prompt,
            options: {
              ...options.extraOptions,
              ...policy,
              cwd: directory,
              env,
              model: input.modelId,
              pathToClaudeCodeExecutable: options.binary,
              abortController,
              mcpServers: {},
              includePartialMessages: false,
              stderr: () => {},
              spawnClaudeCodeProcess: (launch: {
                command: string
                args: string[]
                cwd?: string
                env?: NodeJS.ProcessEnv
                signal?: AbortSignal
              }) => {
                nativeChild = spawn(launch.command, launch.args, {
                  cwd: launch.cwd,
                  env: launch.env,
                  signal: launch.signal,
                  stdio: ["pipe", "pipe", "pipe"],
                  windowsHide: true,
                })
                nativeExited = new Promise<void>((resolve) => {
                  nativeChild!.once("close", () => resolve())
                })
                return nativeChild
              },
              canUseTool: async () => ({
                behavior: "deny",
                message: "Tools are unavailable in a private file task",
              }),
            },
          })
          for await (const raw of session) {
            input.signal.throwIfAborted()
            const event = raw as {
              type?: string
              subtype?: string
              is_error?: boolean
              result?: string
              errors?: string[]
              usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
              message?: { content?: Array<{ type?: string }> }
            }
            size += Buffer.byteLength(JSON.stringify(raw))
            if (size > MAX_OUTPUT_BYTES)
              throw new Error("PRIVATE_PROVIDER_OUTPUT_LIMIT")
            if (
              event.message?.content?.some((item) => item.type === "tool_use")
            )
              throw new Error("PRIVATE_PROVIDER_TOOL_ATTEMPT")
            if (event.type === "result") {
              success =
                event.subtype === "success" &&
                !event.is_error &&
                typeof event.result === "string"
              if (success) final = event.result!
              else input.onNativeError?.(event.result || event.errors?.join("; ") || event.subtype || "no result")
              const { input_tokens: fresh, output_tokens: completionTokens, cache_read_input_tokens: read = 0, cache_creation_input_tokens: written = 0 } = event.usage ?? {}
              if (Number.isInteger(fresh) && Number.isInteger(completionTokens)) input.onUsage?.({ promptTokens: fresh! + read + written, completionTokens: completionTokens! })
            }
          }
          if (!success || !final) throw new Error("PRIVATE_PROVIDER_FAILED")
          return final
        } catch {
          throw new Error(
            input.signal.aborted
              ? "PRIVATE_EXECUTION_CANCELLED"
              : "PRIVATE_PROVIDER_FAILED",
          )
        } finally {
          input.signal.removeEventListener("abort", abort)
          try {
            await session?.close()
          } catch {
            throw new Error("PRIVATE_PROVIDER_CLOSE_FAILED")
          } finally {
            await closeNative()
          }
        }
      }),
  }
}
