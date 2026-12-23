/**
 * Tool output kept out of stored transcripts. One `Read` of a big file used to put megabytes of text into
 * `sub_chats.messages`; every later read, parse and rewrite of the transcript then cost that much heap
 * (three out-of-memory crashes on 2026-11-21/22). On save a tool part whose `output` / `result` is over
 * `TOOL_OUTPUT_CAP_BYTES` keeps its head and tail plus a marker, `truncated: true` and `fullBytes`, and the
 * whole text goes to `<data>/tool-output/<subChatId>/<toolCallId>.txt` (`chats.getToolOutput` reads it back).
 *
 * The live turn is not touched: the engine already holds the full output and streams it to the viewer;
 * only what is persisted (and later re-sent to clients) is shortened.
 *
 * `scripts/compact-tool-outputs.mjs` carries a copy of the cutting rules for rows saved before this
 * (a test keeps the two identical).
 */
import { createHash } from "node:crypto"
import { chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { getRuntime } from "../runtime"
import { createLogger } from "./log"

const log = createLogger("tool-output-cap")

/** A field whose text is over this is cut. */
export const TOOL_OUTPUT_CAP_BYTES = 48 * 1024
export const TOOL_OUTPUT_HEAD_BYTES = 24 * 1024
export const TOOL_OUTPUT_TAIL_BYTES = 8 * 1024
const SECOND_PASS_HEAD_BYTES = 6 * 1024
const SECOND_PASS_TAIL_BYTES = 2 * 1024
/** A fallback marker keeps this much of the text. */
const MARKER_HEAD_CHARS = 2000
const FIELDS = ["output", "result"] as const

type AnyRecord = Record<string, unknown>

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isToolPart(part: unknown): part is AnyRecord & { type: string } {
  return isRecord(part) && typeof part.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool")
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8")

/** The first `bytes` UTF-8 bytes of `text`, never inside a character. */
function headOf(text: string, bytes: number): string {
  let out = text.length > bytes ? text.slice(0, bytes) : text
  if (utf8Bytes(out) <= bytes) return out
  const buffer = Buffer.from(out, "utf8")
  let end = bytes
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1
  out = buffer.subarray(0, end).toString("utf8")
  return out
}

/** The last `bytes` UTF-8 bytes of `text`, never inside a character. */
function tailOf(text: string, bytes: number): string {
  const out = text.length > bytes ? text.slice(text.length - bytes) : text
  if (utf8Bytes(out) <= bytes) return out
  const buffer = Buffer.from(out, "utf8")
  let start = buffer.length - bytes
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1
  return buffer.subarray(start).toString("utf8")
}

/** `head`, a marker line with the cut size, `tail`. */
export function cutText(text: string, headBytes = TOOL_OUTPUT_HEAD_BYTES, tailBytes = TOOL_OUTPUT_TAIL_BYTES): string {
  const total = utf8Bytes(text)
  if (total <= headBytes + tailBytes) return text
  const head = headOf(text, headBytes)
  const tail = tailOf(text, tailBytes)
  const dropped = Math.max(1, Math.round((total - utf8Bytes(head) - utf8Bytes(tail)) / 1024))
  // i18n-ignore: marker stored in the transcript (the model reads it too), same text for every UI language
  return `${head}\n… обрезано ${dropped} КБ …\n${tail}`
}

/** A cheap size estimate (no serialization): string bytes plus a little per node. Stops once over `limit`. */
function estimateBytes(value: unknown, limit: number): number {
  let total = 0
  const stack: unknown[] = [value]
  while (stack.length > 0 && total <= limit) {
    const current = stack.pop()
    if (typeof current === "string") total += utf8Bytes(current)
    else if (Array.isArray(current)) {
      total += 2 + current.length
      for (const item of current) stack.push(item)
    } else if (isRecord(current)) {
      for (const [key, item] of Object.entries(current)) {
        total += key.length + 4
        stack.push(item)
      }
    } else total += 8
  }
  return total
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return ""
  }
}

/** The value with every string leaf over `keepBytes` cut; the structure is kept (renderers read `output.content`, ...). */
function cutLeaves(value: unknown, leafLimit: number, headBytes: number, tailBytes: number): unknown {
  if (typeof value === "string") return value.length > leafLimit / 3 && utf8Bytes(value) > leafLimit ? cutText(value, headBytes, tailBytes) : value
  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    value.forEach((item, index) => {
      const next = cutLeaves(item, leafLimit, headBytes, tailBytes)
      if (next !== item) {
        out ??= value.slice()
        out[index] = next
      }
    })
    return out ?? value
  }
  if (isRecord(value)) {
    let out: AnyRecord | null = null
    for (const [key, item] of Object.entries(value)) {
      const next = cutLeaves(item, leafLimit, headBytes, tailBytes)
      if (next !== item) {
        out ??= { ...value }
        out[key] = next
      }
    }
    return out ?? value
  }
  return value
}

