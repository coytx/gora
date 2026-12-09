/**
 * Retries of the model request. A 429, a 5xx or a dropped connection before the answer starts no longer ends the
 * turn: the request is repeated with growing pauses (the provider's Retry-After wins, capped). Once the endpoint
 * has answered with a stream, nothing is retried (a half-written answer would be written twice), and a stopped
 * turn never waits.
 */
import { parseLimitError } from "../../../shared/usage-limits-parse"
import { kv, type KvSqlite } from "../db/kv"

export interface RetryOptions {
  retries?: number
  baseMs?: number
  maxMs?: number
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>
  /** Retries left for the whole turn (shared by all its steps): when it runs out the failure is reported. */
  budget?: { remaining: number }
  onRetry?: (info: { attempt: number; status?: number; delayMs: number }) => void
}

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529])

function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", done); resolve() }, ms)
    const done = () => { clearTimeout(timer); resolve() }
    signal?.addEventListener("abort", done, { once: true })
  })
}

/** Seconds or an HTTP date from a Retry-After header, in milliseconds; null when absent or unreadable. */
export function retryAfterMs(header: string | null | undefined, now = Date.now()): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const at = Date.parse(header)
  return Number.isFinite(at) ? Math.max(0, at - now) : null
}

function isConnectionError(error: unknown): boolean {
  if ((error as { name?: string })?.name === "AbortError") return false
  const text = `${(error as { message?: string })?.message ?? ""} ${(error as { code?: string })?.code ?? ""} ${((error as { cause?: { code?: string; message?: string } })?.cause?.code) ?? ""} ${((error as { cause?: { message?: string } })?.cause?.message) ?? ""}`
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|other side closed|terminated|network/i.test(text)
}

async function isUsageLimit(response: Response): Promise<boolean> {
  try {
    const body = (await response.clone().text()).slice(0, 2000)
    return parseLimitError(`HTTP ${response.status} ${body}`, { now: Date.now() }) !== null || /insufficient_quota|exceeded your current quota|out of credit|billing/i.test(body)
  } catch { return false }
}

export function withRetries(fetcher: typeof fetch, options: RetryOptions = {}): typeof fetch {
  const retries = options.retries ?? 3
  const base = options.baseMs ?? 1000
  const cap = options.maxMs ?? 30_000
  const sleep = options.sleep ?? sleepAbortable
  return (async (input: any, init?: any) => {
    for (let attempt = 0; ; attempt++) {
      const signal = init?.signal as AbortSignal | undefined
      let response: Response | undefined
      let failure: unknown
      try { response = await fetcher(input, init) } catch (error) { failure = error }
      if (response && !RETRYABLE.has(response.status)) return response
      if (signal?.aborted || attempt >= retries || (options.budget !== undefined && options.budget.remaining <= 0) || (failure !== undefined && !isConnectionError(failure))) {
        if (response) return response
        throw failure
      }
      const wanted = retryAfterMs(response?.headers.get("retry-after"))
      // A pause longer than the cap, or a usage limit (quota, credits, a window that resets in hours), is not a hiccup: the caller reports it.
      if (response && ((wanted !== null && wanted > cap) || (response.status === 429 && await isUsageLimit(response)))) return response
      const delayMs = Math.min(cap, Math.max(base, wanted ?? base * 2 ** attempt))
      if (options.budget) options.budget.remaining -= 1
      // The failed answer's body is not read: release it.
      await response?.body?.cancel().catch(() => {})
      options.onRetry?.({ attempt: attempt + 1, status: response?.status, delayMs })
      await sleep(delayMs, signal)
      if (signal?.aborted) {
        if (response) return response
        throw failure
      }
    }
  }) as typeof fetch
}

/**
 * Request fields some endpoints refuse (HTTP 400/422 naming them): `stream_options` (usage in the stream) and the
 * effort parameters. The request is repeated once without the field the answer names, and the connection remembers
 * it, so a host that does not know a field costs one failed request, not a failed turn.
 */
