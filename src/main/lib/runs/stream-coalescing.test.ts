import { describe, expect, it } from "vitest"
import type { UIMessageChunk } from "../claude/types"
import { createReplayCompactor, REPLAY_MAX_MERGED_BYTES } from "./replay"
import { createRunSink } from "./sink"
import { approximateSize, slowCallLine } from "../trpc/timing"
import { startEventLoopDelayLog } from "../../../server/event-loop-delay"

function makeSink() {
  const durable: UIMessageChunk[] = []
  const sink = createRunSink({
    persist: (chunk) => durable.push(chunk),
    deliver: () => {},
    setTimer: () => "t",
    clearTimer: () => {},
  })
  return { sink, durable }
}

describe("run sink: fewer stored events", () => {
  it("merges tool-input-delta chunks of one tool call into one event", () => {
    const { sink, durable } = makeSink()
    sink.emit({ type: "tool-input-start", toolCallId: "a", toolName: "Bash" } as UIMessageChunk)
    for (const piece of ["{\"co", "mmand\":", "\"ls\"}"]) {
      sink.emit({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: piece } as UIMessageChunk)
    }
    sink.emit({ type: "tool-input-start", toolCallId: "b", toolName: "Bash" } as UIMessageChunk)
    sink.flush()
    expect(durable.filter((c) => c.type === "tool-input-delta")).toEqual([
      { type: "tool-input-delta", toolCallId: "a", inputTextDelta: "{\"command\":\"ls\"}" },
    ])
  })

  it("does not merge tool-input-delta chunks of different tool calls", () => {
    const { sink, durable } = makeSink()
    sink.emit({ type: "tool-input-delta", toolCallId: "a", inputTextDelta: "1" } as UIMessageChunk)
    sink.emit({ type: "tool-input-delta", toolCallId: "b", inputTextDelta: "2" } as UIMessageChunk)
    sink.flush()
    expect(durable).toHaveLength(2)
  })

  it("drops a message-metadata chunk equal to the previous one, keeps a changed one, forgets on start", () => {
    const { sink, durable } = makeSink()
    const meta = (n: number) => ({ type: "message-metadata", messageMetadata: { n } }) as UIMessageChunk
    sink.emit({ type: "start" })
    sink.emit(meta(1))
    sink.emit({ type: "reasoning-delta", id: "t", delta: "a" })
    sink.emit(meta(1))
    sink.emit({ type: "reasoning-delta", id: "t", delta: "b" })
    sink.emit(meta(2))
    sink.emit({ type: "start" })
    sink.emit(meta(2))
    sink.flush()
    expect(durable.filter((c) => c.type === "message-metadata")).toHaveLength(3)
    // the identical metadata between the two deltas no longer splits them
    expect(durable.filter((c) => c.type === "reasoning-delta")).toEqual([{ type: "reasoning-delta", id: "t", delta: "ab" }])
  })
})

describe("replay compactor", () => {
  const row = (seq: number, chunk: UIMessageChunk) => ({ seq, type: chunk.type, payload: JSON.stringify(chunk) })

  it("turns thousands of rows of a chatty run into a handful of events, keeping the last seq", () => {
    const out: Array<[number, UIMessageChunk]> = []
    const compactor = createReplayCompactor((seq, chunk) => out.push([seq, chunk]))
    let seq = 0
    compactor.push(row(++seq, { type: "start" }))
    for (let i = 0; i < 3000; i++) {
      compactor.push(row(++seq, { type: "message-metadata", messageMetadata: { usage: 1 } } as UIMessageChunk))
      compactor.push(row(++seq, { type: "text-delta", id: "t", delta: "x" }))
    }
    compactor.push(row(++seq, { type: "text-end", id: "t" }))
    compactor.flush()
    expect(out.length).toBeLessThan(10)
    expect(out[out.length - 1]![0]).toBe(seq)
    const text = out.map(([, c]) => c).filter((c) => c.type === "text-delta") as Array<{ delta: string }>
    expect(text.map((c) => c.delta).join("")).toBe("x".repeat(3000))
  })

  it("never merges across another chunk type and bounds a merged delta", () => {
    const out: UIMessageChunk[] = []
    const compactor = createReplayCompactor((_seq, chunk) => out.push(chunk))
    compactor.push(row(1, { type: "text-delta", id: "a", delta: "1" }))
    compactor.push(row(2, { type: "text-end", id: "a" }))
    compactor.push(row(3, { type: "text-delta", id: "a", delta: "2" }))
    const big = "y".repeat(REPLAY_MAX_MERGED_BYTES)
    compactor.push(row(4, { type: "text-delta", id: "a", delta: big }))
    compactor.push(row(5, { type: "text-delta", id: "a", delta: "z" }))
    compactor.flush()
    expect(out.map((c) => c.type)).toEqual(["text-delta", "text-end", "text-delta", "text-delta"])
  })
})

describe("timing", () => {
  it("logs only calls of 100 ms or more, with path, duration and size but no payload", () => {
    expect(slowCallLine({ path: "chats.get", type: "query", durationMs: 99, ok: true, data: "x" })).toBeNull()
    const line = slowCallLine({ path: "chats.get", type: "query", durationMs: 412.6, ok: true, data: { secret: "s".repeat(2_000_000) } })!
    expect(line).toBe("[perf] slow query chats.get 413ms ~2.0MB")
    expect(line).not.toContain("secret")
    expect(slowCallLine({ path: "x.y", type: "mutation", durationMs: 150, ok: false })).toContain("error")
  })

  it("sizes a huge result with a bounded walk", () => {
    const wide = Array.from({ length: 200_000 }, () => ({ a: 1 }))
    expect(approximateSize(wide).truncated).toBe(true)
  })
})

describe("event loop delay log", () => {
  it("is silent while the loop is free and speaks once it was blocked", async () => {
    const lines: string[] = []
    const stop = startEventLoopDelayLog({ intervalMs: 150, maxThresholdMs: 100, p99ThresholdMs: 10_000, log: (l) => lines.push(l) })
    await new Promise((r) => setTimeout(r, 200))
    expect(lines).toEqual([])
    const end = Date.now() + 250
    while (Date.now() < end) { /* hold the loop */ }
    await new Promise((r) => setTimeout(r, 200))
    stop()
    expect(lines.length).toBeGreaterThan(0)
    expect(lines[0]).toMatch(/^\[perf\] event loop delay over/)
  })
})
