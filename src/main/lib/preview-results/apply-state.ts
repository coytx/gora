/**
 * What auto-apply remembers (hub_runtime): which projects keep «Принять в сайт» by hand, since when finished work is
 * taken by itself, which merge brought each chat's work in (for «Отменить»), and why an addition did not work.
 * Nothing here imports the result feed, so the feed and the worker can both read it.
 */
import { getJson, setJson } from "../db/kv"
import type { ApplyErrorView } from "../../../shared/preview-results"

const CONFIG_KEY = "results.autoApply"
const APPLIED_KEY = "results.applied"
const ERRORS_KEY = "results.applyErrors"
const MAX_RECORDS = 500

export interface AutoApplyConfig {
  /** Projects that keep «Принять в сайт» by hand. */
  off: string[]
  /** Work finished before this (ms) is never taken by itself. */
  since: number
}

export interface AppliedRecord {
  chatId: string
  projectId: string
  /** The merge commit that brought the work in. */
  commit: string
  at: number
  auto: boolean
  /** Chats whose work came in with this one (the earlier tasks of a chain). */
  included: string[]
  undoneAt?: number
}

export interface ApplyErrorRecord extends ApplyErrorView {
  /** The state of the chat's work the error was for: a new state is tried again. */
  fingerprint: string
  /** When this same error (code and state of the work) first showed: retries rewrite `at`, not this. */
  firstAt?: number
  /** The project's main agent was woken about it (once). */
  mainWoken?: boolean
  /** Gora's own attempts that failed on this state of the work (bounds the retries). */
  tries?: number
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []
}

/** The switch per project and the start time; the first read stores the start time (work before it stays by hand). */
export function readAutoApply(now = Date.now()): AutoApplyConfig {
  const raw = getJson<Partial<AutoApplyConfig>>(CONFIG_KEY)
  if (raw && typeof raw.since === "number") return { off: ids(raw.off), since: raw.since }
  const fresh: AutoApplyConfig = { off: ids(raw?.off), since: now }
  setJson(CONFIG_KEY, fresh)
  return fresh
}

export function autoApplyOn(projectId: string): boolean {
  try {
    return !readAutoApply().off.includes(projectId)
  } catch {
    return false
  }
}

export function setAutoApply(projectId: string, on: boolean): boolean {
  const config = readAutoApply()
  const off = new Set(config.off)
  if (on) off.delete(projectId)
  else off.add(projectId)
  setJson(CONFIG_KEY, { ...config, off: [...off] })
  return on
}

function readMap<T>(key: string): Record<string, T> {
  return getJson<Record<string, T>>(key) ?? {}
}

function writeMap<T extends { at: number }>(key: string, map: Record<string, T>): void {
  const entries = Object.entries(map)
  setJson(key, entries.length > MAX_RECORDS ? Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_RECORDS)) : map)
}

export function appliedFor(chatId: string): AppliedRecord | null {
  return readMap<AppliedRecord>(APPLIED_KEY)[chatId] ?? null
}

export function saveApplied(record: AppliedRecord): void {
  const map = readMap<AppliedRecord>(APPLIED_KEY)
  map[record.chatId] = record
  writeMap(APPLIED_KEY, map)
}

export function errorRecordFor(chatId: string): ApplyErrorRecord | null {
  return readMap<ApplyErrorRecord>(ERRORS_KEY)[chatId] ?? null
}

export function applyErrorFor(chatId: string): ApplyErrorView | null {
  const error = errorRecordFor(chatId)
  if (!error) return null
  const { fingerprint: _fingerprint, ...view } = error
  return view
}

export function setApplyError(chatId: string, error: ApplyErrorRecord | null): void {
  const map = readMap<ApplyErrorRecord>(ERRORS_KEY)
  if (error) map[chatId] = error
  else delete map[chatId]
  writeMap(ERRORS_KEY, map)
}

const TOLD_KEY = "results.told"
/** A line about the same work and of the same kind is not repeated sooner than this, even when the work changed a little. */
const TELL_AGAIN_MS = 12 * 60 * 60_000
const REPEATED_KINDS = new Set(["wait", "made-up", "unfinished"])

/**
 * Whether a line for the project's main chat is new (and remembers it). The error records cannot answer that: they are cleaned and
 * rewritten for their own reasons, and a cleaned one made the same line appear every half hour. `key` is `<kind>:<chat>:<state>`.
 */
export function firstTelling(key: string, now = Date.now()): boolean {
  const map = readMap<{ at: number; key: string }>(TOLD_KEY)
  const [kind = "", chat = ""] = key.split(":")
  const slot = REPEATED_KINDS.has(kind) ? `${kind}:${chat}` : key
  const told = map[slot]
  if (told && (told.key === key || now - told.at < TELL_AGAIN_MS)) return false
  map[slot] = { at: now, key }
  writeMap(TOLD_KEY, map)
  return true
}

const AUTO_SHOTS_KEY = "results.autoShots"

/** Automatic «Было/Стало» pictures on (the default). Agents' own screenshots are not automatic and never depend on it. */
export function autoShotsOn(): boolean {
  try {
    return getJson<{ on?: boolean }>(AUTO_SHOTS_KEY)?.on !== false
  } catch {
    return true
  }
}

export function writeAutoShots(on: boolean): boolean {
  setJson(AUTO_SHOTS_KEY, { on })
  return on
}
