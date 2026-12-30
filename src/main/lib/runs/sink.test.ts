import { describe, expect, it, vi } from "vitest"
import { createRedactor, type Redactor } from "../../../shared/secrets/redact"
import { createRunSink } from "./sink"
import type { UIMessageChunk } from "../claude/types"

describe("RunSink reentrant viewer delivery", () => {
  it("seals before close flush delivery so a viewer cannot admit a late delta or timer", () => {
    const durable: UIMessageChunk[] = []
    const delivered: UIMessageChunk[] = []
    const timers = new Map<number, () => void>()
    let timerId = 0
    let lateAccepted: boolean | undefined
    const sink = createRunSink({
      persist: chunk => durable.push(chunk),
      deliver: (_seq, chunk) => {
        delivered.push(chunk)
        if (chunk.type === "reasoning-delta" && chunk.id === "A") {
          lateAccepted = sink.emit({ type: "reasoning-delta", id: "C", delta: "late" })
        }
      },
      setTimer: callback => { timers.set(++timerId, callback); return timerId },
      clearTimer: id => { timers.delete(id as number) },
    })
    expect(sink.emit({ type: "reasoning-delta", id: "A", delta: "first" })).toBe(true)
    sink.close({ type: "finish" })
    expect(lateAccepted).toBe(false)
    expect(timers.size).toBe(0)
    for (const callback of [...timers.values()]) callback()
    expect(durable).toEqual([{ type: "reasoning-delta", id: "A", delta: "first" }, { type: "finish" }])
    expect(delivered).toEqual(durable)
    expect(sink.lastSeq).toBe(2)
  })

  it("preserves an accepted nested delta while a new stream flushes its predecessor", () => {
    const durable: UIMessageChunk[] = []
    const delivered: UIMessageChunk[] = []
    let nestedAccepted: boolean | undefined
    const sink = createRunSink({
      persist: chunk => durable.push(chunk),
      deliver: (_seq, chunk) => {
        delivered.push(chunk)
        if (chunk.type === "reasoning-delta" && chunk.id === "A") {
          nestedAccepted = sink.emit({ type: "reasoning-delta", id: "C", delta: "nested" })
        }
      },
      setTimer: () => "fixture", clearTimer: () => {},
    })
    sink.emit({ type: "reasoning-delta", id: "A", delta: "first" })
    expect(sink.emit({ type: "reasoning-delta", id: "B", delta: "second" })).toBe(true)
    sink.flush()
    sink.close({ type: "finish" })
    expect(nestedAccepted).toBe(true)
    expect(durable).toEqual([
      { type: "reasoning-delta", id: "A", delta: "first" },
      { type: "reasoning-delta", id: "B", delta: "second" },
      { type: "reasoning-delta", id: "C", delta: "nested" },
      { type: "finish" },
    ])
    expect(delivered).toEqual(durable)
    expect(sink.lastSeq).toBe(4)
  })

  it("drains nested viewer emissions iteratively in FIFO order without recursive fan-out", () => {
    let persisted = 0
    let depth = 0
    let maximumDepth = 0
    const delivered: number[] = []
    const sink = createRunSink({
      persist: () => ++persisted,
      deliver: seq => {
        depth += 1
        maximumDepth = Math.max(maximumDepth, depth)
        try {
          delivered.push(seq)
          if (seq < 4096) expect(sink.emit({ type: "start-step" })).toBe(true)
        } finally { depth -= 1 }
      },
    })
    sink.emit({ type: "start" })
    sink.close()
    expect(maximumDepth).toBe(1)
    expect(delivered).toEqual(Array.from({ length: 4096 }, (_, index) => index + 1))
    expect(persisted).toBe(4096)
    expect(sink.lastSeq).toBe(4096)
  })
})

