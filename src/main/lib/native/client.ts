/** One running `gora-core`: the handshake, calls with their answers, events. Starting and restarting is the supervisor's job. */
import { AsyncLocalStorage } from "node:async_hooks"
import type { Readable, Writable } from "node:stream"
import { createFrameReader, encodeFrame, FrameError, FRAME_LIMITS, PROTOCOL_VERSION } from "./frames"
import type { HostAnswer, HostCall } from "./host"

/** The parts of a `ChildProcess` that are used (a fake one in tests). */
export interface NativeChild {
  stdin: Writable
  stdout: Readable
  stderr: Readable | null
  kill(signal?: NodeJS.Signals): boolean
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: "error", listener: (error: Error) => void): unknown
  ref?(): void
  unref?(): void
  pid?: number
}

export type NativeErrorCode =
  | "UNAVAILABLE" | "VERSION" | "CRASHED" | "TIMEOUT" | "ABORTED" | "TOO_LARGE"
  // what gora-core answers
  | "NO_METHOD" | "BAD_REQUEST" | "PANIC" | "INTERNAL" | (string & {})

export class NativeError extends Error {
  /** Set on a refusal that only follows from an earlier failure: the two are one for `./health.ts`. */
  incident?: NativeError

  constructor(readonly code: NativeErrorCode, message: string) {
    super(message)
    this.name = "NativeError"
  }
}

/** Nothing of the call ran, so TypeScript may do its work. A call that was sent never fails with one of these. */
export const neverSent = (error: unknown): boolean =>
  error instanceof NativeError && (error.code === "UNAVAILABLE" || error.code === "VERSION" || error.code === "NO_METHOD")

/** A call of a connection that ended before it was sent, whatever ended the connection. */
const unsent = (reason: NativeError): NativeError =>
  neverSent(reason) ? reason : Object.assign(new NativeError("UNAVAILABLE", reason.message), { incident: reason.incident ?? reason })

export interface CallOptions {
  /** Raw bytes that travel beside the parameters. */
  body?: Uint8Array
  signal?: AbortSignal
  /** Default 60 s. */
  timeoutMs?: number
  /** Whose health counter the call goes to; else the first part of the method. */
  feature?: string
  /** The `progress` events of this call. */
  onProgress?: (progress: Record<string, unknown>) => void
}

export interface NativeReply<T = unknown> {
  value: T
  /** Ready JSON or binary, as it came; empty when there is none. */
  body: Buffer
}

export interface ConnectionOptions {
  version?: number
  helloTimeoutMs?: number
  limits?: typeof FRAME_LIMITS
  /** Events that belong to no call. */
  onEvent?: (name: string, p: unknown) => void
  /** Answers the calls `gora-core` makes (`./host.ts`). */
  onHost?: (name: string, call: HostCall) => HostAnswer | void | Promise<HostAnswer | void>
  /** The process is gone or unusable; every pending call has been rejected. */
  onClose?: (reason: NativeError) => void
  log?: (line: string) => void
}

export interface Connection {
  /** Resolves with the hello of the process. */
  ready: Promise<{ build: string }>
  call<T = unknown>(method: string, params?: unknown, options?: CallOptions): Promise<NativeReply<T>>
  /** A call of either side is under way. */
  busy(): boolean
  /** Settles when the sent calls of those methods have ended in the process, or it has; null when there are none. */
  unfinished(match: (method: string) => boolean): Promise<unknown> | null
  /** The process has ended. */
  gone: Promise<void>
  /** For a process that no longer works: ends it at once. */
  kill(reason: NativeError): void
  /** Closes stdin, which ends the process; kills it if it does not go in `graceMs`. */
  close(graceMs?: number): Promise<void>
}

const DEFAULT_TIMEOUT_MS = 60_000

/** The host call whose handler is running: a call made from it says so, and does not queue behind the one that waits. */
const hostScope = new AsyncLocalStorage<{ calls: Map<number, AbortController>; id: number }>()

/** Whether this runs inside the handler of a call that still waits for its answer. */
export function inHostCall(): boolean {
  const scope = hostScope.getStore()
  return !!scope && scope.calls.has(scope.id)
}

interface Pending {
  resolve(reply: NativeReply<never>): void
  reject(error: NativeError): void
  onProgress?: CallOptions["onProgress"]
}

