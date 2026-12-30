/**
 * Bounds on what one run may hold in the server's heap (the 2026-12 out-of-memory crash loop showed one chatty run
 * is enough to push a busy server over its limit). Three rules, all about the copy kept in memory; the complete data
 * stays where it already lives (`run_events` rows, the spill files of tool-output-cap.ts):
 *
 *  - the answer text a turn accumulates for its transcript stops growing at `ACCUMULATED_TEXT_CAP_BYTES`;
 *  - a tool output kept in memory for the transcript is cut like a stored one (head, tail, spill file) as soon as it
 *    arrives, not when the turn ends;
 *  - one persisted event is at most `EVENT_PAYLOAD_CAP_BYTES` (an oversized tool output is cut in the stored copy;
 *    the viewers that are attached still get it whole), and a run that writes more than `maxRunEventBytes()` in
 *    total is stopped by the registry.
 */
import { getSqlite, isDatabaseOpen } from "../db"
import { redactMessagesForSubChat } from "../secrets/transcript"
import { capToolPart, capToolValue, isToolPart, type CapPartOptions } from "../tool-output-cap"

/** Text and reasoning a turn keeps for its transcript. The longest real answers are well under 1 MB. */
export const ACCUMULATED_TEXT_CAP_BYTES = 8 * 1024 * 1024
/** One persisted `run_events` payload; a tool output over this is cut in the stored copy. */
export const EVENT_PAYLOAD_CAP_BYTES = 512 * 1024
/** Lines of a child process's stderr kept for error messages, and the longest kept line. */
export const STDERR_KEEP_LINES = 300
export const STDERR_LINE_MAX_CHARS = 8 * 1024

/** `GORA_RUN_MAX_EVENT_BYTES` (a positive number) or 192 MB: the most a single run may persist (the largest seen is 30 MB). */
export function maxRunEventBytes(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.GORA_RUN_MAX_EVENT_BYTES)
  return Number.isFinite(value) && value > 0 ? value : 192 * 1024 * 1024
}

// i18n-ignore: marker stored in the transcript, same text for every UI language
export const ACCUMULATED_TEXT_MARKER = "\n\n… (ответ слишком длинный: дальше он сохранён только в журнале запуска) …"

/** Running size of the text a turn has accumulated. */
export interface TextBudget { bytes: number; capped: boolean }
export const createTextBudget = (): TextBudget => ({ bytes: 0, capped: false })

/**
 * What of `delta` may be appended: the delta itself, a marker once (the turn crossed the cap), or "" afterwards.
 * Sizes are counted in UTF-16 units times two at most, which is enough for a memory bound.
 */
export function takeText(budget: TextBudget, delta: string, cap = ACCUMULATED_TEXT_CAP_BYTES): string {
  if (budget.capped) return ""
  if (budget.bytes + delta.length * 2 <= cap) { budget.bytes += delta.length * 2; return delta }
  budget.capped = true
  const room = Math.max(0, Math.floor((cap - budget.bytes) / 2))
  budget.bytes = cap
  return `${delta.slice(0, room)}${ACCUMULATED_TEXT_MARKER}`
}

/**
 * The tool part with vault values masked. It has to happen before the cut: the later save redacts the message, but never
 * rewrites the spill file of a part already cut, and cannot recognise a value the cut split in two.
 */
function redactedToolPart(part: unknown, subChatId: string): unknown {
  if (!isToolPart(part) || !isDatabaseOpen()) return part
  return redactMessagesForSubChat(getSqlite(), subChatId, [part])[0]
}

/** The tool part at `index` of `parts` cut for memory (and spilled to disk); a no-op for a small or already cut one. */
export function capAccumulatedToolPart(parts: any[], index: number, subChatId: string, options?: CapPartOptions): void {
  const part = parts[index]
  if (index < 0 || !part) return
  try {
    const clean = redactedToolPart(part, subChatId)
    const capped = capToolPart(clean, subChatId, options)
    if (capped !== clean) parts[index] = capped
  } catch { /* the full part stays; the save path cuts it again */ }
}

/** Keep the newest `max` entries (a ring made of an array: the lists are short). */
export function pushBoundedLine(lines: string[], line: string, max = STDERR_KEEP_LINES, maxChars = STDERR_LINE_MAX_CHARS): void {
  lines.push(line.length > maxChars ? `${line.slice(0, maxChars)}…` : line)
  if (lines.length > max) lines.splice(0, lines.length - max)
}

/**
 * The JSON text to persist for a chunk. A tool output over `EVENT_PAYLOAD_CAP_BYTES` is cut in the stored copy
 * (measured without serialising it first, and carrying the usual "cut" marker text); every other chunk is stored as it is.
 */
export function persistedEventPayload(chunk: { type: string }): string {
  if (chunk.type === "tool-output-available" && "output" in chunk) {
    const capped = capToolValue((chunk as { output?: unknown }).output, EVENT_PAYLOAD_CAP_BYTES)
    // Only `output` changes (it carries the cut marker itself): a client validates chunks, so no new keys are added.
    if (capped) return JSON.stringify({ ...chunk, output: capped.value })
  }
  return JSON.stringify(chunk)
}
