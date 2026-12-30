import { describe, expect, it } from "vitest"
import { mergeOwnerBodies, OwnerMessageQueue, type OwnerQueueBody } from "../owner-queue"

interface Body extends OwnerQueueBody { tag?: string }
const body = (id: string, prompt: string, extra: Partial<Body["input"]> = {}): Body => ({ clientMessageId: id, input: { subChatId: "sub", prompt, ...extra } })

/** A sub-chat whose active run ends when `end()` is called. */
function harness() {
  let active = true
  const waiters: Array<() => void> = []
  const queue = new OwnerMessageQueue<Body>({
    isActive: () => active,
    waitIdle: (_sub, wake) => Promise.race([new Promise<void>((resolve) => waiters.push(resolve)), wake]),
    isAgent: (sent) => sent.clientMessageId.startsWith("agent:"),
  })
  const starts: Body[] = []
  const start = async (merged: Body) => {
    starts.push(merged)
    active = true // the started turn is active again
    return { runId: `run-${starts.length}`, status: "running" }
  }
  return {
    queue, starts, start,
    end: () => { active = false; waiters.splice(0).forEach((resolve) => resolve()) },
    idle: () => { active = false },
  }
}

describe("owner message queue", () => {
  it("does not hold a message while nothing is running or waiting", () => {
    const h = harness()
    h.idle()
    expect(h.queue.shouldHold("sub")).toBe(false)
  })

  it("holds a message behind the turn in flight and starts it when the turn ends, not before", async () => {
    const h = harness()
    expect(h.queue.shouldHold("sub")).toBe(true)
    const result = h.queue.submit(body("a", "first"), h.start)
    await Promise.resolve()
    expect(h.starts).toHaveLength(0)
    expect(h.queue.list("sub").map((entry) => entry.preview)).toEqual(["first"])
    h.end()
    await expect(result).resolves.toMatchObject({ runId: "run-1" })
    expect(h.starts[0]!.input.prompt).toBe("first")
    expect(h.queue.list("sub")).toEqual([])
  })

  it("several messages that wait become one turn, in the order sent; every sender follows the same run", async () => {
    const h = harness()
    const first = h.queue.submit(body("a", "one"), h.start)
    const second = h.queue.submit(body("b", "two", { images: ["img"] }), h.start)
    const third = h.queue.submit(body("c", "three", { files: ["f"] }), h.start)
    expect(h.queue.list("sub")).toHaveLength(3)
    h.end()
    const [r1, r2, r3] = await Promise.all([first, second, third])
    expect(h.starts).toHaveLength(1)
    expect(h.starts[0]!.input.prompt).toBe("one\n\ntwo\n\nthree")
    expect(h.starts[0]!.input.images).toEqual(["img"])
    expect(h.starts[0]!.input.files).toEqual(["f"])
    expect(h.starts[0]!.clientMessageId).toBe("a")
    expect(r1).toEqual({ runId: "run-1", status: "running" })
    expect(r2).toMatchObject({ runId: "run-1", deduplicated: true })
    expect(r3).toMatchObject({ runId: "run-1", deduplicated: true })
  })

  it("a message sent while the merged turn is starting waits for that turn too", async () => {
    const h = harness()
    const first = h.queue.submit(body("a", "one"), h.start)
    h.end()
    await first
    const next = h.queue.submit(body("b", "later"), h.start)
    await Promise.resolve()
    expect(h.starts).toHaveLength(1)
    h.end()
    await expect(next).resolves.toMatchObject({ runId: "run-2" })
    expect(h.starts[1]!.input.prompt).toBe("later")
  })

  it("«send now» starts the waiting messages at once, while the turn is still running", async () => {
    const h = harness()
    const result = h.queue.submit(body("a", "now please"), h.start)
    await Promise.resolve()
    expect(h.queue.sendNow("sub")).toBe(1)
    await expect(result).resolves.toMatchObject({ runId: "run-1" })
    expect(h.starts[0]!.input.prompt).toBe("now please")
  })

  it("send now with nothing waiting does nothing", () => {
    expect(harness().queue.sendNow("sub")).toBe(0)
  })

  it("a retry of a message that already waits joins it instead of queueing twice", async () => {
    const h = harness()
    const first = h.queue.submit(body("a", "once"), h.start)
    const retry = h.queue.submit(body("a", "once"), h.start)
    expect(h.queue.list("sub")).toHaveLength(1)
    h.end()
    const [r1, r2] = await Promise.all([first, retry])
    expect(h.starts).toHaveLength(1)
    expect(r1).toMatchObject({ runId: "run-1" })
    expect(r2).toMatchObject({ runId: "run-1" })
  })

  it("a failed start rejects everyone who waited and the next message is held normally again", async () => {
    const h = harness()
    const failing = async () => { throw new Error("engine unavailable") }
    const one = h.queue.submit(body("a", "x"), failing)
    const two = h.queue.submit(body("b", "y"), failing)
    h.end()
    await expect(one).rejects.toThrow("engine unavailable")
    await expect(two).rejects.toThrow("engine unavailable")
    h.idle()
    expect(h.queue.shouldHold("sub")).toBe(false)
  })

  it("an agent's message never shares the owner's turn, and each turn starts with its own sender's start", async () => {
    const h = harness()
    const byAgent: Body[] = []
    const owner = h.queue.submit(body("a", "one"), h.start)
    const agent = h.queue.submit(body("agent:x", "robot"), (merged) => { byAgent.push(merged); return h.start(merged) })
    const later = h.queue.submit(body("b", "two"), h.start)
    h.end()
    await Promise.all([owner, later])
    expect(h.starts.map((sent) => sent.input.prompt)).toEqual(["one\n\ntwo"])
    expect(byAgent).toEqual([])
    h.end()
    await expect(agent).resolves.toMatchObject({ runId: "run-2" })
    expect(byAgent.map((sent) => [sent.clientMessageId, sent.input.prompt])).toEqual([["agent:x", "robot"]])
  })

  it("a retry of a message that went into a queued turn gets that turn, not a second one", async () => {
    const h = harness()
    const first = h.queue.submit(body("a", "one"), h.start)
    const second = h.queue.submit(body("b", "two"), h.start)
    h.end()
    await Promise.all([first, second])
    await expect(h.queue.sentWith("sub", "b")).resolves.toMatchObject({ runId: "run-1", deduplicated: true })
    await expect(h.queue.sentWith("sub", "a")).resolves.toMatchObject({ runId: "run-1", deduplicated: true })
    expect(h.queue.sentWith("sub", "new")).toBeUndefined()
    expect(h.starts).toHaveLength(1)
  })

  it("merging one message returns it unchanged", () => {
    const only = body("a", "just me")
    expect(mergeOwnerBodies([only])).toBe(only)
  })
})
