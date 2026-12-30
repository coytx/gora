import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createParentWake, hubHelperNotice, parentWakePrompt, type ParentWakeDeps, type WakeTurn } from "../parent-wake"

type Run = { id: string; status: string; errorText?: string | null; done: Promise<Run>; end(status: string, errorText?: string): void }

function world() {
  const stored = new Map<string, string | null>()
  const runs = new Map<string, Run>()
  const turns: WakeTurn[] = []
  const state = { active: null as string | null, draining: false, mayWake: true, busyOnce: false, handles: true, stopping: false }
  const run = (id: string, status = "running"): Run => {
    let resolve!: (run: Run) => void
    const item: Run = { id, status, errorText: null, done: new Promise((r) => { resolve = r }), end(next, errorText) { item.status = next; item.errorText = errorText ?? null; resolve(item) } }
    if (status !== "running") resolve(item)
    runs.set(id, item)
    return item
  }
  const deps: ParentWakeDeps = {
    store: {
      setJson: (key, value) => { stored.set(key, JSON.stringify(value)) },
      remove: (key) => { stored.delete(key) },
      listPrefix: (prefix) => [...stored].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    },
    registry: () => ({
      get: (id: string) => runs.get(id) ?? null,
      whenFinished: (id: string) => runs.get(id)!.done,
      activeForSubChat: () => (state.active && runs.get(state.active)?.status === "running" ? runs.get(state.active)! : null),
    }) as never,
    handles: () => state.handles,
    mayWake: () => state.mayWake,
    lastText: (id) => `answer of ${id}`,
    draining: () => state.draining,
    stopping: () => state.stopping,
    start: async (turn) => { if (state.busyOnce) { state.busyOnce = false; return "busy" } turns.push(turn); return "started" },
    gatherMs: 1_000, retryMs: 5_000, startedAt: 0,
  }
  return { stored, runs, turns, state, run, wake: createParentWake(deps), deps }
}
const child = (id: string) => ({ id, chatId: "chat", subChatId: "sub", description: `part ${id}` })

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe("a helper that ends after the turn that started it", () => {
  it("gives the chat one turn for all that ended close together and counts the ones still at work", async () => {
    const w = world()
    const [a, b] = [w.run("a"), w.run("b"), w.run("c")]
    for (const id of ["a", "b", "c"]) w.wake.follow(child(id))
    a!.end("completed")
    await pass(400)
    b!.end("failed", "no disk space")
    await pass(1_000)
    expect(w.turns).toHaveLength(1)
    expect(w.turns[0]!.prompt).toContain('"part a" (a) finished. Its closing words: answer of a')
    expect(w.turns[0]!.prompt).toContain('"part b" (b) FAILED: no disk space')
    expect(w.turns[0]!.prompt).toContain("1 more subagent(s)")
    expect(w.turns[0]!.origin).toMatchObject({ kind: "agent", status: "failed" })
    expect([...w.stored.keys()]).toEqual(["subagent_open:sub:c"])
  })

  it("waits for a running turn and says nothing about what that turn has read", async () => {
    const w = world()
    const parent = w.run("parent")
    w.state.active = "parent"
    const [a, b] = [w.run("a"), w.run("b")]
    w.wake.follow(child("a")); w.wake.follow(child("b"))
    a.end("completed"); b.end("completed")
    await pass(5_000)
    expect(w.turns).toHaveLength(0)
    w.wake.seen("sub", ["a"])
    parent.end("completed")
    await pass(0)
    expect(w.turns).toHaveLength(1)
    expect(w.turns[0]!.prompt).not.toContain("part a")
    expect(w.turns[0]!.prompt).toContain("part b")
    expect(w.stored.size).toBe(0)
  })

  it("starts nothing when all was read, a helper was stopped, or the chat was stopped", async () => {
    const w = world()
    const [a, b, c] = [w.run("a"), w.run("b"), w.run("c")]
    for (const id of ["a", "b"]) w.wake.follow(child(id))
    a.end("completed"); w.wake.seen("sub", ["a"]); b.end("cancelled")
    await pass(3_000)
    w.state.mayWake = false
    w.wake.follow(child("c")); c.end("completed")
    await pass(3_000)
    expect(w.turns).toHaveLength(0)
    expect(w.stored.size).toBe(0)
  })

  it("tries again when another turn took the chat, and after a drain that ended by itself", async () => {
    const w = world()
    w.state.busyOnce = true
    w.state.draining = true
    const a = w.run("a")
    w.wake.follow(child("a")); a.end("completed")
    await pass(1_000)
    expect(w.turns).toHaveLength(0)
    expect(w.stored.size).toBe(1)
    w.state.draining = false
    await pass(5_000)
    expect(w.turns).toHaveLength(1)
  })

  it("keeps the note when the turn could not start, and stops trying after a few times", async () => {
    const w = world()
    const start = vi.fn(async () => { throw new Error("no engine") })
    const wake = createParentWake({ ...w.deps, start })
    const a = w.run("a")
    wake.follow(child("a")); a.end("completed")
    await pass(60_000)
    expect(start).toHaveBeenCalledTimes(3)
    expect(w.stored.size).toBe(1)
  })

  it("says that a queued helper could not start, and nothing about one that got its place or was stopped", async () => {
    const w = world()
    for (const id of ["q1", "q2"]) w.wake.queued(child(id), `key-${id}`)
    w.wake.unqueued("sub", "q2")
    w.wake.notStarted(child("q1"), "key-q1", "the engine reached its limit")
    await pass(1_000)
    expect(w.turns).toHaveLength(1)
    expect(w.turns[0]!.prompt).toContain('"part q1" (idempotencyKey key-q1) was waiting for a free place and never started: the engine reached its limit')
    expect(w.turns[0]!.prompt).not.toContain("more subagent(s)")
    expect(w.stored.size).toBe(0)
  })

  it("tells of helpers that a drain or a shutdown stopped, not of ones that somebody stopped", async () => {
    const w = world()
    const [a, b] = [w.run("a"), w.run("b")]
    w.wake.follow(child("a")); w.wake.follow(child("b"))
    a.end("cancelled")
    await pass(0)
    w.state.draining = true
    b.end("cancelled")
    await pass(1_000)
    expect(w.turns).toHaveLength(0)
    w.state.draining = false
    await pass(5_000)
    expect(w.turns).toHaveLength(1)
    expect(w.turns[0]!.prompt).toContain('"part b" (b) was cut by an update or a restart')
    expect(w.turns[0]!.prompt).not.toContain("part a")
    w.state.stopping = true
    const c = w.run("c")
    w.wake.follow(child("c")); c.end("cancelled")
    await pass(60_000)
    expect(w.turns).toHaveLength(1)
    expect([...w.stored.keys()]).toEqual(["subagent_open:sub:c"])
  })

  it("leaves tasks and the Hub alone", async () => {
    const w = world()
    w.state.handles = false
    const a = w.run("a")
    w.wake.follow(child("a")); w.wake.queued(child("q"), "q"); w.wake.notStarted(child("n"), "n", "no engine"); a.end("completed")
    await pass(3_000)
    expect(w.stored.size).toBe(0)
    expect(w.turns).toHaveLength(0)
  })
})

