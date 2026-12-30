/** Graph layouts off the main thread: a big map never holds the window. */
import { GraphView, initSync } from "./gora-web/index.mjs"
import { createWorkerHandler, type FromWorker, type ToWorker } from "./worker-core"

const scope = self as unknown as { onmessage: ((e: MessageEvent<ToWorker>) => void) | null; postMessage(message: FromWorker): void }
const handle = createWorkerHandler({ initSync, GraphView }, (message) => scope.postMessage(message))
scope.onmessage = (e) => handle(e.data)
