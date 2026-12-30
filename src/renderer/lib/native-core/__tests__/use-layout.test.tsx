// @vitest-environment jsdom
/** The switch over a drawing: the old picture stays while the worker computes, stale answers are dropped, TypeScript steps in. */
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TS_LAYOUTS } from "../../../features/structure/canvas/engines"
import { runLayoutJob, type LayoutJob } from "../../../features/structure/canvas/layout-job"
import { LayoutClient, setLayoutClientForTests, type WorkerLike } from "../layout-client"
import { NATIVE_MODE_KEY } from "../mode"
import { nativeStats, resetNativeStats } from "../report"
import { useLayout } from "../use-layout"
import type { FromWorker, ToWorker } from "../worker-core"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

class FakeWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null
  onerror: WorkerLike["onerror"] = null
  onmessageerror: WorkerLike["onmessageerror"] = null
  waiting: { id: number; job: LayoutJob }[] = []
  postMessage(message: ToWorker) { if (message.type === "run") this.waiting.push(message) }
  terminate() {}
  send(message: FromWorker) { this.onmessage!({ data: message } as MessageEvent<FromWorker>) }
  /** Answers the oldest job the way the module would (the TypeScript), moved by `shift` to tell the answers apart. */
  async answer(shift = 0) {
    const { id, job } = this.waiting.shift()!
    const answer = runLayoutJob(job, TS_LAYOUTS)
    for (const r of answer.result.nodes.values()) r.x += shift
    await act(async () => this.send({ type: "done", id, answer, ms: 1 }))
  }
  async fail(fatal = false) {
    const { id } = this.waiting.shift()!
    await act(async () => this.send({ type: "fail", id, error: "no", fatal }))
  }
}

let worker: FakeWorker
let root: Root
const seen: { title: string; x: number | undefined; key: string | undefined }[] = []
function Probe({ name }: { name: string }) {
  const { laid, inputs } = useLayout(name, { title: name }, () => ({ grid: [{ id: "a", w: 210, h: 46 }], room: { width: 400, height: 300 } }), TS_LAYOUTS)
  seen.push({ title: inputs.title, x: laid?.result.nodes.get("a")!.x, key: laid?.key })
  return null
}
const show = async (name: string) => { await act(async () => root.render(<Probe name={name} />)); await act(async () => {}) }
const last = () => seen.at(-1)!

beforeEach(() => {
  worker = new FakeWorker()
  setLayoutClientForTests(new LayoutClient(async () => worker))
  root = createRoot(document.createElement("div"))
  seen.length = 0
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "debug").mockImplementation(() => {})
})
afterEach(async () => {
  await act(async () => root.unmount())
  localStorage.clear()
  setLayoutClientForTests(null)
  resetNativeStats()
  vi.restoreAllMocks()
})

describe("useLayout", () => {
  it("off: lays out while drawing and asks no worker", async () => {
    await show("first")
    expect(seen[0]).toEqual({ title: "first", x: 0, key: "first" })
    expect(worker.waiting).toHaveLength(0)
  })

  it("on: keeps the old picture and its inputs until the answer is there", async () => {
    localStorage.setItem(NATIVE_MODE_KEY, "on")
    await show("first")
    expect(last()).toEqual({ title: "first", x: undefined, key: undefined })
    await worker.answer(1)
    expect(last()).toEqual({ title: "first", x: 1, key: "first" })
    await show("second")
    expect(last()).toEqual({ title: "first", x: 1, key: "first" })
    await worker.answer(2)
    expect(last()).toEqual({ title: "second", x: 2, key: "second" })
  })

  it("on: drops the answer for inputs that are gone", async () => {
    localStorage.setItem(NATIVE_MODE_KEY, "on")
    await show("first")
    await show("second")
    await worker.answer(1)
    expect(seen.some((s) => s.x === 1)).toBe(false)
    await worker.answer(2)
    expect(last()).toEqual({ title: "second", x: 2, key: "second" })
  })

  it("on: lays out here when the worker refuses, and for good once it is gone", async () => {
    localStorage.setItem(NATIVE_MODE_KEY, "on")
    await show("first")
    await worker.fail()
    expect(last()).toEqual({ title: "first", x: 0, key: "first" })
    for (const name of ["a", "b", "c"]) { await show(name); await worker.fail(true); await act(async () => {}) }
    await show("after")
    expect(last()).toEqual({ title: "after", x: 0, key: "after" })
    expect(worker.waiting).toHaveLength(0)
  })

  it("shadow: shows the TypeScript's layout and reports what differs", async () => {
    localStorage.setItem(NATIVE_MODE_KEY, "shadow")
    await show("first")
    expect(last()).toEqual({ title: "first", x: 0, key: "first" })
    await worker.answer(5)
    expect(last().x).toBe(0)
    expect(nativeStats().get("layoutGrid")).toMatchObject({ runs: 1, differs: 1 })
    await show("second")
    await worker.answer()
    expect(nativeStats().get("layoutGrid")).toMatchObject({ runs: 2, differs: 1 })
  })
})