describe("after a restart of the server", () => {
  it("tells the chat what was cut, what finished unseen and what never started", async () => {
    const w = world()
    const before = createParentWake(w.deps)
    for (const id of ["a", "b"]) { w.run(id); before.follow(child(id)) }
    before.queued(child("q1"), "k1"); before.queued(child("q2"), "k2"); before.unqueued("sub", "q2")
    w.run("a", "interrupted"); w.run("b", "completed")
    await pass(10)
    const after = createParentWake({ ...w.deps, startedAt: Date.now() })
    // Queued by a turn of the new process: it will start.
    after.queued(child("q3"), "k3")
    expect(after.resume()).toBe(1)
    await pass(0)
    expect(w.turns).toHaveLength(1)
    const { prompt } = w.turns[0]!
    expect(prompt).toContain('"part a" (a) was cut by an update or a restart')
    expect(prompt).toContain('"part b" (b) finished')
    expect(prompt).toContain('"part q1" (idempotencyKey k1) was waiting for a free place and never started: the server restarted')
    expect(prompt).toContain("1 more subagent(s)")
    expect(prompt).not.toMatch(/k2|k3/)
    expect([...w.stored.keys()]).toEqual(["subagent_open:sub:queued:q3"])
  })

  it("does not wake a chat for something a day old", async () => {
    const w = world()
    w.run("a", "interrupted")
    w.stored.set("subagent_open:sub:a", JSON.stringify({ ...child("a"), at: Date.now() - 25 * 60 * 60_000 }))
    expect(w.wake.resume()).toBe(0)
    expect(w.stored.size).toBe(0)
  })
})

it("the message says it is not the owner's", () => {
  expect(parentWakePrompt([], 0)).toMatch(/^\[Subagent update from Gora\. This is not a message from the owner\.\]/)
})

describe("the main chat's helpers", () => {
  it("are handed to its notices once, after the running turn, and keep their words over a restart", async () => {
    const w = world()
    const told: string[] = []
    w.deps.tell = (_subChatId, ended) => { told.push(...ended.map((item) => hubHelperNotice(item).text)); return true }
    const parent = w.run("parent")
    w.state.active = "parent"
    const a = w.run("a")
    w.wake.follow({ ...child("a"), note: "ran on another engine" })
    a.end("completed")
    await pass(5_000)
    expect(told).toHaveLength(0)
    expect([...w.stored.values()][0]).toContain('"said":"answer of a"')
    parent.end("completed")
    await pass(0)
    expect(told).toEqual([expect.stringContaining('ran on another engine Subagent "part a" (a) finished. Its closing words: answer of a')])
    expect(w.turns).toHaveLength(0)
    expect(w.stored.size).toBe(0)

    // After a restart the live record of the words is gone: the note has them.
    const next = world()
    next.run("b", "completed")
    next.stored.set("subagent_open:sub:b", JSON.stringify({ ...child("b"), said: "kept words", at: Date.now() }))
    next.deps.lastText = () => ""
    next.deps.tell = (_subChatId, ended) => { told.push(...ended.map((item) => hubHelperNotice(item).text)); return true }
    next.wake.resume()
    await pass(0)
    expect(told.at(-1)).toContain("Its closing words: kept words")
  })
})
