/**
 * What a model API key may use. The key itself is an agent token (`./agent-tokens.ts`: hashed, shown once,
 * revocable) with the single scope `models:use`, which opens no procedure; its models, daily limit and today's
 * counter live in `hub_runtime` under `model_api.key.<token id>`. A token without that entry can use no model.
 */
import { kv, type KvSqlite } from "../main/lib/db/kv"

export const MODEL_API_SCOPE = "models:use"
export const MODEL_API_MAX_DAILY = 100_000

export interface ModelApiLimits {
  /** Exact `<provider>/<model>` ids; nothing else runs under this key. */
  models: string[]
  /** Requests a day (UTC). */
  dailyLimit: number
}
interface Stored extends ModelApiLimits { day: string; used: number }

const keyOf = (tokenId: string) => `model_api.key.${tokenId}`
const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10)

function read(tokenId: string, sqlite?: KvSqlite): Stored | null {
  const value = kv.getJson<Partial<Stored>>(keyOf(tokenId), sqlite)
  if (!value || !Array.isArray(value.models) || !Number.isInteger(value.dailyLimit)) return null
  return {
    models: value.models.filter((id): id is string => typeof id === "string"),
    dailyLimit: value.dailyLimit!,
    day: typeof value.day === "string" ? value.day : "",
    used: Number.isInteger(value.used) ? value.used! : 0,
  }
}

/** The key's limits and how much of today's is used; null = not a model key. */
export function readModelKey(tokenId: string, sqlite?: KvSqlite, now = Date.now()): (ModelApiLimits & { usedToday: number }) | null {
  const stored = read(tokenId, sqlite)
  return stored && { models: stored.models, dailyLimit: stored.dailyLimit, usedToday: stored.day === dayOf(now) ? stored.used : 0 }
}

/** Sets the limits; today's counter is kept, so a change never hands out a fresh day. */
export function writeModelKey(tokenId: string, limits: ModelApiLimits, sqlite?: KvSqlite): void {
  const current = read(tokenId, sqlite)
  kv.setJson(keyOf(tokenId), { ...limits, models: [...new Set(limits.models)], day: current?.day ?? "", used: current?.used ?? 0 } satisfies Stored, sqlite)
}

/** Counts one request; false = today's limit is spent. One process owns the profile, so read + write needs no lock. */
export function takeModelRequest(tokenId: string, sqlite?: KvSqlite, now = Date.now()): boolean {
  const stored = read(tokenId, sqlite)
  if (!stored) return false
  const day = dayOf(now)
  const used = stored.day === day ? stored.used : 0
  if (used >= stored.dailyLimit) return false
  kv.setJson(keyOf(tokenId), { ...stored, day, used: used + 1 } satisfies Stored, sqlite)
  return true
}

export interface ModelApiSlotLimits {
  /** Answers at once, over all keys: each is a process of its own. */
  running: number
  /** Requests that wait for their turn; one more is refused as busy. */
  waiting: number
}
const SLOTS_KEY = "model_api.slots"
const DEFAULT_SLOTS: ModelApiSlotLimits = { running: 8, waiting: 80 }
const MAX_SLOTS: ModelApiSlotLimits = { running: 64, waiting: 1_000 }

/** How many requests run and wait: the row `model_api.slots` in `hub_runtime`; a missing or odd number takes the default. */
export function readModelApiSlots(sqlite?: KvSqlite): ModelApiSlotLimits {
  const stored = kv.getJson<Partial<ModelApiSlotLimits>>(SLOTS_KEY, sqlite)
  const pick = (name: keyof ModelApiSlotLimits) => {
    const value = stored?.[name]
    return Number.isInteger(value) && value! >= 1 ? Math.min(value!, MAX_SLOTS[name]) : DEFAULT_SLOTS[name]
  }
  return { running: pick("running"), waiting: pick("waiting") }
}