describe("RunSink persistence failure containment", () => {
  it.each(["timer", "new event", "new delta stream", "byte limit", "close"])(
    "seals the sink on a failed %s flush without delivering or throwing from its owner callback",
    (boundary) => {
      let timer: (() => void) | undefined
      const persist = vi.fn(() => { throw new Error("fixture persistence error") })
      const deliver = vi.fn()
      const failed = vi.fn()
      const clearTimer = vi.fn()
      const sink = createRunSink({
        persist, deliver, onPersistenceError: failed,
        maxBufferBytes: boundary === "byte limit" ? 1 : 100,
        setTimer: callback => { timer = callback; return "timer" }, clearTimer,
      })
      expect(() => sink.emit({ type: "reasoning-delta", id: "first", delta: "x" })).not.toThrow()
      expect(() => {
        if (boundary === "timer") timer!()
        if (boundary === "new event") expect(sink.emit({ type: "text-end", id: "first" })).toBe(false)
        if (boundary === "new delta stream") expect(sink.emit({ type: "text-delta", id: "second", delta: "y" })).toBe(false)
        if (boundary === "close") sink.close({ type: "finish" })
      }).not.toThrow()
      expect(sink.closed).toBe(true)
      expect(sink.lastSeq).toBe(0)
      expect(failed).toHaveBeenCalledOnce()
      expect(persist).toHaveBeenCalledOnce()
      expect(deliver).not.toHaveBeenCalled()
      expect(sink.emit({ type: "finish" })).toBe(false)
      sink.flush()
      sink.close({ type: "finish" })
      expect(persist).toHaveBeenCalledOnce()
      expect(failed).toHaveBeenCalledOnce()
    },
  )

  it("preserves synchronous persistence errors for standalone probes without a failure owner", () => {
    const sink = createRunSink({ persist: () => { throw new Error("probe failed") }, deliver: vi.fn() })
    expect(() => sink.emit({ type: "start" })).toThrow("probe failed")
    expect(sink.closed).toBe(true)
    expect(sink.lastSeq).toBe(0)
  })
})

describe("RunSink first piece of the answer", () => {
  const make = (redactor?: () => Redactor) => {
    const durable: UIMessageChunk[] = []
    const delivered: UIMessageChunk[] = []
    const timers: Array<() => void> = []
    const sink = createRunSink({
      persist: chunk => durable.push(chunk),
      deliver: (_seq, chunk) => { expect(durable).toContain(chunk); delivered.push(chunk) },
      setTimer: callback => { timers.push(callback); return timers.length },
      clearTimer: () => {},
      ...(redactor ? { redactor } : {}),
    })
    return { sink, durable, delivered }
  }
  const text = (delta: string): UIMessageChunk => ({ type: "text-delta", id: "t", delta })

  it("is delivered at once; the pieces after it are merged as before", () => {
    const { sink, delivered } = make()
    sink.emit({ type: "reasoning-delta", id: "r", delta: "thinking" })
    expect(delivered).toEqual([])
    sink.emit({ type: "text-start", id: "t" })
    sink.emit(text(""))
    sink.emit(text("Looking"))
    expect(delivered.at(-1)).toEqual(text("Looking"))
    const count = delivered.length
    for (const piece of [" into", " it", "."]) sink.emit(text(piece))
    expect(delivered).toHaveLength(count)
    sink.emit({ type: "text-end", id: "t" })
    sink.emit(text("more"))
    expect(delivered.slice(count)).toEqual([text(" into it."), { type: "text-end", id: "t" }])
  })

  it("still holds back what could be the start of a secret", () => {
    const secret = createRedactor([{ name: "token", value: "sk-fixture-0123456789" }])
    const { sink, delivered } = make(() => secret)
    sink.emit(text("the key is sk-fixture-01234"))
    expect(JSON.stringify(delivered)).not.toContain("sk-fixture")
    sink.emit(text("56789 and that is all"))
    sink.close()
    expect(JSON.stringify(delivered)).not.toContain("sk-fixture")
  })
})
