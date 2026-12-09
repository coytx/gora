/**
 * The first-output watchdog of a run.
 *
 * An engine that never produces a single stream event used to hold its run
 * `running` until the 60-minute stall watchdog: the owner saw nothing and got
 * no error (a custom Qwen Code agent on a local model, Nov 11: last_seq 0, no
 * events, failed after 61 min). The registry now fails a run that has emitted
 * nothing at all within a short time after its engine started, with a message
 * that names the engine and, when the engine kept one, the last line of its
 * log. The clock counts from the engine's start, so a hang before the prompt is
 * sent (agent process, handshake, session) is caught the same way as a model
 * that never answers; the first content or activity event ends the watch (the empty `start` envelope an engine
 * emits as soon as its stream opens does not).
 */
import { isCustomAcpProviderId } from "../../../shared/custom-acp"
import { tm } from "../i18n"

/** Local and custom ACP engines (`acp:<id>`): a model on this server or machine. */
export const FIRST_OUTPUT_TIMEOUT_LOCAL_MS = 120_000
/** Cloud engines (Claude, Codex, Kimi, Cursor, OpenCode, Qwen, OpenAI-compatible endpoints). */
export const FIRST_OUTPUT_TIMEOUT_CLOUD_MS = 300_000

/** `GORA_RUN_FIRST_OUTPUT_TIMEOUT_MS` replaces both limits; 0 turns the watchdog off. */
function envFirstOutputTimeoutMs(): number | undefined {
  const raw = process.env.GORA_RUN_FIRST_OUTPUT_TIMEOUT_MS
  if (raw === undefined || raw.trim() === "") return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Connections of the OpenAI-compatible kind that point at a model on this machine or network (noted when the connection is
 * prepared for a run). Such a model reads its prompt at 25-150 tokens/s on a shared CPU (a live run on the Gora server measured
 * 25-30 tokens/s under load) and a one-slot server queues requests, so the cloud limit of 5 minutes failed turns that were
 * only waiting for their prompt to be read: they get the local limit.
 */
const localCompatibleProviders = new Set<string>()
export function noteLocalCompatibleProvider(providerId: string): void { localCompatibleProviders.add(providerId) }

/** What is known of the turn when its watch starts: the size of the prompt Gora sends. */
export interface FirstOutputHint { promptChars?: number }

/**
 * A local model on CPU reads its prompt at ~100-120 tokens/s before the first token (llama.cpp prompt
 * processing): a 16k-token prompt alone needs ~2.5 minutes. The coding agent in front of it adds its own
 * system prompt and tool list (~8k tokens). So the local limit grows with the prompt: a fixed start-up
 * allowance plus the estimated tokens at a conservative 100 tokens/s, never above 20 minutes.
 */
const LOCAL_PROMPT_TOKENS_PER_SECOND = 100
const LOCAL_AGENT_OVERHEAD_TOKENS = 8_000
const LOCAL_STARTUP_MS = 60_000
const LOCAL_RESUME_FLOOR_MS = 5 * 60_000
export const FIRST_OUTPUT_TIMEOUT_LOCAL_MAX_MS = 20 * 60_000
/** Hosted free models (OpenCode) queue and read ~250+ tokens/s: only a long prompt lifts the limit, up to 15 minutes. */
const HOSTED_FREE_TOKENS_PER_SECOND = 250
/** Free hosted models queue for minutes: a base of 8 minutes before the prompt size counts. */
const HOSTED_FREE_BASE_MS = 8 * 60_000
export const FIRST_OUTPUT_TIMEOUT_HOSTED_MAX_MS = 15 * 60_000

function estimateTokens(chars: number): number {
  return Math.ceil(chars / 3.5)
}

/** How long a run of `provider` may stay without any stream event after its engine started (0 = unlimited). */
export function firstOutputTimeoutFor(provider: string, hint?: FirstOutputHint): number {
  const override = envFirstOutputTimeoutMs()
  if (override !== undefined) return override
  const chars = hint?.promptChars
  if (isCustomAcpProviderId(provider)) {
    if (!chars || chars <= 0) return FIRST_OUTPUT_TIMEOUT_LOCAL_MS
    const tokens = estimateTokens(chars) + LOCAL_AGENT_OVERHEAD_TOKENS
    const scaled = LOCAL_STARTUP_MS + Math.ceil((tokens / LOCAL_PROMPT_TOKENS_PER_SECOND) * 1000)
    // A short nudge on a resumed session still makes the model re-read the whole history: never below 5 minutes.
    return Math.min(FIRST_OUTPUT_TIMEOUT_LOCAL_MAX_MS, Math.max(LOCAL_RESUME_FLOOR_MS, scaled))
  }
  if (localCompatibleProviders.has(provider)) return FIRST_OUTPUT_TIMEOUT_LOCAL_MAX_MS
  if (provider === "opencode" && chars && chars > 0) {
    const scaled = HOSTED_FREE_BASE_MS + Math.ceil((estimateTokens(chars) / HOSTED_FREE_TOKENS_PER_SECOND) * 1000)
    return Math.min(FIRST_OUTPUT_TIMEOUT_HOSTED_MAX_MS, scaled)
  }
  return FIRST_OUTPUT_TIMEOUT_CLOUD_MS
}

const BUILTIN_ENGINE_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  kimi: "Kimi",
  cursor: "Cursor",
  opencode: "OpenCode",
  qwen: "Qwen Code",
}

/** The engine as the owner knows it: a custom agent's label, a built-in engine's name, else the provider id. */
export function engineDisplayName(provider: string, customLabel?: (provider: string) => string | null): string {
  if (BUILTIN_ENGINE_NAMES[provider]) return BUILTIN_ENGINE_NAMES[provider]!
  if (isCustomAcpProviderId(provider)) {
    try {
      const label = customLabel?.(provider)
      if (label) return label
    } catch { /* no database in this process: the id says enough */ }
  }
  return provider
}

/** The last non-empty line of an agent's log, trimmed for a chat message; null when there is none. */
export function lastLogLine(text: string | null | undefined, maxChars = 240): string | null {
  if (!text) return null
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const last = lines.at(-1)
  if (!last) return null
  return last.length > maxChars ? `${last.slice(0, maxChars - 1)}…` : last
}

/** The chat message of a run that produced nothing in time. */
export function firstOutputTimeoutMessage(input: { engine: string; timeoutMs: number; lastLog?: string | null }): string {
  const seconds = Math.max(1, Math.round(input.timeoutMs / 1000))
  const wholeMinutes = seconds >= 60 && seconds % 60 === 0
  const head = wholeMinutes
    ? tm("srvMisc.runs.noFirstOutputMinutes", { count: seconds / 60 })
    : tm("srvMisc.runs.noFirstOutputSeconds", { count: seconds })
  const parts = [head, tm("srvMisc.runs.noFirstOutputEngine", { engine: input.engine })]
  const line = lastLogLine(input.lastLog)
  if (line) parts.push(tm("srvMisc.runs.noFirstOutputLog", { line }))
  return parts.join(" ")
}
