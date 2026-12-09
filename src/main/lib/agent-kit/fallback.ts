/**
 * The fallback model of a connection (opt-in): when the model of a turn hits a usage limit (a quota, a rate window, an
 * out-of-credit answer: `parseLimitError`), the turn goes on in the same chat with this other model of the same
 * connection instead of stopping. Nothing switches unless the owner named a model for the connection (Settings →
 * Providers), `GORA_API_AGENT_FALLBACK_MODEL=<connection id>=<model>` does the same from the environment. One switch
 * per turn; the chat says which model took over.
 */
import { kv, type KvSqlite } from "../db/kv"

const keyOf = (providerId: string) => `apiagent:fallback:${providerId}`

/** The model named as the fallback of `providerId`, or null. */
export function fallbackModelFor(providerId: string, sqlite?: KvSqlite): string | null {
  const env = process.env.GORA_API_AGENT_FALLBACK_MODEL?.trim()
  if (env) {
    const at = env.indexOf("=")
    if (at > 0 && env.slice(0, at).trim() === providerId) return env.slice(at + 1).trim() || null
  }
  try {
    const stored = String(kv.get(keyOf(providerId), sqlite) ?? "").trim()
    return stored || null
  } catch { return null }
}

export function setFallbackModel(providerId: string, model: string | null, sqlite?: KvSqlite): void {
  const value = model?.trim()
  if (value) kv.set(keyOf(providerId), value, sqlite)
  else kv.remove(keyOf(providerId), sqlite)
}

/** The model to continue with after `current` hit a limit, or null (no fallback, or it is the same model). */
export function pickFallback(providerId: string, current: string, sqlite?: KvSqlite): string | null {
  const next = fallbackModelFor(providerId, sqlite)
  return next && next !== current ? next : null
}