export function connect(child: NativeChild, options: ConnectionOptions = {}): Connection {
  const version = options.version ?? PROTOCOL_VERSION
  const limits = options.limits ?? FRAME_LIMITS
  const log = options.log ?? (() => {})
  const pending = new Map<number, Pending>()
  const hostCalls = new Map<number, AbortController>()
  /** Sent and not ended in the process. A call given up on here may still be writing there. */
  const working = new Map<number, { method: string; done: Promise<void>; end(): void }>()
  const ended = (id: number): void => {
    working.get(id)?.end()
    working.delete(id)
  }
  let nextId = 1
  let closed: NativeError | null = null
  let greeted = false
  let exited = false
  let onExited: () => void = () => {}
  const gone = new Promise<void>((resolve) => {
    onExited = () => {
      exited = true
      for (const id of [...working.keys()]) ended(id)
      resolve()
    }
  })

  let hello!: (build: string) => void
  let noHello!: (error: NativeError) => void
  const ready = new Promise<{ build: string }>((resolve, reject) => {
    hello = (build) => resolve({ build })
    noHello = reject
  })
  // a connection nobody awaits yet must not become an unhandled rejection
  ready.catch(() => {})

  /** An idle process must not keep Node alive. */
  const hold = (busy: boolean): void => {
    const verb = busy ? "ref" : "unref"
    child[verb]?.()
    for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as { ref?(): void; unref?(): void } | null)?.[verb]?.()
  }
  const busy = (): boolean => pending.size > 0 || hostCalls.size > 0
  const rest = (): void => {
    if (!busy() && greeted) hold(false)
  }
  const settle = (id: number): Pending | undefined => {
    const call = pending.get(id)
    pending.delete(id)
    if (call) rest()
    return call
  }

  /** `sent` is what the calls already on their way are told, when it differs. */
  const fail = (reason: NativeError, sent: NativeError = reason): void => {
    if (closed) return
    closed = reason
    clearTimeout(helloTimer)
    noHello(reason)
    for (const abort of hostCalls.values()) abort.abort()
    hostCalls.clear()
    for (const id of [...pending.keys()]) settle(id)?.reject(sent)
    options.onClose?.(reason)
  }
  const abandon = (reason: NativeError): void => {
    fail(reason)
    child.kill("SIGKILL")
  }

  const helloTimer = setTimeout(() => abandon(new NativeError("UNAVAILABLE", "gora-core did not say hello in time")), options.helloTimeoutMs ?? 10_000)

  const receive = createFrameReader((head, body) => {
    if (closed) return
    if (head.t === "hello") {
      if (head.version !== version) {
        abandon(new NativeError("VERSION", `gora-core speaks protocol ${String(head.version)}, this server ${version}`))
        return
      }
      greeted = true
      clearTimeout(helloTimer)
      rest()
      hello(String(head.build ?? ""))
    } else if (head.t === "ok") {
      ended(Number(head.id))
      settle(Number(head.id))?.resolve({ value: head.r as never, body })
    } else if (head.t === "err") {
      ended(Number(head.id))
      settle(Number(head.id))?.reject(new NativeError(String(head.code), String(head.message)))
    } else if (head.t === "host") {
      void serve(Number(head.id), String(head.m), head.p, body)
    } else if (head.t === "hostCancel") {
      const abort = hostCalls.get(Number(head.id))
      hostCalls.delete(Number(head.id))
      abort?.abort()
      rest()
    } else if (head.t === "event") {
      const p = head.p as Record<string, unknown> | null
      const call = typeof p?.id === "number" ? pending.get(p.id) : undefined
      try {
        if (head.name === "progress") call?.onProgress?.(p!)
        else options.onEvent?.(String(head.name), p)
      } catch (error) {
        log(`event ${String(head.name)} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }, limits)

  child.stdout.on("data", (chunk: Buffer) => {
    if (closed) return
    try {
      receive(chunk)
    } catch (error) {
      abandon(new NativeError("CRASHED", `gora-core sent ${error instanceof Error ? error.message : String(error)}`))
    }
  })
  let line = ""
  child.stderr?.on("data", (chunk: Buffer) => {
    const lines = (line + chunk.toString("utf8")).split("\n")
    line = (lines.pop() ?? "").slice(-4000)
    for (const l of lines) if (l) log(l.slice(0, 4000))
  })
  // a write after the process is gone fails with EPIPE; the exit event tells the rest
  child.stdin.on("error", () => {})
  child.on("error", (error) => {
    fail(new NativeError("UNAVAILABLE", `gora-core could not be run: ${error.message}`))
    onExited()
  })
  child.on("exit", (code, signal) => {
    fail(new NativeError("CRASHED", `gora-core ended (${signal ?? code})`))
    onExited()
  })

  const send = (head: object, body?: Uint8Array): void => {
    for (const part of encodeFrame(head, body, limits)) child.stdin.write(part)
  }

  /** One call of `gora-core`; many run side by side. */
  const serve = async (id: number, name: string, params: unknown, body: Buffer): Promise<void> => {
    const abort = new AbortController()
    hostCalls.set(id, abort)
    hold(true)
    const refusal = (code: unknown, error: unknown) => ({ t: "hostErr", id, code: typeof code === "string" ? code : "HOST", message: error instanceof Error ? error.message : String(error) })
    let head: object
    let out: Uint8Array | undefined
    try {
      const answer = await hostScope.run({ calls: hostCalls, id }, async () => {
        if (!options.onHost) throw Object.assign(new Error(`Node has no handler ${name}`), { code: "NO_HANDLER" })
        return options.onHost(name, { params, body, signal: abort.signal })
      })
      head = { t: "hostOk", id, r: answer?.value ?? null }
      out = answer?.body
    } catch (error) {
      // what a call made by the handler was told is not true of the call that asked
      head = refusal(neverSent(error) ? undefined : (error as { code?: unknown } | null)?.code, error)
    }
    // cancelled or the process is gone: nobody waits
    if (!hostCalls.delete(id) || closed) return
    try {
      send(head, out)
    } catch (error) {
      send(refusal(error instanceof FrameError ? "TOO_LARGE" : "BAD_ANSWER", error))
    }
    rest()
  }

  return {
    ready,
    busy,
    kill: abandon,
    gone,
    unfinished(match) {
      const found = [...working.values()].filter((call) => match(call.method))
      return found.length ? Promise.all(found.map((call) => call.done)) : null
    },
    async call<T>(method: string, params: unknown = null, callOptions: CallOptions = {}): Promise<NativeReply<T>> {
      const { signal } = callOptions
      const scope = hostScope.getStore()
      const under = scope?.calls === hostCalls && hostCalls.has(scope.id) ? scope.id : undefined
      if (signal?.aborted) throw new NativeError("ABORTED", `${method} was aborted`)
      if (closed) throw unsent(closed)
      await ready.catch((error: NativeError) => { throw unsent(error) })
      if (closed) throw unsent(closed)
      if (signal?.aborted) throw new NativeError("ABORTED", `${method} was aborted`)
      const id = nextId++
      return new Promise<NativeReply<T>>((resolve, reject) => {
        const finish = (): void => {
          clearTimeout(timer)
          signal?.removeEventListener("abort", aborted)
        }
        const giveUp = (error: NativeError): void => {
          if (!settle(id)) return
          finish()
          if (!closed) send({ t: "cancel", id })
          reject(error)
        }
        const aborted = (): void => giveUp(new NativeError("ABORTED", `${method} was aborted`))
        const timeoutMs = callOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS
        const timer = setTimeout(() => giveUp(new NativeError("TIMEOUT", `${method} took over ${timeoutMs} ms`)), timeoutMs)
        signal?.addEventListener("abort", aborted, { once: true })
        pending.set(id, {
          resolve: (reply) => { finish(); resolve(reply) },
          reject: (error) => { finish(); reject(error) },
          onProgress: callOptions.onProgress,
        })
        hold(true)
        try {
          send({ t: "call", id, m: method, p: params, u: under }, callOptions.body)
          let end!: () => void
          working.set(id, { method, done: new Promise<void>((done) => { end = done }), end })
        } catch (error) {
          if (settle(id)) {
            finish()
            reject(new NativeError("TOO_LARGE", error instanceof Error ? error.message : String(error)))
          }
        }
      })
    },
    async close(graceMs = 2000): Promise<void> {
      // a call already sent may have done its work: `UNAVAILABLE` would say it was never started
      fail(new NativeError("UNAVAILABLE", "gora-core is being stopped"), new NativeError("CRASHED", "gora-core was stopped while it worked"))
      if (exited) return
      hold(true)
      child.stdin.end()
      const force = setTimeout(() => child.kill("SIGKILL"), graceMs)
      // the exit event is what reaps the process
      await gone
      clearTimeout(force)
    },
  }
}
