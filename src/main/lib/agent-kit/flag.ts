/**
 * The switch of the API-agent kit (src/main/lib/agent-kit): the guard on every tool, plan mode with the plan card,
 * the owner's questions, Grep / MultiEdit / TodoWrite, the fuzzy Edit, retries, tool-call repair and the visible
 * step limit. On by default; `GORA_API_AGENT_KIT=0` (or off / false) or the stored setting `api_agent_kit` = "off"
 * brings back the plain loop of before (Read, Glob, Write, Edit, Bash; 24 steps; no guard beyond the access mode).
 * The environment wins over the stored setting.
 */
import { kv, type KvSqlite } from "../db/kv"

export const API_AGENT_KIT_KEY = "api_agent_kit"
/** Tool steps one turn may take when the kit is on, until the owner presses «Продолжить». */
export const DEFAULT_MAX_STEPS = 100
/** The plain loop's step cap (kit off). */
export const LEGACY_MAX_STEPS = 24

const OFF = new Set(["0", "off", "false", "no"])
const ON = new Set(["1", "on", "true", "yes"])

export function agentKitEnabled(sqlite?: KvSqlite): boolean {
  const env = process.env.GORA_API_AGENT_KIT?.trim().toLowerCase()
  if (env && OFF.has(env)) return false
  if (env && ON.has(env)) return true
  try {
    const stored = String(kv.get(API_AGENT_KIT_KEY, sqlite) ?? "").trim().toLowerCase()
    if (OFF.has(stored)) return false
  } catch { /* no profile open: the default */ }
  return true
}

/** The environment forces the switch (GORA_API_AGENT_KIT): the stored setting does not matter then, and the UI says so. */
export function agentKitEnvOverride(): "on" | "off" | null {
  const env = process.env.GORA_API_AGENT_KIT?.trim().toLowerCase()
  return env && OFF.has(env) ? "off" : env && ON.has(env) ? "on" : null
}

export function setAgentKitEnabled(on: boolean, sqlite?: KvSqlite): void {
  kv.set(API_AGENT_KIT_KEY, on ? "on" : "off", sqlite)
}

/** The step cap of a main-agent turn: GORA_API_AGENT_MAX_STEPS, else the default. */
export function agentMaxSteps(): number {
  const n = Number(process.env.GORA_API_AGENT_MAX_STEPS)
  return Number.isFinite(n) && n >= 2 ? Math.min(1000, Math.floor(n)) : DEFAULT_MAX_STEPS
}
