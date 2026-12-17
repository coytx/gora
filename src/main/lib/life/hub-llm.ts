/**
 * One-shot LLM for Hub sub-calls (agents.ask / discuss, the Today tip, day
 * analytics, advice). It runs on Settings → Модели → «Аналитика и советы»
 * (or the default): Claude Code (the active Gora account or the configured
 * custom model), a local OpenAI-compatible connection, Kimi or Codex — with
 * no tools, no session and a short timeout. A chosen provider that is not
 * connected, fails, or gives an answer the caller can't use (`validate`)
 * falls back to Claude (logged), within the same overall `timeoutMs`; a
 * provider that just failed is skipped for a few minutes. A caller that
 * names a Claude model (`input.model`) always runs on Claude.
 *
 * There is no fake answer: when no provider can answer, `oneShotLlm` throws
 * `LlmUnavailableError` with a Russian reason the UI can show.
 */
import { tm } from "../i18n"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { demoBlocked, isDemoMode } from "../demo"
import { claudeEffortOptions, type ReasoningSelection } from "../../../shared/model-config"
import { claudeModelReasoning } from "../claude/models"

export class LlmUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LlmUnavailableError"
  }
}

export type OneShotInput = {
  system: string
  user: string
  history?: Array<{ role: "user" | "assistant"; content: string }>
  /** Overall budget, fallback included. Default 90 s: the CLI cold start alone takes a few seconds. */
  timeoutMs?: number
  /** Model alias for the Claude path ("sonnet" by default). */
  model?: string
  /**
   * Throws when the answer is unusable (e.g. not the JSON the caller needs).
   * A non-Claude answer that fails it is asked again on Claude.
   */
  validate?: (text: string) => void
  /** Pictures for the model (base64): only the Claude path takes them, so a call with images names a Claude model. */
  images?: Array<{ data: string; mediaType: string }>
}

type QueryFn = (input: { prompt: string; options: Record<string, unknown> }) => AsyncIterable<unknown> & { close?: () => void }

/** Test seam: replace the provider call. */
let override: ((input: OneShotInput) => Promise<string>) | null = null
export function setOneShotLlmForTests(fn: ((input: OneShotInput) => Promise<string>) | null): void {
  override = fn
}

/** History + the question as one prompt (the SDK takes a single prompt string). */
export function buildOneShotPrompt(input: OneShotInput): string {
  // i18n-ignore: prompt text sent to the AI model
  const history = (input.history ?? []).slice(-6).map((m) => `${m.role === "user" ? "Пользователь" : "Ассистент"}: ${m.content.slice(0, 1500)}`)
  const user = input.user.slice(0, 24_000)
  // i18n-ignore: prompt text sent to the AI model
  return history.length ? `Предыдущий разговор:\n${history.join("\n")}\n\n${user}` : user
}

function reasonOf(error: unknown, provider = "Claude"): string {
  const text = error instanceof Error ? error.message : String(error)
  if (/abort|timeout/i.test(text)) return tm("srvLife.llm.timeout")
  if (/auth|login|401|403|credential|token/i.test(text)) return tm("srvLife.llm.noAccess", { provider })
  if (/rate|429|limit|overloaded/i.test(text)) return tm("srvLife.llm.overloaded")
  return text.slice(0, 160) || tm("srvLife.llm.unknown")
}

type ResolvedOneShot = { provider: string; modelId: string | null; maxThinkingTokens?: number; reasoning?: ReasoningSelection; choice?: { provider: string } }

/**
 * The level of a Settings choice on the one-shot's model. A one-shot has no tools to fan out with:
 * «Ультракод» is just its level here (ultracode → xhigh, the deepest otherwise). A budget-only
 * model: «Выкл» turns thinking off, else the 32K budget.
 */
function oneShotReasoning(configured: ResolvedOneShot | null, customModel: string | undefined, model: string): { effort?: string; thinkingBudget?: number } {
  if (!configured || customModel || configured.provider !== "claude-code") return {}
  const options = claudeEffortOptions(configured.reasoning ?? null, { capability: claudeModelReasoning(model) })
  return {
    ...(options.effort ? { effort: options.effort === "ultracode" ? "xhigh" : options.effort } : {}),
    ...(configured.maxThinkingTokens ? { thinkingBudget: configured.maxThinkingTokens } : options.thinkingBudget !== undefined ? { thinkingBudget: options.thinkingBudget } : {}),
  }
}

