/**
 * What Node answers when `gora-core` asks while it works (native/crates/core/src/host.rs): handlers by name, registered by
 * the features that need them.
 */
export interface HostCall {
  params: unknown
  /** Raw bytes beside the parameters; empty when there are none. */
  body: Buffer
  /** Aborted when `gora-core` no longer waits for the answer, or is gone. */
  signal: AbortSignal
}

export interface HostAnswer {
  value?: unknown
  body?: Uint8Array
}

/**
 * Runs on the main thread beside everything else: no heavy work here. A thrown error reaches `gora-core` with its message
 * and its `code`. Calls of `gora-core` made before the answer may use what the asking call holds.
 */
export type HostHandler = (call: HostCall) => HostAnswer | void | Promise<HostAnswer | void>

const handlers = new Map<string, HostHandler>()

/** The returned function removes the handler; the same name replaces the earlier one. */
export function registerHostHandler(name: string, handler: HostHandler): () => void {
  handlers.set(name, handler)
  return () => { if (handlers.get(name) === handler) handlers.delete(name) }
}

export function answerHostCall(name: string, call: HostCall): HostAnswer | void | Promise<HostAnswer | void> {
  const handler = handlers.get(name)
  if (!handler) throw Object.assign(new Error(`Node has no handler ${name}`), { code: "NO_HANDLER" })
  return handler(call)
}
