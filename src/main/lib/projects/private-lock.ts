/**
 * The code lock of the private projects. The owner sets a 4-6 digit code once; a device that has not entered it (or
 * whose unlock ran out after 15 idle minutes) is a locked owner: the server hides every private project from it, in
 * lists, ids, paths and events, exactly as it does for an agent (see `viewerOf`). Agents and tasks that run inside a
 * private project are not owner devices and are not touched by the lock.
 *
 * Only a slow salted hash of the code (scrypt) is stored, in the profile's key/value store, never the code. Wrong
 * attempts are counted for the whole server (so a second device does not give a second chance) and lock the code out
 * for a growing time. Unlocks live in memory: a restart locks every device again.
 */
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import { getJson, setJson, set as kvSet, type KvSqlite } from "../db/kv"
import type { CallerIdentity } from "../trpc"

export const PRIVATE_PIN_KEY = "projects.privatePin"
export const PRIVATE_PIN_STATE_KEY = "projects.privatePin.attempts"
export const PIN_PATTERN = /^\d{4,6}$/
/** A device stays unlocked this long after its last activity. */
export const UNLOCK_IDLE_MS = 15 * 60_000
/** Free attempts before the lockout starts; each further miss doubles the wait (30 s, 1 min, 2 min ... 15 min). */
export const FREE_ATTEMPTS = 3
const BASE_LOCKOUT_MS = 30_000
const MAX_LOCKOUT_MS = 15 * 60_000
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 } as const

interface StoredPin { v: 1; salt: string; hash: string; N: number; r: number; p: number }
interface AttemptState { fails: number; lockedUntil: number }

const hashPin = (pin: string, salt: Buffer, params: { N: number; r: number; p: number } = SCRYPT): Buffer =>
  scryptSync(pin, salt, SCRYPT.keylen, { N: params.N, r: params.r, p: params.p })

// ---- who a lock applies to -------------------------------------------------------------------------------

/** The key of the device behind an owner call; null for callers the lock does not apply to (agents, internal jobs). */
export function lockKeyOf(identity: CallerIdentity): string | null {
  if (identity.kind === "local-renderer") return "local"
  if (identity.kind === "device") return `device:${identity.deviceId}`
  return null
}

const unlocks = new Map<string, number>()
let configured: { at: number; value: boolean } | null = null
const CONFIG_CACHE_MS = 1_500

export function invalidateLockCache(): void { configured = null }

export function isPinConfigured(sqlite?: KvSqlite): boolean {
  const now = Date.now()
  if (!sqlite && configured && now - configured.at < CONFIG_CACHE_MS) return configured.value
  let value = false
  try { value = getJson<StoredPin>(PRIVATE_PIN_KEY, sqlite)?.hash !== undefined } catch { value = false }
  if (!sqlite) configured = { at: now, value }
  return value
}

/** Whether the owner device behind `identity` has to enter the code before it may see a private project. */
export function isIdentityLocked(identity: CallerIdentity, now = Date.now()): boolean {
  const key = lockKeyOf(identity)
  if (!key || !isPinConfigured()) return false
  const until = unlocks.get(key)
  if (until === undefined) return true
  if (until <= now) { unlocks.delete(key); return true }
  return false
}

export function unlockedUntil(identity: CallerIdentity, now = Date.now()): number | null {
  const key = lockKeyOf(identity)
  const until = key ? unlocks.get(key) : undefined
  return until !== undefined && until > now ? until : null
}

/** Unlocks the device; a pin that was never set leaves nothing to unlock. */
export function grantUnlock(identity: CallerIdentity, now = Date.now()): number | null {
  const key = lockKeyOf(identity)
  if (!key) return null
  const until = now + UNLOCK_IDLE_MS
  unlocks.set(key, until)
  return until
}

/** User activity on an unlocked device: the idle time starts over. Returns the new expiry, or null when it is locked. */
export function touchUnlock(identity: CallerIdentity, now = Date.now()): number | null {
  const key = lockKeyOf(identity)
  if (!key) return null
  const until = unlocks.get(key)
  if (until === undefined || until <= now) { unlocks.delete(key); return null }
  return grantUnlock(identity, now)
}

