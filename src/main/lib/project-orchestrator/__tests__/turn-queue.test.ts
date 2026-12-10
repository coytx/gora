import { describe, expect, it } from "vitest"
import { waitForTurnEnd } from "../turn-queue"

describe("a message waits for the turn that is already running", () => {
  it("is free at once when nothing runs", async () => {
    expect(await waitForTurnEnd({ isStreaming: async () => false, cancelled: () => false })).toBe("free")
  })

  it("waits while the other turn streams, then goes on", async () => {
    let looks = 0
    let ticks = 0
    const result = await waitForTurnEnd({ isStreaming: async () => ++looks < 4, cancelled: () => false, tick: () => { ticks += 1 }, pollMs: 2 })
    expect(result).toBe("free")
    expect(looks).toBe(4)
    expect(ticks).toBe(3)
  })

  it("stops waiting when the task is cancelled", async () => {
    let cancelled = false
    setTimeout(() => { cancelled = true }, 15)
    expect(await waitForTurnEnd({ isStreaming: async () => true, cancelled: () => cancelled, pollMs: 2 })).toBe("cancelled")
  })

  it("gives up after the longest wait", async () => {
    const started = Date.now()
    expect(await waitForTurnEnd({ isStreaming: async () => true, cancelled: () => false, pollMs: 2, maxMs: 20 })).toBe("timeout")
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
