/**
 * Pages and parts of a stored transcript: small rows are parsed (parsed-transcript-cache.ts), rows above the cap
 * are read natively one at a time (transcript-slice.ts).
 */
import type Database from "better-sqlite3"
import { parsedTranscriptCache } from "../parsed-transcript-cache"
import {
  ColdReadGate,
  PageMemo,
  SLICE_PARSE_CAP_BYTES,
  TranscriptUnreadableError,
  bytePageNative,
  compactPageNative,
  countMessages,
  fieldSliceNative,
  fieldSliceParsed,
  plainPageNative,
  readTranscriptHead,
  toolPartNative,
} from "../transcript-slice"
import {
  DEFAULT_COMPACT_PAGE_BYTES,
  SLICE_DEFAULT_CHARS,
  bytePage,
  capToolPart,
  compactPage,
  compactPagePrecompacted,
  precompactMessages,
  precompactedWeight,
  type PrecompactedMessage,
} from "../transcript-compact"
import type { PageQuery, PartAnswer, PartQuery, TranscriptPage } from "./store"

/** Rows above this size are read natively; `GORA_TRANSCRIPT_PARSE_CAP_BYTES` moves it (tests, tuning). */
const hugeRowBytes = (): number => {
  const raw = Number(process.env.GORA_TRANSCRIPT_PARSE_CAP_BYTES)
  return Number.isFinite(raw) && raw >= 0 && process.env.GORA_TRANSCRIPT_PARSE_CAP_BYTES !== undefined ? raw : SLICE_PARSE_CAP_BYTES
}
const coldReadGate = new ColdReadGate({ maxQueue: 24, maxWaitMs: 12_000 })
/**
 * Rows of a few giant messages: the row is parsed ONCE per revision, every message compacted (normal and tight) and the small result
 * kept, so any later page (older pages, other windows, a burst of requests) is assembled from it without touching the row.
 */
const giantMemo = new Map<string, { items: PrecompactedMessage[]; weight: number }>()
let giantWeight = 0
const GIANT_MEMO_ENTRY_BYTES = 24 * 1024 * 1024
const GIANT_MEMO_TOTAL_BYTES = 64 * 1024 * 1024
function giantCompactPage(sqlite: Database.Database, id: string, head: { revision: number; bytes: number }, input: { before?: number; limit: number; maxBytes?: number }): TranscriptPage | null {
  const key = `${id}\0${head.revision}\0${head.bytes}`
  const known = giantMemo.get(key)
  let items: PrecompactedMessage[]
  if (known) { giantMemo.delete(key); giantMemo.set(key, known); items = known.items }
  else {
    const transcript = parsedTranscriptCache.read(sqlite, id)
    if (!transcript) return null
    items = precompactMessages(transcript.messages)
    const weight = precompactedWeight(items)
    if (weight <= GIANT_MEMO_ENTRY_BYTES) {
      giantMemo.set(key, { items, weight })
      giantWeight += weight
      while (giantWeight > GIANT_MEMO_TOTAL_BYTES && giantMemo.size > 1) {
        const oldest = giantMemo.keys().next().value as string
        giantWeight -= giantMemo.get(oldest)!.weight
        giantMemo.delete(oldest)
      }
    }
  }
  return { ...compactPagePrecompacted(items, input), revision: head.revision }
}
/** A huge row whose messages average more than this is read by the parser (SQLite would hand over the whole row message by message). */
const GIANT_MESSAGE_AVERAGE_BYTES = 1_500_000
const pageMemo = new PageMemo()
const estimatePageBytes = (messages: unknown[]): number => { try { return JSON.stringify(messages).length } catch { return 0 } }

/** One native read through the gate (`TranscriptBusyError` for a full queue or a long wait). A row SQLite cannot read
 * (`TranscriptUnreadableError`) is left to the caller, who falls back to the parser. */
function hugeRead<T>(key: string, task: () => T): Promise<T> {
  return coldReadGate.run(key, task)
}