export function revokeUnlock(identity: CallerIdentity): void {
  const key = lockKeyOf(identity)
  if (key) unlocks.delete(key)
}

export function revokeAllUnlocks(): void { unlocks.clear() }

// ---- the code and the attempts -----------------------------------------------------------------------------

export function setPin(pin: string, sqlite?: KvSqlite): void {
  if (!PIN_PATTERN.test(pin)) throw new Error("The code is 4 to 6 digits")
  const salt = randomBytes(16)
  const stored: StoredPin = { v: 1, salt: salt.toString("base64"), hash: hashPin(pin, salt).toString("base64"), N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }
  setJson(PRIVATE_PIN_KEY, stored, sqlite)
  setJson(PRIVATE_PIN_STATE_KEY, { fails: 0, lockedUntil: 0 } satisfies AttemptState, sqlite)
  invalidateLockCache()
}

/** Forgotten code: removes it (and the attempts). Nothing is unlocked by this: with no code, nothing is locked. */
export function clearPin(sqlite?: KvSqlite): void {
  kvSet(PRIVATE_PIN_KEY, null, sqlite)
  kvSet(PRIVATE_PIN_STATE_KEY, null, sqlite)
  revokeAllUnlocks()
  invalidateLockCache()
}

const readState = (sqlite?: KvSqlite): AttemptState => {
  const state = getJson<Partial<AttemptState>>(PRIVATE_PIN_STATE_KEY, sqlite)
  return { fails: Math.max(0, Number(state?.fails) || 0), lockedUntil: Number(state?.lockedUntil) || 0 }
}

export function lockoutMs(fails: number): number {
  if (fails < FREE_ATTEMPTS) return 0
  return Math.min(MAX_LOCKOUT_MS, BASE_LOCKOUT_MS * 2 ** (fails - FREE_ATTEMPTS))
}

/** Seconds until the next attempt is allowed (0: now). */
export function retryAfterSec(sqlite?: KvSqlite, now = Date.now()): number {
  return Math.max(0, Math.ceil((readState(sqlite).lockedUntil - now) / 1000))
}

export type PinCheck =
  | { ok: true }
  | { ok: false; reason: "not-set" }
  | { ok: false; reason: "wrong"; attemptsLeft: number; retryAfterSec: number }
  | { ok: false; reason: "locked-out"; retryAfterSec: number }

/** Checks a code. A wrong one counts; during a lockout the code is not even compared. */
export function verifyPin(pin: string, sqlite?: KvSqlite, now = Date.now()): PinCheck {
  const stored = getJson<StoredPin>(PRIVATE_PIN_KEY, sqlite)
  if (!stored?.hash || !stored.salt) return { ok: false, reason: "not-set" }
  const state = readState(sqlite)
  if (state.lockedUntil > now) return { ok: false, reason: "locked-out", retryAfterSec: Math.ceil((state.lockedUntil - now) / 1000) }
  let match = false
  if (PIN_PATTERN.test(pin)) {
    try {
      const expected = Buffer.from(stored.hash, "base64")
      const actual = hashPin(pin, Buffer.from(stored.salt, "base64"), stored)
      match = expected.length === actual.length && timingSafeEqual(expected, actual)
    } catch { match = false }
  }
  if (match) {
    setJson(PRIVATE_PIN_STATE_KEY, { fails: 0, lockedUntil: 0 } satisfies AttemptState, sqlite)
    return { ok: true }
  }
  const fails = state.fails + 1
  const wait = lockoutMs(fails)
  setJson(PRIVATE_PIN_STATE_KEY, { fails, lockedUntil: wait ? now + wait : 0 } satisfies AttemptState, sqlite)
  return { ok: false, reason: "wrong", attemptsLeft: Math.max(0, FREE_ATTEMPTS - fails), retryAfterSec: Math.ceil(wait / 1000) }
}
