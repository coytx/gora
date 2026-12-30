/** The layout worker's side of the talk (the worker file only wires it to `self`, so it runs in tests too). */
import { runLayoutJob, type LayoutAnswer, type LayoutEngines, type LayoutJob } from "../../features/structure/canvas/layout-job"

export type ToWorker = { type: "init"; wasm: Uint8Array<ArrayBuffer> } | { type: "run"; id: number; job: LayoutJob }
export type FromWorker =
  | { type: "done"; id: number; answer: LayoutAnswer; ms: number }
  /** `fatal`: this instance of the module must not be called again. `id` is null when it never started. */
  | { type: "fail"; id: number | null; error: string; fatal: boolean }

export interface WorkerModule {
  initSync(input: { module: Uint8Array<ArrayBuffer> }): unknown
  GraphView: new () => LayoutEngines
}

export function createWorkerHandler(web: WorkerModule, post: (message: FromWorker) => void): (message: ToWorker) => void {
  let view: LayoutEngines | null = null
  return (message) => {
    const id = message.type === "run" ? message.id : null
    try {
      if (message.type === "init") {
        web.initSync({ module: message.wasm })
        view = new web.GraphView()
        return
      }
      if (!view) throw new Error("the module did not load")
      const started = performance.now()
      const answer = runLayoutJob(message.job, view)
      post({ type: "done", id: message.id, answer, ms: performance.now() - started })
    } catch (error) {
      // a trap (a panic in Rust) or a failed start leaves nothing to go on with; bad input is only refused
      const fatal = id === null || !view || (typeof WebAssembly !== "undefined" && error instanceof WebAssembly.RuntimeError)
      post({ type: "fail", id, error: String(error), fatal })
    }
  }
}