export async function readPage(sqlite: Database.Database, id: string, query: PageQuery): Promise<TranscriptPage | null> {
  const head = readTranscriptHead(sqlite, id)
  if (!head) return null
  // The page from the parsed transcript (the cache keeps rows up to 32 MB, a bigger one is parsed and dropped).
  const parsedPage = (): TranscriptPage | null => {
    const transcript = parsedTranscriptCache.read(sqlite, id)
    if (!transcript) return null
    const all = transcript.messages
    if (query.compact) {
      const page = compactPage(all, { before: query.before, limit: query.limit, maxBytes: query.maxBytes ?? DEFAULT_COMPACT_PAGE_BYTES })
      return { ...page, revision: transcript.revision }
    }
    if (query.maxBytes !== undefined) {
      // Whole messages, newest first, up to about `maxBytes` (the desktop opens a huge chat this way).
      return { ...bytePage(all, { before: query.before, limit: query.limit, maxBytes: query.maxBytes }), revision: transcript.revision } as TranscriptPage
    }
    const total = all.length
    const end = Math.min(query.before ?? total, total)
    const start = Math.max(0, end - query.limit)
    return { messages: all.slice(start, end), start, total, hasMore: start > 0, nextBefore: start, revision: transcript.revision }
  }
  if (head.bytes <= hugeRowBytes()) return parsedPage()
  // A huge row (> 32 MB) is not parsed into the heap on the request thread's whim: one read at a time through the gate, SQLite
  // streams the requested window (transcript-slice.ts), and a compact page is remembered per revision. Rows made of a few giant
  // messages (the window IS the row) gain nothing from SQLite and take the parser inside the same gate.
  const keyOf = (h: { revision: number; bytes: number }) => `page\0${id}\0${h.revision}\0${h.bytes}\0${query.before ?? ""}\0${query.limit}\0${query.compact ? 1 : 0}\0${query.maxBytes ?? ""}`
  const memo = pageMemo.get<TranscriptPage>(keyOf(head))
  if (memo !== undefined) return memo
  try {
    return await hugeRead<TranscriptPage | null>(keyOf(head), () => {
      // Re-read inside the turn: the row may have changed while this request waited.
      const now = readTranscriptHead(sqlite, id)
      if (!now) return null
      const count = countMessages(sqlite, id, now)
      const giantMessages = count > 0 && now.bytes / count > GIANT_MESSAGE_AVERAGE_BYTES
      const page: TranscriptPage | null = giantMessages && query.compact
        ? giantCompactPage(sqlite, id, now, { before: query.before, limit: query.limit, maxBytes: query.maxBytes })
        : giantMessages
        ? parsedPage()
        : query.compact
          ? { ...compactPageNative(sqlite, id, now, { before: query.before, limit: query.limit, maxBytes: query.maxBytes }), revision: now.revision }
          : query.maxBytes !== undefined
            ? { ...bytePageNative(sqlite, id, now, { before: query.before, limit: query.limit, maxBytes: query.maxBytes }), revision: now.revision }
            : { ...plainPageNative(sqlite, id, now, { before: query.before, limit: query.limit }), revision: now.revision }
      if (page && query.compact) pageMemo.set(keyOf(now), page, estimatePageBytes(page.messages))
      return page
    })
  } catch (error) {
    if (!(error instanceof TranscriptUnreadableError)) throw error
    // SQLite could not read the row as JSON: the parser treats it as before.
    return parsedPage()
  }
}

export async function readPart(sqlite: Database.Database, id: string, query: PartQuery): Promise<PartAnswer | null> {
  const head = readTranscriptHead(sqlite, id)
  if (!head) return null
  const slice = query.field !== undefined || query.offset !== undefined || query.length !== undefined
  const field = query.field ?? "part"
  const offset = query.offset ?? 0
  const length = query.length ?? SLICE_DEFAULT_CHARS
  const readNative = () => {
    const now = readTranscriptHead(sqlite, id)
    if (!now) return null
    if (!slice) return toolPartNative(sqlite, id, query.messageIndex, query.partIndex!) ?? null
    const found = fieldSliceNative(sqlite, id, { messageIndex: query.messageIndex, partIndex: query.partIndex, field, offset, length })
    return found ? { field, ...found, revision: now.revision } : null
  }
  const readParsed = () => {
    const transcript = parsedTranscriptCache.read(sqlite, id)
    if (!transcript) return null
    const message = transcript.messages[query.messageIndex] as { parts?: unknown } | undefined
    if (!slice) {
      const part = Array.isArray(message?.parts) ? message.parts[query.partIndex!] : undefined
      if (part === undefined || part === null) return null
      return capToolPart(part)
    }
    const found = fieldSliceParsed(message, { partIndex: query.partIndex, field, offset, length })
    return found ? { field, ...found, revision: transcript.revision } : null
  }
  if (head.bytes <= hugeRowBytes()) return readParsed()
  try {
    return await hugeRead(`part\0${id}\0${head.revision}\0${query.messageIndex}\0${query.partIndex ?? ""}\0${field}\0${slice ? `${offset}:${length}` : "cap"}`, readNative)
  } catch (error) {
    if (!(error instanceof TranscriptUnreadableError)) throw error
    return readParsed()
  }
}
