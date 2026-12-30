/**
 * Run event sink (server-runtime slice S11, plan §5.3).
 *
 * The engine of a durable run emits UIMessageChunks here instead of into a
 * tRPC observable. Every chunk is persisted as a `run_events` row with
 * `seq = ++last_seq` BEFORE it is fanned out to the attached viewers, so a
 * viewer that reconnects with its last applied `seq` can be replayed exactly
 * what it missed.
 *
 * Coalescing keeps `run_events` bounded for long, chatty runs: consecutive
 * `text-delta` / `reasoning-delta` chunks for the same stream id, and
 * `tool-input-delta` chunks for the same tool call, are merged into one chunk
 * and flushed every `flushIntervalMs` (default 250 ms), when the merged delta
 * reaches `maxBufferBytes` (default 4 KB), before any other chunk, and when
 * the run ends. The run's first piece of answer text is not held: it is what
 * the owner is waiting to see (one event more per run). A `message-metadata`
 * chunk equal to the previous one of the same message says nothing new and is
 * dropped (some engines attach the same metadata to every delta, which would
 * otherwise flush each delta on its own). A protocol `finish` chunk is never
 * persisted here: the registry writes it as the terminal event after the transcript
 * and the run status are saved (see registry.ts), so the engine's finish chunk
 * (with its message metadata) is kept aside for that purpose.
 *
 * The sink is pure: persistence and fan-out are callbacks, which is what the
 * registry supplies and what tests replace.
 */
import type { UIMessageChunk } from "../claude/types"
import { createPrivateToolResultRedactor } from "./private-tool-results"
import type { Redactor, StreamRedactor } from "../../../shared/secrets/redact"

export const DEFAULT_FLUSH_INTERVAL_MS = 250
export const DEFAULT_MAX_BUFFER_BYTES = 4096

type DeltaChunk = Extract<UIMessageChunk, { type: "text-delta" | "reasoning-delta" | "tool-input-delta" }>

export interface RunSink {
  /**
   * Emit a chunk. Returns false once the sink is closed (the run finished);
   * engines treat that like a closed observer and stop streaming.
   */
  emit(chunk: UIMessageChunk): boolean
  /** Persist and fan out any coalesced delta still buffered. */
  flush(): void
  /**
   * Flush, write `terminal` (the registry's finish event) as the last event
   * and stop accepting chunks. Idempotent.
   */
  close(terminal?: UIMessageChunk): void
  /** Sequence number of the newest persisted event (0 before the first). */
  readonly lastSeq: number
  /** The engine's protocol `finish` chunk, if it emitted one (never persisted by the sink). */
  readonly pendingFinish: UIMessageChunk | null
  readonly closed: boolean
}