export interface CappedField {
  /** What to store. */
  value: unknown
  /** Bytes of the original text (a string as it is, anything else as JSON). */
  fullBytes: number
  /** The complete original text, for the spill file. */
  fullText: string
}

/** The shortened form of one `output` / `result` value; null when it is small enough (or empty). */
export function capToolValue(value: unknown, capBytes = TOOL_OUTPUT_CAP_BYTES): CappedField | null {
  if (value === undefined || value === null) return null
  if (typeof value === "string") {
    if (value.length <= capBytes / 3) return null
    const fullBytes = utf8Bytes(value)
    if (fullBytes <= capBytes) return null
    return { value: cutText(value), fullBytes, fullText: value }
  }
  if (estimateBytes(value, capBytes) <= capBytes) return null
  const fullText = jsonText(value)
  const fullBytes = utf8Bytes(fullText)
  if (fullBytes <= capBytes) return null
  let next = cutLeaves(value, TOOL_OUTPUT_HEAD_BYTES + TOOL_OUTPUT_TAIL_BYTES, TOOL_OUTPUT_HEAD_BYTES, TOOL_OUTPUT_TAIL_BYTES)
  if (utf8Bytes(jsonText(next)) > capBytes) next = cutLeaves(next, 8 * 1024, SECOND_PASS_HEAD_BYTES, SECOND_PASS_TAIL_BYTES)
  // Many medium leaves: the shape is lost, a marker (the one compact pages already use) keeps the start.
  if (utf8Bytes(jsonText(next)) > capBytes) next = { __goraTruncated: true, bytes: fullBytes, head: fullText.slice(0, MARKER_HEAD_CHARS) }
  return { value: next, fullBytes, fullText }
}

/** A file name from an id: letters, digits and `._-` only. */
export function safeToolFileName(id: string): string {
  const cleaned = id.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(0, 120)
  return cleaned || "tool"
}

function defaultRoot(): string {
  return join(getRuntime().host.paths.data, "tool-output")
}

export interface SpillOptions {
  /** Directory holding `<subChatId>/<file>`; default `<data>/tool-output`. */
  root?: string
}

/** Where the full text of a tool call is kept (the file may not exist). */
export function toolOutputPath(subChatId: string, file: string, options: SpillOptions = {}): string {
  return join(options.root ?? defaultRoot(), safeToolFileName(subChatId), safeToolFileName(file))
}

/** Write one spill file (mode 0600, directories 0700, created on the first use). */
export function writeToolOutputFile(subChatId: string, file: string, text: string, options: SpillOptions = {}): string {
  const path = toolOutputPath(subChatId, file, options)
  const dir = join(path, "..")
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  renameSync(temp, path)
  try {
    chmodSync(path, 0o600)
  } catch {
    /* best effort */
  }
  return path
}

/** The spilled text of a tool call; null when there is none. */
export function readToolOutputFile(subChatId: string, toolCallId: string, field: string = "output", options: SpillOptions = {}): string | null {
  const name = safeToolFileName(toolCallId)
  const candidates = field === "result" ? [`${name}.result.txt`, `${name}.txt`] : [`${name}.txt`, `${name}.result.txt`]
  for (const file of candidates) {
    try {
      return readFileSync(toolOutputPath(subChatId, file, options), "utf8")
    } catch {
      /* next */
    }
  }
  return null
}

export interface BoundedToolOutput {
  text: string
  /** Size of the whole file in bytes. */
  bytes: number
  /** The file is longer than `maxBytes`: `text` is its start. */
  truncated: boolean
}

/**
 * `readToolOutputFile` that never holds more than `maxBytes` of the file in memory (a spilled output can be hundreds
 * of megabytes and the server heap is shared by every client). Refuses symbolic links and anything but a regular file;
 * a character cut by the limit is dropped.
 */