/** `configured`: the Settings choice when it is a Claude model (null: the caller's model, else "sonnet"). */
async function claudeOneShot(input: OneShotInput, configured: ResolvedOneShot | null): Promise<string> {
  if (isDemoMode()) demoBlocked("Claude")
  const { assertProviderAvailable, getProviderRuntimeSecrets } = await import("../provider-availability")
  try {
    await assertProviderAvailable("claude-code")
  } catch {
    throw new LlmUnavailableError(tm("srvLife.llm.claudeNotConnected"))
  }
  const [{ buildClaudeEnv, getBundledClaudeBinaryPath }, { getClaudeOAuthToken }, sdk] = await Promise.all([
    import("../claude/env"),
    import("../claude/credentials"),
    import("@anthropic-ai/claude-agent-sdk"),
  ])
  const secrets = await getProviderRuntimeSecrets()
  const custom = secrets.customModel
  const env = buildClaudeEnv({
    ...(custom ? {
      customEnv: {
        ANTHROPIC_AUTH_TOKEN: custom.token,
        ANTHROPIC_BASE_URL: custom.baseUrl,
        ...(!custom.baseUrl.includes("anthropic.com") ? { ANTHROPIC_API_KEY: "" } : {}),
      },
    } : {}),
    enableTasks: false,
  })
  const token = getClaudeOAuthToken()
  if (token && !(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL)) env.CLAUDE_CODE_OAUTH_TOKEN = token
  if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) {
    throw new LlmUnavailableError(tm("srvLife.llm.noClaudeAccount"))
  }

  const dir = await mkdtemp(join(tmpdir(), "gora-oneshot-"))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 90_000)
  timer.unref?.()
  let session: (AsyncIterable<unknown> & { close?: () => void }) | null = null
  const model = custom?.model || input.model || configured?.modelId || "sonnet"
  const reasoning = oneShotReasoning(configured, custom?.model, model)
  try {
    const text = buildOneShotPrompt(input)
    // with pictures the prompt is one user message of content blocks (the SDK's streaming input), not a string
    const prompt: unknown = input.images?.length
      ? (async function* () { yield { type: "user", message: { role: "user", content: [...input.images!.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.data } })), { type: "text", text }] }, parent_tool_use_id: null, session_id: "" } })()
      : text
    session = (sdk.query as unknown as QueryFn)({
      prompt: prompt as string,
      options: {
        systemPrompt: input.system.slice(0, 12_000),
        cwd: dir,
        env: { ...env, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" },
        pathToClaudeCodeExecutable: getBundledClaudeBinaryPath(),
        model,
        ...(reasoning.thinkingBudget ? { maxThinkingTokens: reasoning.thinkingBudget } : reasoning.thinkingBudget === 0 ? { thinking: { type: "disabled" } } : {}),
        ...(reasoning.effort ? { effort: reasoning.effort } : {}),
        maxTurns: 1,
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        settingSources: [],
        persistSession: false,
        permissionMode: "dontAsk",
        includePartialMessages: false,
        abortController: controller,
        stderr: () => {},
        canUseTool: async () => ({ behavior: "deny", message: "No tools in a one-shot call" }),
      },
    })
    let result = ""
    let failure = ""
    try {
      for await (const raw of session) {
        const event = raw as { type?: string; subtype?: string; is_error?: boolean; result?: string; errors?: string[] }
        if (event.type !== "result") continue
        // «Not logged in» arrives as a "success" result with is_error, then the CLI exits 1.
        if (event.subtype === "success" && !event.is_error && typeof event.result === "string") result = event.result.trim()
        else failure = event.result || event.errors?.join("; ") || event.subtype || tm("srvLife.llm.modelError")
      }
    } catch (error) {
      if (!result && !failure) throw error
    }
    if (!result) throw new LlmUnavailableError(reasonOf(failure || tm("srvLife.llm.emptyAnswer")))
    return result
  } catch (error) {
    if (error instanceof LlmUnavailableError) throw error
    throw new LlmUnavailableError(reasonOf(controller.signal.aborted ? "timeout" : error))
  } finally {
    clearTimeout(timer)
    try { session?.close?.() } catch { /* already closed */ }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const ONE_SHOT_DEFAULT_TIMEOUT_MS = 90_000

/** Settings → Модели → «Аналитика и советы» (or the default); null = Claude as before. */
async function resolveOneShot(): Promise<ResolvedOneShot | null> {
  try {
    const { resolvePurpose } = await import("../models/config")
    return await resolvePurpose("oneshot")
  } catch {
    return null
  }
}

async function providerLabel(id: string): Promise<string> {
  if (id === "kimi") return "Kimi"
  if (id === "codex") return "Codex"
  try {
    const { getModelCatalog } = await import("../models/config")
    return (await getModelCatalog()).providers.find((p) => p.id === id)?.label ?? id
  } catch {
    return id
  }
}

/** The chosen non-Claude provider: a local connection, Kimi or Codex. Throws a plain reason. */
async function otherOneShot(resolved: ResolvedOneShot, input: OneShotInput): Promise<string> {
  const system = input.system.slice(0, 12_000)
  const prompt = buildOneShotPrompt(input)
  const timeoutMs = input.timeoutMs ?? ONE_SHOT_DEFAULT_TIMEOUT_MS
  const { isOpenAICompatibleProviderId } = await import("../../../shared/openai-compatible")
  if (isOpenAICompatibleProviderId(resolved.provider)) {
    const { compatibleOneShot } = await import("../openai-compatible/oneshot")
    return compatibleOneShot({ providerId: resolved.provider, model: resolved.modelId, system, prompt, timeoutMs })
  }
  if (resolved.provider === "kimi" || resolved.provider === "codex") {
    const { acpOneShot } = await import("../engines/acp/oneshot")
    return acpOneShot({ engine: resolved.provider, model: resolved.modelId, system, prompt, timeoutMs })
  }
  throw new Error(tm("srvLife.llm.noOneShot"))
}

/** Share of the budget the chosen provider gets when Claude can still take over. */
const CHOSEN_SHARE = 2 / 3
/** The least time worth giving the Claude fallback (its CLI cold start). */
const MIN_FALLBACK_MS = 5_000
/** A provider that timed out or failed is skipped for this long (agents.discuss makes up to 8 calls in a row). */
const FAILURE_COOLDOWN_MS = 3 * 60_000
const recentFailures = new Map<string, number>()

export function resetOneShotFailuresForTests(): void {
  recentFailures.clear()
}

async function claudeIsConnected(): Promise<boolean> {
  try {
    const { assertProviderAvailable } = await import("../provider-availability")
    await assertProviderAvailable("claude-code")
    return true
  } catch {
    return false
  }
}

/**
 * Ask the model once. Resolves with its text; rejects with
 * `LlmUnavailableError` (never a placeholder answer).
 */
export async function oneShotLlm(input: OneShotInput): Promise<string> {
  // Demo mode: no provider is asked and nothing canned is returned (it would
  // be stored, e.g. as the Today AI tip). Callers already handle
  // "unavailable": advice keeps its rule tips, analytics does nothing.
  if (isDemoMode()) throw new LlmUnavailableError("not available in the Gora demo")
  if (override) return override(input)
  // A caller that names a Claude model keeps Claude.
  if (input.model) return claudeOneShot(input, null)
  const resolved = await resolveOneShot()
  if (!resolved || resolved.provider === "claude-code") return claudeOneShot(input, resolved)
  const started = Date.now()
  const budget = input.timeoutMs ?? ONE_SHOT_DEFAULT_TIMEOUT_MS
  const [label, claudeBackup] = await Promise.all([providerLabel(resolved.provider), claudeIsConnected()])
  let why = ""
  const failedAt = recentFailures.get(resolved.provider)
  if (claudeBackup && failedAt !== undefined && started - failedAt < FAILURE_COOLDOWN_MS) {
    why = tm("srvLife.llm.recentlyFailed")
  } else {
    let text: string | null = null
    try {
      // With Claude to take over, the chosen provider gets part of the budget, not all of it.
      text = await otherOneShot(resolved, { ...input, timeoutMs: claudeBackup ? Math.round(budget * CHOSEN_SHARE) : budget })
      recentFailures.delete(resolved.provider)
    } catch (error) {
      why = reasonOf(error, label)
      recentFailures.set(resolved.provider, Date.now())
    }
    if (text !== null) {
      try {
        input.validate?.(text)
        return text
      } catch (error) {
        // The provider works; this answer is just unusable — no cooldown.
        why = tm("srvLife.llm.badAnswer", { reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  if (!claudeBackup) throw new LlmUnavailableError(tm("srvLife.llm.unavailable", { label, why }))
  console.log(`[models] oneshot: ${resolved.provider} failed (${why}) — trying Claude`)
  const left = Math.max(MIN_FALLBACK_MS, budget - (Date.now() - started))
  try {
    return await claudeOneShot({ ...input, timeoutMs: left }, null)
  } catch (error) {
    const claude = error instanceof Error ? error.message : String(error)
    throw new LlmUnavailableError(`${label}: ${why}; ${/^Claude\b/.test(claude) ? claude : `Claude: ${claude}`}`)
  }
}
