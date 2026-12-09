/**
 * The «агент» badge of the model picker. It says only what was measured:
 *  - «только чат» when the capability probe found that the model neither calls tools nor writes calls the loop can read;
 *  - «агент» / «ограниченный агент» from the pass rate of the live suite (real tasks run on this model), once at least
 *    MIN_TASKS tasks have been scored;
 *  - nothing when the model has not been measured. A model is never called an agent on a guess.
 * The suite runner (night run on the server) records its result with `recordSuiteResult`.
 */
import { kv, type KvSqlite } from "../db/kv"
import { cachedProfile } from "./profile"

export interface SuiteResult {
  v: 1
  passed: number
  total: number
  /** When the run finished (ms). */
  at: number
  /** The suite's own name and version, so a result of an old suite is not shown as of the new one. */
  suite: string
  /** The server the run was made against and the window it reported: a result does not carry over to another server or a model file swapped behind the same id. */
  baseUrl?: string
  contextSize?: number | null
}

/** The suite names a result may carry: the harness's own, with a version. */
export const SUITE_NAME = /^live-v\d+$/

export type AgentBadgeKind = "agent" | "limited" | "chat-only"
export interface AgentBadge { kind: AgentBadgeKind; /** 0..1 of the live suite; absent for «только чат». */ passRate?: number; passed?: number; total?: number; at?: number }

/** Tasks that must be scored before a pass rate counts. */
export const MIN_TASKS = 10
/** At or above this pass rate a model is an «агент»; below it a «ограниченный агент». */
export const AGENT_PASS_RATE = 0.8
/** A result older than this is not shown (the model, the server or the loop may have changed since). */
export const RESULT_MAX_AGE_MS = 30 * 24 * 3_600_000

const keyOf = (providerId: string, model: string) => `apiagent:suite:${providerId}:${model}`

export function recordSuiteResult(providerId: string, model: string, result: { passed: number; total: number; suite: string; at?: number; baseUrl?: string }, sqlite?: KvSqlite): SuiteResult {
  if (!SUITE_NAME.test(result.suite)) throw new Error(`Unknown suite name: ${result.suite}`)
  const total = Math.max(0, Math.floor(result.total))
  const passed = Math.min(total, Math.max(0, Math.floor(result.passed)))
  const at = result.at ?? Date.now()
  const known = result.baseUrl ? cachedProfile(providerId, model, result.baseUrl, at, sqlite) : null
  const stored: SuiteResult = { v: 1, passed, total, at, suite: result.suite, ...(result.baseUrl ? { baseUrl: result.baseUrl, contextSize: known?.contextSize ?? null } : {}) }
  kv.setJson(keyOf(providerId, model), stored, sqlite)
  return stored
}

export function suiteResult(providerId: string, model: string, sqlite?: KvSqlite): SuiteResult | null {
  try { return kv.getJson<SuiteResult>(keyOf(providerId, model), sqlite) } catch { return null }
}

/** The badge of one model, or null when nothing was measured. */
export function agentBadge(input: { providerId: string; model: string; baseUrl: string; now?: number; sqlite?: KvSqlite }): AgentBadge | null {
  const now = input.now ?? Date.now()
  const profile = cachedProfile(input.providerId, input.model, input.baseUrl, now, input.sqlite)
  if (profile?.toolMode === "none") return { kind: "chat-only" }
  const result = suiteResult(input.providerId, input.model, input.sqlite)
  if (!result || result.v !== 1 || result.total < MIN_TASKS || now - result.at > RESULT_MAX_AGE_MS) return null
  // Measured on another server, or the window changed since (another model file behind the same id): not this model's result.
  if (result.baseUrl && result.baseUrl !== input.baseUrl) return null
  if (result.contextSize && profile?.contextSize && result.contextSize !== profile.contextSize) return null
  const passRate = result.passed / result.total
  return { kind: passRate >= AGENT_PASS_RATE ? "agent" : "limited", passRate, passed: result.passed, total: result.total, at: result.at }
}