export interface RunSinkOptions {
  /**
   * Persist one event and return its sequence number. Runs synchronously
   * (better-sqlite3) before `deliver` so the row exists when a viewer sees it.
   */
  persist(chunk: UIMessageChunk): number
  /** Fan out a persisted event to the attached viewers. */
  deliver(seq: number, chunk: UIMessageChunk): void
  /** Seal the sink on an append failure and notify its owner to abort the
   * engine. With no owner callback, preserve synchronous error propagation. */
  onPersistenceError?(error: unknown): void
  /**
   * Vault redactor of this run, asked on every chunk (it changes when a secret is added or removed).
   * Deltas go through a per-stream hold-back redactor, so a value split across chunks is still caught.
   */
  redactor?: () => Redactor
  flushIntervalMs?: number
  maxBufferBytes?: number
  /** Injectable timer for tests. Defaults to setTimeout/clearTimeout. */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export function isDeltaChunk(chunk: UIMessageChunk): chunk is DeltaChunk {
  return chunk.type === "text-delta" || chunk.type === "reasoning-delta" || chunk.type === "tool-input-delta"
}

const deltaText = (chunk: DeltaChunk): string =>
  chunk.type === "tool-input-delta" ? chunk.inputTextDelta : chunk.delta

/**
 * `next` appended to `previous` when both are deltas of the same stream (same
 * type and stream id / tool call id); null when they are not.
 */
export function mergeDeltaChunks(previous: UIMessageChunk, next: UIMessageChunk): DeltaChunk | null {
  if (previous.type === "tool-input-delta") {
    return next.type === "tool-input-delta" && next.toolCallId === previous.toolCallId
      ? { ...previous, inputTextDelta: previous.inputTextDelta + next.inputTextDelta }
      : null
  }
  if (
    (previous.type === "text-delta" || previous.type === "reasoning-delta") &&
    next.type === previous.type &&
    next.id === previous.id
  ) {
    return { ...previous, delta: previous.delta + next.delta }
  }
  return null
}

export function createRunSink(options: RunSinkOptions): RunSink {
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout))

  const redactPrivate = createPrivateToolResultRedactor()
  let secretRedactor: Redactor | null = null
  const secretStreams = new Map<string, { stream: StreamRedactor; template: DeltaChunk }>()
  const streamKey = (c: DeltaChunk) => `${c.type}:${c.type === "tool-input-delta" ? c.toolCallId : c.id}`
  const withText = (c: DeltaChunk, text: string): DeltaChunk =>
    c.type === "tool-input-delta" ? { ...c, inputTextDelta: text } : { ...c, delta: text }
  let buffer: DeltaChunk | null = null
  let bufferBytes = 0
  let timer: unknown = null
  let lastSeq = 0
  let pendingFinish: UIMessageChunk | null = null
  /** JSON of the newest `message-metadata` of the current message (null after `start`). */
  let lastMetadata: string | null = null
  let closed = false
  /** Whether answer text has left the buffer: the first piece goes at once. */
  let textSent = false
  let persistenceFailed = false
  let mutationDepth = 0
  let delivering = false
  type Delivery = { seq: number; chunk: UIMessageChunk; next: Delivery | null }
  let deliveryHead: Delivery | null = null
  let deliveryTail: Delivery | null = null

  // Complete buffer/timer/admission changes before calling viewers. A viewer
  // may synchronously cancel a provider whose abort handler emits another
  // event. Queue that fan-out until every viewer has received its predecessor.
  const drainDeliveries = () => {
    if (delivering || mutationDepth !== 0) return
    delivering = true
    try {
      while (deliveryHead) {
        const delivery = deliveryHead
        deliveryHead = delivery.next
        if (!deliveryHead) deliveryTail = null
        options.deliver(delivery.seq, delivery.chunk)
      }
    } finally { delivering = false }
  }

  const mutate = <T>(operation: () => T): T => {
    mutationDepth += 1
    try { return operation() }
    finally {
      mutationDepth -= 1
      drainDeliveries()
    }
  }

  const clearFlushTimer = () => {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }

  const write = (chunk: UIMessageChunk): boolean => {
    let seq: number
    try {
      seq = options.persist(chunk)
    } catch (error) {
      closed = true
      persistenceFailed = true
      clearFlushTimer()
      buffer = null
      bufferBytes = 0
      if (!options.onPersistenceError) throw error
      options.onPersistenceError(error)
      return false
    }
    lastSeq = seq
    const delivery: Delivery = { seq, chunk, next: null }
    if (deliveryTail) deliveryTail.next = delivery
    else deliveryHead = delivery
    deliveryTail = delivery
    return true
  }

  const flush = () => {
    clearFlushTimer()
    if (!buffer) return
    const chunk = buffer
    buffer = null
    bufferBytes = 0
    write(chunk)
  }

  /** Buffer a delta chunk exactly as `emit` does for engine deltas. */
  const bufferDelta = (chunk: DeltaChunk): boolean => {
    const merged = buffer ? mergeDeltaChunks(buffer, chunk) : null
    if (merged) {
      buffer = merged
    } else {
      flush()
      if (closed) return false
      buffer = { ...chunk }
      bufferBytes = 0
    }
    bufferBytes += Buffer.byteLength(deltaText(chunk), "utf8")
    const firstText = !textSent && chunk.type === "text-delta" && chunk.delta !== ""
    if (firstText) textSent = true
    if (firstText || bufferBytes >= maxBufferBytes) {
      flush()
    } else if (timer === null) {
      timer = setTimer(() => {
        mutate(() => {
          timer = null
          flush()
        })
      }, flushIntervalMs)
    }
    return !closed
  }

  /** Emit the held-back tail of every open delta stream. Returns false if the sink closed meanwhile. */
  const drainSecretTails = (): boolean => {
    if (secretStreams.size === 0) return true
    const entries = [...secretStreams.values()]
    secretStreams.clear()
    for (const { stream, template } of entries) {
      const tail = stream.flush()
      if (!tail) continue
      if (closed) return false
      if (!bufferDelta(withText(template, tail))) return false
    }
    return true
  }

  return {
    get lastSeq() {
      return lastSeq
    },
    get pendingFinish() {
      return pendingFinish
    },
    get closed() {
      return closed
    },

    emit: (chunk) => mutate(() => {
      if (closed) return false
      chunk = redactPrivate(chunk)
      const current = options.redactor?.() ?? null
      if (current !== secretRedactor) {
        // The vault changed: release what the old matcher held back, then start fresh.
        if (!drainSecretTails()) return false
        secretRedactor = current && current.size > 0 ? current : null
      }
      if (secretRedactor) {
        if (isDeltaChunk(chunk)) {
          const key = streamKey(chunk)
          let entry = secretStreams.get(key)
          if (!entry) {
            entry = { stream: secretRedactor.stream(), template: chunk }
            secretStreams.set(key, entry)
          }
          const text = entry.stream.push(deltaText(chunk))
          if (!text) return true
          chunk = withText(chunk, text)
        } else {
          if (!drainSecretTails()) return false
          chunk = secretRedactor.redactDeep(chunk)
        }
      }
      if (chunk.type === "finish") {
        // Terminal event: written by the registry after the transcript save.
        pendingFinish = chunk
        return true
      }
      if (chunk.type === "message-metadata") {
        const metadata = JSON.stringify(chunk.messageMetadata)
        if (metadata === lastMetadata) return true
        lastMetadata = metadata
      } else if (chunk.type === "start") {
        lastMetadata = null
      }
      if (isDeltaChunk(chunk)) return bufferDelta(chunk)
      flush()
      return !closed && write(chunk)
    }),

    flush: () => mutate(flush),

    close: (terminal) => mutate(() => {
      if (closed) return
      // Held-back secret-redactor tails are written first; deliveries stay queued until this mutation ends.
      drainSecretTails()
      if (closed) return
      // Admission closes before flush or terminal delivery can call viewers.
      closed = true
      flush()
      if (persistenceFailed) return
      if (terminal) write(terminal)
    }),
  }
}
