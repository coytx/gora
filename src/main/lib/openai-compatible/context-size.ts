import { isDemoMode } from "../demo"
import type { StoredOpenAICompatibleProvider } from "../provider-credentials"
import { isLoopbackHostname } from "../network-policy"
import { boundedJson } from "./config"

/** A server on this machine or its network (loopback, private ranges, a docker/LAN name without a domain): local models run on slow CPUs. */
export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase()
    if (isLoopbackHostname(host)) return true
    if (/^(10|127)\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host)) return true
    if (/^(fc|fd)[0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)) return true
    return (!host.includes(".") && !host.includes(":")) || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")
  } catch {
    return false
  }
}

const contextCache = new Map<string, { at: number; size: number | null; slots: number | null }>()
const CONTEXT_CACHE_MS = 10 * 60_000

/**
 * The context size (tokens) a llama.cpp server runs with: `/props` → `default_generation_settings.n_ctx`.
 * Any other server, an error or a timeout gives null (the caller assumes a safe default). Cached per address.
 */
export async function probeOpenAICompatibleContextSize(
  provider: Pick<StoredOpenAICompatibleProvider, "baseUrl" | "apiKey">,
  request: typeof fetch = fetch,
  options: { timeoutMs?: number; now?: number } = {},
): Promise<number | null> {
  if (isDemoMode()) return null
  const now = options.now ?? Date.now()
  const hit = contextCache.get(provider.baseUrl)
  if (hit && now - hit.at < CONTEXT_CACHE_MS) return hit.size
  let size: number | null = null
  let slots: number | null = null
  try {
    const origin = new URL(provider.baseUrl).origin
    const response = await request(`${origin}/props`, {
      headers: { Accept: "application/json", ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}) },
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 1500),
    })
    if (response.ok) {
      const payload = await boundedJson(response) as { default_generation_settings?: { n_ctx?: unknown }; n_ctx?: unknown }
      const n = Number(payload?.default_generation_settings?.n_ctx ?? payload?.n_ctx)
      size = Number.isFinite(n) && n >= 512 ? Math.floor(n) : null
      const total = Number((payload as { total_slots?: unknown })?.total_slots)
      slots = Number.isFinite(total) && total >= 1 ? Math.floor(total) : null
    } else await response.body?.cancel().catch(() => {})
  } catch {
    size = null
  }
  contextCache.set(provider.baseUrl, { at: now, size, slots })
  return size
}

/** The slots (parallel requests) a llama.cpp server runs with, from the same `/props` answer as the context size; null when unknown or not read yet. */
export function knownServerSlots(baseUrl: string): number | null {
  return contextCache.get(baseUrl)?.slots ?? null
}

export function resetContextSizeCacheForTests() { contextCache.clear(); modelContextCache.clear() }

const modelContextCache = new Map<string, { at: number; size: number | null }>()

/** The context window a model list entry states, under the names the common servers use (OpenRouter, vLLM, LiteLLM, LM Studio). */
export function contextSizeOfModelEntry(entry: unknown): number | null {
  const e = entry as Record<string, unknown> | null
  if (!e || typeof e !== "object") return null
  const top = (e.top_provider as Record<string, unknown> | undefined)?.context_length
  for (const value of [e.context_length, e.context_window, e.max_model_len, e.max_context_length, e.max_input_tokens, top]) {
    const n = Number(value)
    if (Number.isFinite(n) && n >= 512) return Math.floor(n)
  }
  return null
}

/**
 * The context window of one model of a hosted endpoint, from its `/models` list (OpenRouter, vLLM and others state it
 * there). null when the list does not say. Cached per address and model.
 */
export async function probeModelContextSize(
  provider: Pick<StoredOpenAICompatibleProvider, "baseUrl" | "apiKey">,
  model: string,
  request: typeof fetch = fetch,
  options: { timeoutMs?: number; now?: number } = {},
): Promise<number | null> {
  if (isDemoMode()) return null
  const now = options.now ?? Date.now()
  const key = `${provider.baseUrl}\n${model}`
  const hit = modelContextCache.get(key)
  if (hit && now - hit.at < CONTEXT_CACHE_MS) return hit.size
  let size: number | null = null
  try {
    const response = await request(`${provider.baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { Accept: "application/json", ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}) },
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 2500),
    })
    if (response.ok) {
      const payload = await boundedJson(response) as { data?: unknown[] } | unknown[]
      const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : []
      const entry = list.find((item) => (item as { id?: unknown })?.id === model)
      size = contextSizeOfModelEntry(entry)
    } else await response.body?.cancel().catch(() => {})
  } catch {
    size = null
  }
  modelContextCache.set(key, { at: now, size })
  return size
}
