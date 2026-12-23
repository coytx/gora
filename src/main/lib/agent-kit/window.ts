/**
 * How much a hosted model takes, when its endpoint does not say.
 *
 * Most routers list their models without a window. Gora then assumed about 100k tokens for every one of them, so a model of a million was
 * condensed every twenty steps, each time losing part of what it knew. Now, first of what is known:
 *   the owner's own number for the connection, what the endpoint states, the limit a refused request named, the family of the model by its name;
 *   else a common size. A guess that is too large costs nothing: the endpoint refuses the request, the limit is remembered (`rememberLimit`)
 *   and the turn goes on, condensed to it.
 */
import { kv, type KvSqlite } from "../db/kv"

/** A hosted model nobody knows anything about. */
export const COMMON_WINDOW = 200_000
/**
 * A turn is condensed at this many tokens even when the model takes more: every step sends the whole conversation again, and few of these
 * endpoints cache it. The owner's own number goes past it.
 */
export const WORKING_WINDOW = 400_000
export const MIN_WINDOW = 8_000
export const MAX_WINDOW = 2_000_000

/** Families whose window is public and the same everywhere; variants (a suffix, a date) keep it. */
const FAMILIES: ReadonlyArray<[RegExp, number]> = [
  [/deepseek[-_./]?v4/, 1_000_000],
  [/glm[-_]?5[._-][3-9]/, 1_000_000],
  [/gemini[-_]?(?:1\.5|[2-9])/, 1_000_000],
  [/gpt[-_]?4\.1/, 1_000_000],
  [/kimi[-_]?k2/, 256_000],
  [/deepseek[-_./]?(?:v3|r1|chat|reasoner)/, 128_000],
]
export function windowByName(model: string): number | null {
  const id = model.toLowerCase()
  return FAMILIES.find(([name]) => name.test(id))?.[1] ?? null
}

const ownKey = (providerId: string) => `apiagent:window:${providerId}`
const limitKey = (providerId: string, model: string) => `apiagent:limit:${providerId}:${model}`
const numberAt = (key: string, sqlite?: KvSqlite): number | null => {
  try { const n = Number(kv.get(key, sqlite) ?? NaN); return Number.isFinite(n) && n >= MIN_WINDOW ? Math.floor(n) : null } catch { return null }
}

/** The window the owner set for the models of a connection (Settings → Providers), or null: decided by Gora. */
export const ownerWindow = (providerId: string, sqlite?: KvSqlite): number | null => numberAt(ownKey(providerId), sqlite)
export function setOwnerWindow(providerId: string, tokens: number | null, sqlite?: KvSqlite): void {
  if (tokens === null) kv.remove(ownKey(providerId), sqlite)
  else kv.set(ownKey(providerId), String(Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, Math.floor(tokens)))), sqlite)
}

/** What an endpoint refused as too long: `limit` when it named one, else a good part less than what was sent. */
export function rememberLimit(providerId: string, model: string, refused: { limit?: number; prompt?: number; /** What Gora took the refused request for. */ estimated?: number }, assumed: number, sqlite?: KvSqlite): number {
  // Gora counts by characters, the endpoint in tokens: when it counted more, its limit is smaller in Gora's measure by as much
  const measure = refused.prompt && refused.estimated ? Math.min(1, refused.estimated / refused.prompt) : 0.9
  const limit = Math.max(MIN_WINDOW, Math.floor(refused.limit && refused.limit >= MIN_WINDOW ? refused.limit * measure : Math.min(refused.estimated || assumed, assumed) * 0.6))
  try { kv.set(limitKey(providerId, model), String(limit), sqlite) } catch { /* no profile database open: this turn knows it */ }
  return limit
}

export interface ModelWindow {
  /** The window of the model as far as it is known. */
  size: number
  /** The part of it one turn fills before it is condensed. */
  working: number
}
/** The window of a hosted model. `stated`: what the endpoint itself says about it. */
export function hostedWindow(providerId: string, model: string, stated: number | null, sqlite?: KvSqlite): ModelWindow {
  const refused = numberAt(limitKey(providerId, model), sqlite)
  const own = ownerWindow(providerId, sqlite)
  const assumed = own ?? stated ?? windowByName(model) ?? COMMON_WINDOW
  // what a request was refused at is the truth, whoever says otherwise
  const size = refused ? Math.min(assumed, refused) : assumed
  return { size, working: own ? size : Math.min(size, WORKING_WINDOW) }
}
