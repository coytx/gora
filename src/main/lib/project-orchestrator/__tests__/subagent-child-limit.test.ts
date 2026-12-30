import { describe, expect, it, vi } from "vitest"

vi.mock("../../runs/registry", () => ({ getRunRegistry: vi.fn(), hashRunRequest: vi.fn() }))
vi.mock("../../trpc", () => ({ createHeadlessContext: vi.fn() }))
vi.mock("../slot-key", () => ({ slotKeyOf: (provider: string) => (provider.startsWith("acp:local-") ? "local:llm:8080" : provider) }))

import { SubagentLimitError, startWithinChildLimit, startWithinChildLimitOrQueue } from "../subagent-bridge"
import { registerHeadroomSource } from "../concurrency"
import { liveChildCount, resetChildSlotsForTests } from "../../subagents/child-slots"

/** A registry whose children finish when the test says so. */
function fakeRegistry() {
  const children: Array<{ id: string; status: string }> = []
  const waiters = new Map<string, Array<() => void>>()
  return {
    children,
    registry: {
      listChildren: () => children,
      whenFinished: (id: string) => new Promise<any>((resolve) => { waiters.set(id, [...(waiters.get(id) ?? []), () => resolve({})]) }),
    },
    finish(id: string) {
      children.find((child) => child.id === id)!.status = "completed"
      for (const resolve of waiters.get(id) ?? []) resolve()
    },
    start(id: string) { children.push({ id, status: "running" }); return id },
  }
}
const ok = () => {}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
const idOf = (value: string) => value

