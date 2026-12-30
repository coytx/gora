/**
 * For calls that may take many minutes: a sidecar that hangs would hold them until their timeout. A ping that gets no
 * answer makes the supervisor end such a process, and the waiting call fails as `CRASHED`.
 */
import type { NativeSupervisor } from "./supervisor"

const EVERY_MS = 15_000
const PING_TIMEOUT_MS = 10_000

export async function watched<T>(core: Pick<NativeSupervisor, "call">, run: () => Promise<T>): Promise<T> {
  const beat = setInterval(() => void core.call("ping", null, { timeoutMs: PING_TIMEOUT_MS }).catch(() => {}), EVERY_MS)
  beat.unref?.()
  try { return await run() }
  finally { clearInterval(beat) }
}
