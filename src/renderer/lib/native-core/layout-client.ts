/**
 * The window's side of the layout worker. One job per channel is on its way at a time and only the newest one waits (a panel being
 * resized asks often); a worker that trapped, crashed or stopped answering is replaced, and after a few of those no more are made.
 */
import type { LayoutAnswer, LayoutJob } from "../../features/structure/canvas/layout-job"
import type { FromWorker, ToWorker } from "./worker-core"

export interface WorkerLike {
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null
  onerror: ((e: unknown) => void) | null
  onmessageerror: ((e: unknown) => void) | null
  postMessage(message: ToWorker): void
  terminate(): void
}

export interface LayoutDone { answer: LayoutAnswer; /** Time in the worker, without the way there and back. */ ms: number }

/** A job a newer one of the same channel replaced before it was sent. */
export class StaleLayout extends Error {}

const TIMEOUT_MS = 10_000
const LIVES = 3

interface Waiting { job: LayoutJob; resolve: (done: LayoutDone) => void; reject: (error: Error) => void }
interface Sent extends Waiting { timer: ReturnType<typeof setTimeout>; after: () => void }

export class LayoutClient {
  private worker: Promise<WorkerLike> | null = null
  private sent = new Map<number, Sent>()
  private channels = new Map<object, { next: Waiting | null }>()
  private ids = 0
  private lost = 0

  constructor(private spawn: () => Promise<WorkerLike>, private timeoutMs = TIMEOUT_MS) {}

  /** No worker will answer any more: the caller computes itself. */
  get dead(): boolean {
    return this.lost >= LIVES
  }

  run(job: LayoutJob, channel: object): Promise<LayoutDone> {
    return new Promise((resolve, reject) => {
      const waiting = { job, resolve, reject }
      const busy = this.channels.get(channel)
      if (!busy) { this.channels.set(channel, { next: null }); this.send(channel, waiting); return }
      busy.next?.reject(new StaleLayout("replaced by a newer layout"))
      busy.next = waiting
    })
  }

  private after(channel: object): void {
    const state = this.channels.get(channel)
    const next = state?.next
    if (!state || !next) { this.channels.delete(channel); return }
    state.next = null
    this.send(channel, next)
  }

  private send(channel: object, waiting: Waiting): void {
    const fail = (error: Error) => { waiting.reject(error); this.after(channel) }
    if (this.dead) { fail(new Error("the layout worker is gone")); return }
    const worker = (this.worker ??= this.start())
    worker.then(
      (w) => {
        // the worker was replaced while it was being made
        if (this.worker !== worker) { this.send(channel, waiting); return }
        const id = ++this.ids
        const timer = setTimeout(() => this.lose(new Error("the layout worker does not answer")), this.timeoutMs)
        this.sent.set(id, { ...waiting, timer, after: () => this.after(channel) })
        try {
          w.postMessage({ type: "run", id, job: waiting.job })
        } catch (error) {
          // the job cannot be copied over: the worker itself is fine
          this.take(id)?.reject(error as Error)
          this.after(channel)
        }
      },
      (error: Error) => {
        if (this.worker === worker) this.lose(error)
        fail(error)
      },
    )
  }

  private async start(): Promise<WorkerLike> {
    const worker = await this.spawn()
    worker.onmessage = (e) => this.receive(e.data)
    worker.onerror = (e) => this.lose(new Error(`the layout worker failed: ${(e as { message?: string }).message ?? "unknown error"}`))
    worker.onmessageerror = () => this.lose(new Error("the layout worker sent what cannot be read"))
    return worker
  }

  private take(id: number): Sent | undefined {
    const job = this.sent.get(id)
    if (!job) return undefined
    this.sent.delete(id)
    clearTimeout(job.timer)
    return job
  }

  private receive(message: FromWorker): void {
    if (message.type === "fail" && message.fatal) { this.lose(new Error(message.error)); return }
    if (message.id === null) return
    const job = this.take(message.id)
    if (!job) return
    if (message.type === "done") job.resolve({ answer: message.answer, ms: message.ms })
    else job.reject(new Error(message.error))
    job.after()
  }

  /** Drops the worker and everything sent to it. */
  private lose(error: Error): void {
    this.lost++
    const worker = this.worker
    this.worker = null
    void worker?.then((w) => w.terminate(), () => {})
    const jobs = [...this.sent.values()]
    this.sent.clear()
    for (const job of jobs) { clearTimeout(job.timer); job.reject(error) }
    for (const job of jobs) job.after()
  }
}

let shared: LayoutClient | null = null

export function layoutClient(): LayoutClient {
  shared ??= new LayoutClient(async () => {
    const [{ spawnLayoutWorker }, { wasmBytes }] = await Promise.all([import("./spawn-worker"), import("./wasm-bytes")])
    const worker = spawnLayoutWorker() as unknown as WorkerLike
    worker.postMessage({ type: "init", wasm: wasmBytes() })
    return worker
  })
  return shared
}

/** Tests put a client over a worker of their own here (null: the real one again). */
export function setLayoutClientForTests(client: LayoutClient | null): void {
  shared = client
}
