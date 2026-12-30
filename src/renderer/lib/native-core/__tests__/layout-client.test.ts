/** The worker's side and the window's side of the layout worker, over a worker that runs in the test. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TS_LAYOUTS } from "../../../features/structure/canvas/engines"
import type { LayoutJob } from "../../../features/structure/canvas/layout-job"
import { LayoutClient, StaleLayout, type WorkerLike } from "../layout-client"
import { createWorkerHandler, type FromWorker, type ToWorker, type WorkerModule } from "../worker-core"

const job = (width: number): LayoutJob => ({ grid: [{ id: "a", w: 210, h: 46 }], room: { width, height: 400 } })

class FakeWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null
  onerror: WorkerLike["onerror"] = null
  onmessageerror: WorkerLike["onmessageerror"] = null
  got: ToWorker[] = []
  terminated = false
  postMessage(message: ToWorker) { this.got.push(message) }
  terminate() { this.terminated = true }
  answer(message: FromWorker) { this.onmessage!({ data: message } as MessageEvent<FromWorker>) }
  done(id: number) { this.answer({ type: "done", id, answer: { result: { nodes: new Map(), edges: new Map() }, grid: true }, ms: id }) }
  runs() { return this.got.flatMap((m) => (m.type === "run" ? [m] : [])) }
}

let workers: FakeWorker[] = []
const client = (timeout?: number) => new LayoutClient(async () => { const w = new FakeWorker(); workers.push(w); return w }, timeout)
const tick = () => new Promise((r) => setTimeout(r, 0))
beforeEach(() => { workers = [] })
afterEach(() => vi.useRealTimers())

describe("the layout client", () => {
  it("sends one job of a channel at a time and only the newest that waited", async () => {
    const c = client(), channel = {}
    const first = c.run(job(1), channel), second = c.run(job(2), channel), third = c.run(job(3), channel)
    const stale = expect(second).rejects.toBeInstanceOf(StaleLayout)
    await tick()
    expect(workers[0]!.runs().map((r) => r.job.room.width)).toEqual([1])
    workers[0]!.done(1)
    await expect(first).resolves.toMatchObject({ ms: 1 })
    await tick()
    expect(workers[0]!.runs().map((r) => r.job.room.width)).toEqual([1, 3])
    workers[0]!.done(2)
    await expect(third).resolves.toMatchObject({ ms: 2 })
    await stale
  })

  it("keeps two channels apart", async () => {
    const c = client()
    void c.run(job(1), {})
    void c.run(job(2), {})
    await tick()
    expect(workers[0]!.runs()).toHaveLength(2)
  })

  it("replaces a worker that trapped, that crashed or that stopped answering, and gives up after three", async () => {
    vi.useFakeTimers()
    const c = client(50), channel = {}
    const trapped = c.run(job(1), channel)
    const failed = expect(trapped).rejects.toThrow("unreachable")
    await vi.advanceTimersByTimeAsync(0)
    workers[0]!.answer({ type: "fail", id: 1, error: "RuntimeError: unreachable", fatal: true })
    await failed
    expect(c.dead).toBe(false)
    const silent = expect(c.run(job(2), channel)).rejects.toThrow("does not answer")
    await vi.advanceTimersByTimeAsync(60)
    await silent
    const crashed = expect(c.run(job(3), channel)).rejects.toThrow("boom")
    await vi.advanceTimersByTimeAsync(0)
    workers[2]!.onerror!({ message: "boom" })
    await crashed
    await vi.advanceTimersByTimeAsync(0)
    expect(workers.map((w) => w.terminated)).toEqual([true, true, true])
    expect(c.dead).toBe(true)
    await expect(c.run(job(4), channel)).rejects.toThrow("gone")
    expect(workers).toHaveLength(3)
  })

  it("refuses a bad job without losing the worker", async () => {
    const c = client(), channel = {}
    const bad = expect(c.run(job(1), channel)).rejects.toThrow("bad input")
    await tick()
    workers[0]!.answer({ type: "fail", id: 1, error: "bad input", fatal: false })
    await bad
    void c.run(job(2), channel)
    await tick()
    expect(workers).toHaveLength(1)
    expect(workers[0]!.terminated).toBe(false)
  })

  it("rejects when the worker cannot be made", async () => {
    const c = new LayoutClient(async () => { throw new Error("no workers here") })
    await expect(c.run(job(1), {})).rejects.toThrow("no workers here")
  })
})

describe("the worker", () => {
  const web: WorkerModule = { initSync: () => {}, GraphView: class { layoutGrid = TS_LAYOUTS.layoutGrid; layoutStructure = TS_LAYOUTS.layoutStructure } }
  const run = (module: WorkerModule, messages: ToWorker[]) => {
    const out: FromWorker[] = []
    const handle = createWorkerHandler(module, (m) => out.push(m))
    for (const m of messages) handle(m)
    return out
  }
  const init: ToWorker = { type: "init", wasm: new Uint8Array() }

  it("answers a job after it started", () => {
    const [answer] = run(web, [init, { type: "run", id: 7, job: job(300) }])
    expect(answer).toMatchObject({ type: "done", id: 7, answer: { grid: true } })
  })

  it("says fatally that the module did not load, and that a trap ends it", () => {
    const broken: WorkerModule = { ...web, initSync: () => { throw new Error("blocked by CSP") } }
    expect(run(broken, [init, { type: "run", id: 1, job: job(1) }])).toMatchObject([{ type: "fail", id: null, fatal: true }, { type: "fail", id: 1, fatal: true }])
    const trapping: WorkerModule = { ...web, GraphView: class { layoutStructure = TS_LAYOUTS.layoutStructure; layoutGrid = () => { throw new WebAssembly.RuntimeError("unreachable") } } }
    expect(run(trapping, [init, { type: "run", id: 2, job: job(1) }])).toMatchObject([{ type: "fail", id: 2, fatal: true }])
  })
})