export function readToolOutputBounded(
  subChatId: string,
  toolCallId: string,
  field: string = "output",
  maxBytes: number = 8 * 1024 * 1024,
  options: SpillOptions = {},
): BoundedToolOutput | null {
  const name = safeToolFileName(toolCallId)
  const candidates = field === "result" ? [`${name}.result.txt`, `${name}.txt`] : [`${name}.txt`, `${name}.result.txt`]
  for (const file of candidates) {
    let fd: number | null = null
    try {
      fd = openSync(toolOutputPath(subChatId, file, options), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
      const info = fstatSync(fd)
      if (!info.isFile()) continue
      const length = Math.min(info.size, maxBytes)
      const buffer = Buffer.alloc(length)
      let filled = 0
      while (filled < length) {
        const read = readSync(fd, buffer, filled, length - filled, filled)
        if (read === 0) break
        filled += read
      }
      let text = buffer.subarray(0, filled).toString("utf8")
      const truncated = info.size > length
      if (truncated && text.endsWith("\uFFFD")) text = text.slice(0, -1)
      return { text, bytes: info.size, truncated }
    } catch {
      /* next */
    } finally {
      if (fd !== null) closeSync(fd)
    }
  }
  return null
}

export interface CapPartOptions extends SpillOptions {
  /** Write the spill file; default writes under the data dir. Throwing is tolerated (the part is cut anyway). */
  spill?: (subChatId: string, file: string, text: string) => void
}

/**
 * The tool part with oversized `output` / `result` shortened and `truncated` / `fullBytes` set; the same part
 * back when nothing is over the cap or when it was already cut. The input is not modified.
 */
export function capToolPart<T>(part: T, subChatId: string, options: CapPartOptions = {}): T {
  if (!isToolPart(part) || part.truncated === true) return part
  let next: AnyRecord | null = null
  let fullBytes = 0
  const written = new Map<string, string>()
  const toolCallId = typeof part.toolCallId === "string" && part.toolCallId ? part.toolCallId : null
  for (const field of FIELDS) {
    const capped = capToolValue(part[field])
    if (!capped) continue
    next ??= { ...part }
    next[field] = capped.value
    fullBytes = Math.max(fullBytes, capped.fullBytes)
    // output and result usually carry the same text: one file.
    const same = typeof part[field] === "string" ? [...written.entries()].find(([text]) => text === part[field]) : undefined
    if (same) continue
    const base = toolCallId ? safeToolFileName(toolCallId) : `part-${createHash("sha1").update(capped.fullText.slice(0, 4096)).digest("hex").slice(0, 16)}`
    const file = written.size === 0 ? `${base}.txt` : `${base}.${field}.txt`
    try {
      if (options.spill) options.spill(subChatId, file, capped.fullText)
      else writeToolOutputFile(subChatId, file, capped.fullText, options)
      written.set(capped.fullText, file)
    } catch (error) {
      log.warn(`could not keep the full output of ${toolCallId ?? "a tool call"}: ${error instanceof Error ? error.message : error}`)
    }
  }
  if (!next) return part
  next.truncated = true
  next.fullBytes = fullBytes
  return next as T
}

/** Clients read `result` of these on its own; everywhere else it is only the fallback for a missing `output`. */
const RESULT_READ_ALONE = new Set(["tool-AskUserQuestion", "tool-Task"])

/**
 * The tool part without a `result` that repeats its `output`. A Claude turn records both, and a long chat is one row that every
 * message writes anew: half of a 104 MB transcript was this copy, and the disk work of saving it held the whole server.
 */
export function dropRepeatedResult<T>(part: T): T {
  if (!isToolPart(part) || RESULT_READ_ALONE.has(part.type)) return part
  const { result, ...rest } = part
  if (result === undefined || result === null || part.output === undefined || part.output === null) return part
  if (isRecord(result) && result.success === false) return part
  if (result !== part.output && (typeof result === "string" || typeof part.output === "string" || jsonText(result) !== jsonText(part.output))) return part
  return rest as T
}

/** The messages as they are stored: every oversized tool output shortened, no result kept twice; the same array when nothing changed. */
export function capToolOutputsInMessages(messages: readonly unknown[], subChatId: string, options: CapPartOptions = {}): unknown[] {
  let out: unknown[] | null = null
  messages.forEach((message, messageIndex) => {
    if (!isRecord(message) || !Array.isArray(message.parts)) return
    const source: unknown[] = message.parts
    let parts: unknown[] | null = null
    source.forEach((part, partIndex) => {
      const next = dropRepeatedResult(capToolPart(part, subChatId, options))
      if (next !== part) {
        parts ??= source.slice()
        parts[partIndex] = next
      }
    })
    if (parts) {
      out ??= messages.slice()
      out[messageIndex] = { ...message, parts }
    }
  })
  return out ?? (messages as unknown[])
}