const OPTIONAL_FIELDS = ["stream_options", "reasoning_effort", "reasoning", "response_format"] as const
const refusedFields = new Map<string, Set<string>>()
/** A refusal is remembered across restarts for this long: a host that was upgraded gets asked again. */
export const REFUSED_FIELDS_TTL_MS = 30 * 24 * 3_600_000
/** A refusal belongs to one model of one host: another model there may take the field. */
const refusedKey = (key: string) => `apiagent:refused:${key}`
const refusedLoaded = new Set<string>()

/** The fields this host has refused: from memory, else from the profile's store (once per origin). */
function refusedFor(origin: string, now = Date.now(), sqlite?: KvSqlite): Set<string> | undefined {
  if (!refusedLoaded.has(origin)) {
    refusedLoaded.add(origin)
    try {
      const stored = kv.getJson<{ fields?: unknown; at?: number }>(refusedKey(origin), sqlite)
      if (stored && Array.isArray(stored.fields) && typeof stored.at === "number" && now - stored.at < REFUSED_FIELDS_TTL_MS) {
        const fields = stored.fields.filter((field): field is string => (OPTIONAL_FIELDS as readonly string[]).includes(field as string))
        if (fields.length) refusedFields.set(origin, new Set([...(refusedFields.get(origin) ?? []), ...fields]))
      }
    } catch { /* no profile database open (tests, a one-shot tool): memory only */ }
  }
  return refusedFields.get(origin)
}

function rememberRefused(origin: string, set: Set<string>, now = Date.now(), sqlite?: KvSqlite): void {
  refusedFields.set(origin, set)
  try { kv.setJson(refusedKey(origin), { fields: [...set], at: now }, sqlite) } catch { /* memory only */ }
}

function withoutFields(body: string, fields: Iterable<string>): string {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    for (const field of fields) delete parsed[field]
    return JSON.stringify(parsed)
  } catch { return body }
}

export function withParamFallback(fetcher: typeof fetch, hostOrigin: string): typeof fetch {
  return (async (input: any, init?: any) => {
    let body: unknown = init?.body
    let model = ""
    try { if (typeof body === "string") { const parsedModel = (JSON.parse(body) as { model?: unknown }).model; if (typeof parsedModel === "string") model = parsedModel } } catch { /* not JSON */ }
    const origin = `${hostOrigin}|${model}`
    const known = refusedFor(origin)
    if (known?.size && typeof body === "string") body = withoutFields(body, known)
    const first = await fetcher(input, body !== init?.body ? { ...init, body } : init)
    if ((first.status !== 400 && first.status !== 422) || typeof body !== "string") return first
    const text = await first.clone().text().catch(() => "")
    let sent: Record<string, unknown> = {}
    try { sent = JSON.parse(body) as Record<string, unknown> } catch { return first }
    const refused = OPTIONAL_FIELDS.filter((field) => field in sent && text.includes(field) && (field !== "reasoning" || !text.includes("reasoning_effort") || !("reasoning_effort" in sent)))
    if (!refused.length) return first
    const set = new Set(refusedFor(origin) ?? [])
    for (const field of refused) set.add(field)
    rememberRefused(origin, set)
    await first.body?.cancel().catch(() => {})
    return fetcher(input, { ...init, body: withoutFields(body, refused) })
  }) as typeof fetch
}

export function resetParamFallbackForTests(): void { refusedFields.clear(); refusedLoaded.clear() }

/** The owner changed the server behind a connection: forget what it refused. */
export function forgetRefusedFields(hostOrigin: string, sqlite?: KvSqlite): void {
  for (const key of [...refusedFields.keys()]) if (key.startsWith(`${hostOrigin}|`)) refusedFields.delete(key)
  for (const key of [...refusedLoaded]) if (key.startsWith(`${hostOrigin}|`)) refusedLoaded.delete(key)
  try { for (const entry of kv.listPrefix(refusedKey(`${hostOrigin}|`), { limit: 500 }, sqlite)) kv.remove(entry.key, sqlite) } catch { /* memory only */ }
}
