/**
 * The generations that are running, polled by the server process and not by a chat turn: a turn that ends, a chat that is closed or
 * a restart does not lose them. The state is the `meta.json` of each generation (store.ts); a poller starts for every pending one
 * when it is asked about (the editor, the agent tool) and at boot (`resumeRoot`). A pending generation older than 15 minutes
 * fails with a timeout. At most 4 remote calls run at once per plugin.
 */
import { createLogger } from "../../log"
import { listGens, readMeta, updateMeta, writeHtml, writeShot } from "./store"
import { captureShots, type CaptureFn } from "./snapshot"
import type { DesignProvider, GenMeta } from "./types"

const log = createLogger("design-plugin-jobs")

export interface JobsDeps {
  provider(pluginId: string): Promise<DesignProvider | null>
  capture?: CaptureFn
  intervalMs?: number
  timeoutMs?: number
  maxConcurrent?: number
  now?: () => number
  /** Called once a generation is settled (every direction ready or failed). */
  onSettled?(root: string, genId: string, meta: GenMeta): void
}

class Gate {
  private active = 0
  private waiting: Array<() => void> = []
  constructor(private readonly max: number) {}
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.active++
    try { return await task() } finally { this.active--; this.waiting.shift()?.() }
  }
}

export function createDesignJobs(deps: JobsDeps) {
  const now = deps.now ?? Date.now
  type Job = { cancelled: boolean; pluginId: string; timer: ReturnType<typeof setTimeout> | null; wake: () => void; lateFailures: Map<number, number> }
  const running = new Map<string, Job>()
  const gates = new Map<string, Gate>()
  const gate = (pluginId: string) => { let item = gates.get(pluginId); if (!item) { item = new Gate(deps.maxConcurrent ?? 4); gates.set(pluginId, item) } return item }
  const settledHooks: Array<(root: string, genId: string, meta: GenMeta) => void> = deps.onSettled ? [deps.onSettled] : []

  async function step(root: string, genId: string, job: Pick<Job, "cancelled" | "lateFailures">): Promise<boolean> {
    const meta = await readMeta(root, genId)
    if (!meta || meta.state !== "pending") return true
    const provider = await deps.provider(meta.plugin)
    // The plugin is off or signed out for now: nothing is decided about the paid result; the job stops and resumes at the next ask.
    if (!provider) return true
    const expired = now() - meta.createdAt > (deps.timeoutMs ?? 15 * 60_000)
    for (const direction of meta.directions) {
      if (job.cancelled) return true
      if (direction.state !== "pending") continue
      if (!direction.remoteId) { await settle(root, genId, direction.index, { state: "failed", error: "the plugin is not available" }); continue }
      await gate(meta.plugin).run(async () => {
        try {
          const status = await provider.status(direction.remoteId!)
          if (status.state === "failed") { await settle(root, genId, direction.index, { state: "failed", error: status.error ?? "failed" }); return }
          if (status.state !== "ready") {
            // The remote is asked first: a result that finished during downtime is kept; only a still-pending one times out.
            if (expired) await settle(root, genId, direction.index, { state: "failed", error: "timed out" })
            return
          }
          const html = await provider.html(direction.remoteId!)
          await writeHtml(root, genId, direction.index, html)
          try {
            const shots = await (deps.capture ?? captureShots)(html, meta.device)
            await writeShot(root, genId, direction.index, "shot", shots.shot)
            await writeShot(root, genId, direction.index, "thumb", shots.thumb)
          } catch (error) {
            // The page is kept; only the picture is missing (no browser here, or the page would not draw).
            log.warn(`no picture for ${genId}/${direction.index}: ${error instanceof Error ? error.message : String(error)}`)
          }
          await settle(root, genId, direction.index, { state: "ready" })
        } catch (error) {
          // A hiccup of the network or the plugin: try again at the next tick. A call that still fails after the timeout ends here,
          // or it would be polled for ever and hold a place among the pending; one failure is not enough to drop a paid result.
          log.warn(`poll ${genId}/${direction.index}: ${error instanceof Error ? error.message : String(error)}`)
          if (!expired) return
          const late = (job.lateFailures.get(direction.index) ?? 0) + 1
          job.lateFailures.set(direction.index, late)
          if (late >= 3) await settle(root, genId, direction.index, { state: "failed", error: "timed out" })
        }
      })
    }
    const after = await readMeta(root, genId)
    return !after || after.state !== "pending"
  }

  async function settle(root: string, genId: string, index: number, outcome: { state: "ready" | "failed"; error?: string }): Promise<void> {
    const meta = await updateMeta(root, genId, (m) => {
      const direction = m.directions.find((item) => item.index === index)
      if (!direction || direction.state !== "pending") return
      direction.state = outcome.state
      if (outcome.error) direction.error = outcome.error
      if (m.directions.every((item) => item.state !== "pending")) {
        m.state = m.directions.some((item) => item.state === "ready") ? "ready" : "failed"
        if (m.state === "failed") m.error = m.directions[0]?.error ?? "failed"
      }
    })
    if (meta && meta.state !== "pending") for (const hook of settledHooks) { try { hook(root, genId, meta) } catch { /* a listener must not stop the job */ } }
  }

  function ensure(root: string, genId: string, pluginId: string): void {
    const key = `${root}\0${genId}`
    if (running.has(key)) return
    const job: Job = { cancelled: false, pluginId, timer: null, wake: () => undefined, lateFailures: new Map() }
    running.set(key, job)
    const loop = async () => {
      try {
        for (let tick = 0; ; tick++) {
          if (job.cancelled) break
          const done = await step(root, genId, job).catch((error) => { log.warn(`job ${genId}: ${error instanceof Error ? error.message : String(error)}`); return false })
          if (done) break
          await new Promise<void>((resolve) => { job.timer = setTimeout(resolve, (deps.intervalMs ?? 5_000) * Math.min(4, 2 ** Math.floor(tick / 6))); job.timer.unref?.(); job.wake = resolve })
        }
      } finally { running.delete(key) }
    }
    void loop()
  }

  return {
    ensure,
    /** Starts a poller for every generation of the project that is still pending (boot, or the first question about it). */
    async resumeRoot(root: string): Promise<number> {
      let started = 0
      for (const { genId, meta } of await listGens(root)) if (meta.state === "pending") { ensure(root, genId, meta.plugin); started++ }
      return started
    },
    cancelPlugin(pluginId: string): void {
      for (const job of running.values()) if (job.pluginId === pluginId) { job.cancelled = true; if (job.timer) clearTimeout(job.timer); job.wake() }
    },
    isRunning: (root: string, genId: string) => running.has(`${root}\0${genId}`),
    runningCount: () => running.size,
    onSettled: (hook: (root: string, genId: string, meta: GenMeta) => void) => { settledHooks.push(hook) },
    /** Resolves when the job of this generation is no longer running (tests). */
    async idle(root: string, genId: string, timeoutMs = 10_000): Promise<void> {
      const start = Date.now()
      while (running.has(`${root}\0${genId}`)) { if (Date.now() - start > timeoutMs) throw new Error("job still running"); await new Promise((resolve) => setTimeout(resolve, 5)) }
    },
  }
}

export type DesignJobs = ReturnType<typeof createDesignJobs>
