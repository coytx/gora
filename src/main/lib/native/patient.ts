/** For a store that has moved into `gora-core`: a call waits out a restart of the process instead of failing with it. */
import { NativeError, type CallOptions, type NativeReply } from "./client"
import { nativeCall } from "./index"

const WAIT_MS = 60_000
/** The process was not there or went away: nothing was answered, and every method used this way may be sent again. */
const GONE = new Set(["UNAVAILABLE", "CRASHED"])

export async function patientCall<T = unknown>(method: string, params: unknown, options: CallOptions & { waitMs?: number } = {}): Promise<NativeReply<T>> {
  const until = Date.now() + (options.waitMs ?? WAIT_MS)
  for (let pause = 100; ; pause = Math.min(pause * 2, 2000)) {
    try {
      return await nativeCall<T>(method, params, options)
    } catch (error) {
      if (!(error instanceof NativeError) || !GONE.has(error.code) || Date.now() + pause > until) throw error
      await new Promise<void>((resolve) => setTimeout(resolve, pause))
    }
  }
}
