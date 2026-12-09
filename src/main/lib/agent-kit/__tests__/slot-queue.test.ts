import { beforeEach, describe, expect, it } from "vitest"
import { resetSlotGatesForTests, slotGate, withSlotQueue } from "../slot-queue"

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
/** A fetch whose response bodies the test closes by hand. */
function gated() {
  const open: Array<{ finish(): void; started: number }> = []
  const fetcher: any = async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
    open.push({ started: Date.now(), finish: () => { controller.enqueue(new TextEncoder().encode("x")); controller.close() } })
    return new Response(body)
  }
  return { fetcher, open }
}

describe("single-slot queue", () => {
  beforeEach(() => resetSlotGatesForTests())

  it("the second request waits until the first one's body is read to the end, and hears who is ahead", async () => {
    const g = gated()
    const events: string[] = []
    const fetcher = withSlotQueue(g.fetcher, { key: "s", slots: 1, onWait: (ahead) => events.push(`wait ${ahead}`), onStart: () => events.push("start") })
    const first = await fetcher("u")
    const secondPending = fetcher("u")
    const thirdPending = fetcher("u")
    await tick()
    expect(g.open).toHaveLength(1)
    expect(events).toEqual(["wait 1", "wait 2"])
    expect(slotGate("s", 1).waiting).toBe(2)
    g.open[0]!.finish()
    await first.text()
    const second = await secondPending
    expect(events).toContain("start")
    expect(g.open).toHaveLength(2)
    expect(slotGate("s", 1).waiting).toBe(1)
    g.open[1]!.finish()
    await second.text()
    const third = await thirdPending
    g.open[2]!.finish()
    expect(await third.text()).toBe("x")
    expect(slotGate("s", 1).busy).toBe(0)
  })

  it("a request that is stopped while it waits leaves the line; one whose body is cancelled frees the slot", async () => {
    const g = gated()
    const fetcher = withSlotQueue(g.fetcher, { key: "s2", slots: 1 })
    const first = await fetcher("u")
    const stop = new AbortController()
    const waiting = fetcher("u", { signal: stop.signal } as any)
    await tick()
    stop.abort()
    await expect(waiting).rejects.toBeTruthy()
    expect(slotGate("s2", 1).waiting).toBe(0)
    const next = fetcher("u")
    await first.body!.cancel()
    await next
    expect(g.open).toHaveLength(2)
  })

  it("a fetch that fails frees the slot; a server with unknown slots is not queued; two slots run two requests", async () => {
    const failing = withSlotQueue((async () => { throw new TypeError("down") }) as any, { key: "s3", slots: 1 })
    await expect(failing("u")).rejects.toThrow("down")
    expect(slotGate("s3", 1).busy).toBe(0)
    const plain = gated()
    expect(withSlotQueue(plain.fetcher, { key: "s4", slots: null })).toBe(plain.fetcher)
    const two = gated()
    const fetcher = withSlotQueue(two.fetcher, { key: "s5", slots: 2 })
    await fetcher("u"); await fetcher("u")
    expect(two.open).toHaveLength(2)
  })
})
