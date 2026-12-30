/** Apart from the client, so that only a bundler ever sees the `?worker` import. */
import LayoutWorker from "./layout.worker?worker"

export const spawnLayoutWorker = (): Worker => new LayoutWorker()