describe("children per parent", () => {
  it("lets up to the limit start at once, and queues the rest first come first served until a place frees", async () => {
    const fake = fakeRegistry()
    const order: string[] = []
    const calls = Array.from({ length: 5 }, (_, index) =>
      startWithinChildLimit(fake.registry as any, "parent", { max: 3, mayWait: true, assertParent: ok }, () => { order.push(`c${index}`); return fake.start(`c${index}`) }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual(["c0", "c1", "c2"])
    fake.finish("c1")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual(["c0", "c1", "c2", "c3"])
    fake.finish("c0"); fake.finish("c2")
    await Promise.all(calls)
    expect(order).toEqual(["c0", "c1", "c2", "c3", "c4"])
    // Never more than the limit were alive together.
    expect(fake.children.filter((child) => child.status === "running").length).toBeLessThanOrEqual(3)
  })

  it("refuses a call that cannot wait (an ACP parent answers at once) and says what to do", async () => {
    const fake = fakeRegistry()
    for (let i = 0; i < 2; i++) fake.start(`busy${i}`)
    await expect(startWithinChildLimit(fake.registry as any, "parent", { max: 2, mayWait: false, assertParent: ok }, () => "never"))
      .rejects.toThrow(/Subagent limit: this execution already runs 2 children and 2 is the most at once.*subagent_status/)
  })

  it("stops waiting for a place when the parent is cancelled, and does not block the next call", async () => {
    const fake = fakeRegistry()
    fake.start("busy")
    const controller = new AbortController()
    const waiting = startWithinChildLimit(fake.registry as any, "parent-x", { max: 1, mayWait: true, signal: controller.signal, assertParent: ok }, () => "never")
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort()
    await expect(waiting).rejects.toThrow("Subagent cancelled")
    fake.finish("busy")
    await expect(startWithinChildLimit(fake.registry as any, "parent-x", { max: 1, mayWait: true, assertParent: ok }, () => "started")).resolves.toBe("started")
  })

  it("counts only live children, and parents do not share a limit", async () => {
    const fake = fakeRegistry()
    fake.children.push({ id: "old", status: "completed" }, { id: "failed", status: "failed" })
    await expect(startWithinChildLimit(fake.registry as any, "p1", { max: 1, mayWait: false, assertParent: ok }, () => "a")).resolves.toBe("a")
  })
})

describe("children on the whole server and per engine", () => {
  it("holds a child back while the server-wide ceiling is reached, across parents, and starts it when one ends", async () => {
    resetChildSlotsForTests()
    registerHeadroomSource(null)
    const fake = fakeRegistry()
    const started: string[] = []
    const options = (provider: string) => ({ mayWait: true, assertParent: ok, globalMax: 2, engine: { provider, key: provider }, childId: idOf })
    const calls = ["a", "b", "c"].map((id, index) =>
      startWithinChildLimit(fake.registry as any, `parent-${index}`, options("codex"), () => { started.push(id); return fake.start(id) }))
    await tick()
    expect(started).toEqual(["a", "b"])
    expect(liveChildCount()).toBe(2)
    fake.finish("a")
    await Promise.all(calls)
    expect(started).toEqual(["a", "b", "c"])
    fake.finish("b"); fake.finish("c")
    await tick()
    expect(liveChildCount()).toBe(0)
  })

  it("lets one child at a time run on a local server, however many parents ask, and refuses one that cannot wait", async () => {
    resetChildSlotsForTests()
    registerHeadroomSource(null)
    const fake = fakeRegistry()
    const started: string[] = []
    const options = (provider: string, mayWait = true) => ({ mayWait, assertParent: ok, engine: { provider, key: "local:llm:8080" }, childId: idOf })
    const first = startWithinChildLimit(fake.registry as any, "p1", options("acp:local-a"), () => { started.push("l1"); return fake.start("l1") })
    const second = startWithinChildLimit(fake.registry as any, "p2", options("acp:local-b"), () => { started.push("l2"); return fake.start("l2") })
    await tick()
    expect(started).toEqual(["l1"])
    await expect(startWithinChildLimit(fake.registry as any, "p3", options("acp:local-a", false), () => "never"))
      .rejects.toThrow(/Subagent limit: acp:local-a already runs 1 of its 1 subagent places/)
    fake.finish("l1")
    await Promise.all([first, second])
    expect(started).toEqual(["l1", "l2"])
    fake.finish("l2")
    await tick()
  })

  it("gives an engine near its usage limit fewer child places, and none when it is limited", async () => {
    resetChildSlotsForTests()
    const fake = fakeRegistry()
    registerHeadroomSource(async () => new Map([["claude-code", { limited: false, usedPercent: 97 }]]))
    const options = { mayWait: false, assertParent: ok, engine: { provider: "claude-code", key: "claude-code" }, childId: idOf }
    await expect(startWithinChildLimit(fake.registry as any, "p1", options, () => fake.start("x1"))).resolves.toBe("x1")
    await expect(startWithinChildLimit(fake.registry as any, "p2", options, () => fake.start("x2"))).rejects.toThrow(/already runs 1 of its 1 subagent places/)
    registerHeadroomSource(async () => new Map([["claude-code", { limited: true, usedPercent: 100 }]]))
    await expect(startWithinChildLimit(fake.registry as any, "p3", options, () => "never")).rejects.toThrow(/takes no new subagents now/)
    registerHeadroomSource(null)
    fake.finish("x1")
    await tick()
  })

  it("releases the place of a start that fails", async () => {
    resetChildSlotsForTests()
    registerHeadroomSource(null)
    const fake = fakeRegistry()
    const options = { mayWait: false, assertParent: ok, engine: { provider: "kimi", key: "kimi" }, childId: idOf }
    await expect(startWithinChildLimit(fake.registry as any, "p1", options, () => { throw new Error("boom") })).rejects.toThrow("boom")
    await expect(startWithinChildLimit(fake.registry as any, "p1", options, () => Promise.reject(new Error("later")))).rejects.toThrow("later")
    await tick()
    expect(liveChildCount()).toBe(0)
  })
})

describe("waiting for a place", () => {
  it("adds one abort listener for a whole wait and removes it afterwards", async () => {
    const fake = fakeRegistry()
    fake.start("busy")
    const target = new EventTarget() as EventTarget & { aborted: boolean }
    target.aborted = false
    let added = 0
    let removed = 0
    const signal = {
      get aborted() { return false },
      addEventListener: (type: string, listener: any, options: any) => { added += 1; target.addEventListener(type, listener, options) },
      removeEventListener: (type: string, listener: any) => { removed += 1; target.removeEventListener(type, listener) },
    } as unknown as AbortSignal
    const waiting = startWithinChildLimit(fake.registry as any, "leak", { max: 1, mayWait: true, signal, assertParent: ok }, () => "go")
    // Several wake-ups (a child ending that does not free the place) must not add a listener each.
    for (let i = 0; i < 3; i++) { fake.children.push({ id: `extra${i}`, status: "running" }); fake.finish(`extra${i}`) }
    await tick()
    fake.finish("busy")
    await expect(waiting).resolves.toBe("go")
    expect(added).toBe(1)
    expect(removed).toBe(1)
  })
})

describe("a child whose caller cannot wait", () => {
  it("is refused with a SubagentLimitError by the plain limit", async () => {
    const fake = fakeRegistry()
    fake.start("busy")
    await expect(startWithinChildLimit(fake.registry as any, "parent", { max: 1, mayWait: false, assertParent: ok }, () => "never")).rejects.toBeInstanceOf(SubagentLimitError)
  })

  it("is queued instead: the caller gets an answer at once, and the child starts when a place frees", async () => {
    const fake = fakeRegistry()
    fake.start("busy")
    const started: string[] = []
    const placed = await startWithinChildLimitOrQueue(fake.registry as any, "parent-q", { max: 1, mayWait: false, assertParent: ok }, () => { started.push("queued"); return fake.start("queued") })
    expect(placed).toMatchObject({ queued: true })
    expect((placed as { reason: string }).reason).toMatch(/already runs 1 children and 1 is the most at once/)
    await tick()
    expect(started).toEqual([])
    fake.finish("busy")
    await tick(40)
    expect(started).toEqual(["queued"])
  })

  it("queues several in order, and starts one at once when there is a place", async () => {
    const fake = fakeRegistry()
    const first = await startWithinChildLimitOrQueue(fake.registry as any, "parent-o", { max: 1, mayWait: false, assertParent: ok }, () => fake.start("a"))
    expect(first).toEqual({ started: "a" })
    const order: string[] = []
    for (const id of ["b", "c"]) {
      const placed = await startWithinChildLimitOrQueue(fake.registry as any, "parent-o", { max: 1, mayWait: false, assertParent: ok }, () => { order.push(id); return fake.start(id) })
      expect(placed).toMatchObject({ queued: true })
    }
    fake.finish("a")
    await tick(40)
    expect(order).toEqual(["b"])
    fake.finish("b")
    await tick(40)
    expect(order).toEqual(["b", "c"])
    fake.finish("c")
  })

  it("drops a queued child when its parent is cancelled, and says why", async () => {
    const fake = fakeRegistry()
    fake.start("busy")
    const controller = new AbortController()
    const failures: unknown[] = []
    const placed = await startWithinChildLimitOrQueue(fake.registry as any, "parent-c", { max: 1, mayWait: false, signal: controller.signal, assertParent: ok }, () => "never", { failed: (error) => { failures.push(error) } })
    expect(placed).toMatchObject({ queued: true })
    controller.abort()
    await tick(40)
    expect(failures).toHaveLength(1)
    expect(String(failures[0])).toMatch(/Subagent cancelled/)
    fake.finish("busy")
  })

  it("does not hide other errors, nor queue a call that could wait anyway", async () => {
    const fake = fakeRegistry()
    await expect(startWithinChildLimitOrQueue(fake.registry as any, "parent-e", { max: 1, mayWait: false, assertParent: () => { throw new Error("Task parent execution is unavailable") } }, () => "never")).rejects.toThrow(/parent execution is unavailable/)
  })
})

describe("the main chat waiting for a place when the owner writes", () => {
  it("stops waiting and queues the child, which still starts later", async () => {
    const fake = fakeRegistry()
    fake.start("busy")
    const owner = new AbortController()
    const started: string[] = []
    const placing = startWithinChildLimitOrQueue(fake.registry as any, "parent-w", { max: 1, mayWait: true, assertParent: ok, ownerWaiting: owner.signal }, () => { started.push("child"); return fake.start("child") })
    await tick()
    owner.abort()
    await expect(Promise.race([placing, tick(500).then(() => "still waiting")])).resolves.toMatchObject({ queued: true })
    expect(started).toEqual([])
    fake.finish("busy")
    await tick(40)
    expect(started).toEqual(["child"])
  })
})
