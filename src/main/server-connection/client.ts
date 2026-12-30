/**
 * Main-process tRPC client for the headless server (server-runtime slice S9,
 * plan §6.2 `client.ts`).
 *
 * Transport (mirrors src/server/http.ts):
 *   subscriptions → wsLink over `/trpc-ws`; the device token travels in the
 *                   first `connectionParams` message (`{token, protocolVersion}`)
 *   everything else → httpBatchStreamLink over `/trpc/*` with
 *                   `Authorization: Bearer` and `X-Gora-Protocol-Version`;
 *                   every result is delivered as soon as it is ready (a plain
 *                   httpBatchLink answers only when the SLOWEST call of the
 *                   batch is done), and the transcript-sized procedures of
 *                   HEAVY_SERVER_PATHS travel in a request of their own
 * Both links use superjson, like the desktop's own IPC link.
 *
 * The token is obtained through `getToken()` at request time and never stored
 * on the client object, logged or placed in a URL.
 *
 * State machine: connecting → connected | offline | unauthenticated |
 * version-mismatch. `probe()` drives it explicitly (GET /health, then
 * `runtime.whoami`); every forwarded call updates it from the error it got.
 */
import {
  createTRPCUntypedClient,
  createWSClient,
  httpBatchStreamLink,
  httpLink,
  splitLink,
  TRPCClientError,
  wsLink,
  type TRPCUntypedClient,
} from "@trpc/client"
import type { AnyRouter } from "@trpc/server"
import type { Unsubscribable } from "@trpc/server/observable"
import superjson from "superjson"
import WebSocketImpl from "ws"
import { SERVER_PROTOCOL_VERSION, type ServerHealth } from "../../shared/server-protocol"
import { HEAVY_SERVER_PATHS, WS_CLOSE_SERVICE_RESTART, WS_MUTATION_PATHS, isLargeQuery } from "../../shared/server-transport-paths"

export const PROTOCOL_VERSION_HEADER = "x-gora-protocol-version"
export const HEALTH_TIMEOUT_MS = 8_000
export { HEAVY_SERVER_PATHS, WS_CLOSE_SERVICE_RESTART, WS_MUTATION_PATHS }

/**
 * Mutations that legitimately run for minutes (git/gh work, worktree removal on a huge repo, LLM naming, big file
 * operations). They get the long limit: a 180 s TIMEOUT on a call the server keeps working on would invite a retry
 * that duplicates the work. They may share a streamed batch, only their time limit differs.
 */
export const LONG_MUTATION_PATHS: ReadonlySet<string> = new Set([
  "chats.archive",
  "chats.archiveBatch",
  "chats.restore",
  "chats.delete",
  "chats.forkSubChat",
  "chats.rollbackToMessage",
  "chats.generateCommitMessage",
  "chats.generateSubChatName",
  "chats.mergePr",
  "fileManager.copy",
  "fileManager.move",
  "fileManager.trash",
  "fileManager.purge",
  "fileManager.extract",
  "fileManager.restoreVersion",
  "fileManager.upload",
  "fileManager.download",
  // A message that waits behind the main chat's turn: a timeout here would send it a second time.
  "runs.start",
])

/** Long only because the server holds the answer: nothing flows meanwhile, so it says nothing about a busy stream. */
const HELD_MUTATION_PATHS: ReadonlySet<string> = new Set(["runs.start"])

/**
 * How long one call may take before it fails with a ServerCallTimeoutError (never an endless spinner). Ordinary
 * queries and mutations are short; heavy ones are given the time a big transfer over a slow tunnel needs.
 */
export const SERVER_CALL_TIMEOUT_MS = { query: 30_000, mutation: 180_000, heavy: 15 * 60_000 } as const
/**
 * An ordinary query or mutation still unanswered after this long is a suspect for a dead tunnel stream: the
 * client calls `onStall` (the connection then asks /health through the forward and replaces a silent ssh).
 */
export const SERVER_CALL_STALL_MS = 8_000
export type ServerCallTimeouts = { -readonly [K in keyof typeof SERVER_CALL_TIMEOUT_MS]?: number }

/** A forwarded call got no answer in time. The connection itself is not declared offline for it. */
export class ServerCallTimeoutError extends Error {
  override readonly name = "ServerCallTimeoutError"
  constructor(readonly path: string, readonly timeoutMs: number) {
    super(`The server did not answer ${path} within ${Math.round(timeoutMs / 1000)} s`)
  }
}

export type ServerConnectionState =
  | "connecting"
  | "connected"
  | "offline"
  | "unauthenticated"
  | "version-mismatch"

/** Why a forwarded call could not be answered by the server. */
export type ServerFailureKind = "offline" | "unauthenticated" | "version-mismatch"

export interface ServerClientOptions {
  /** `http://127.0.0.1:<port>` (loopback: directly or through the tunnel). */
  baseUrl: string
  protocolVersion?: number
  /** Read at request time; null while no token is known. */
  getToken: () => string | null
  /** When set, `probe()` refuses a server whose /health ids differ. */
  expected?: { serverId: string; profileId: string }
  fetch?: typeof fetch
  /** Per-call time limits; defaults are SERVER_CALL_TIMEOUT_MS. */
  callTimeoutMs?: ServerCallTimeouts
  /** A light call has been waiting for {@link SERVER_CALL_STALL_MS} (default) or a call timed out. */
  onStall?: (path: string) => void
  stallMs?: number
  WebSocket?: typeof WebSocketImpl
  log?: (message: string) => void
  onStateChange?: (state: ServerConnectionState, lastError: string | null) => void
}

export interface SubscriptionObserver {
  onStarted?: () => void
  onData: (value: unknown) => void
  onError: (error: unknown) => void
  onComplete?: () => void
}

export interface ServerClient {
  readonly baseUrl: string
  getState(): ServerConnectionState
  getLastError(): string | null
  /** The ids /health reported on the last successful probe. */
  getHealth(): ServerHealth | null
  onStateChange(listener: (state: ServerConnectionState, lastError: string | null) => void): () => void
  /** GET /health then `runtime.whoami`; resolves to the resulting state. */
  probe(): Promise<ServerConnectionState>
  query(path: string, input?: unknown, opts?: { signal?: AbortSignal }): Promise<unknown>
  mutation(path: string, input?: unknown, opts?: { signal?: AbortSignal }): Promise<unknown>
  subscription(path: string, input: unknown, observer: SubscriptionObserver): Unsubscribable
  /** Mark the server unreachable (e.g. the tunnel dropped). */
  markOffline(reason: string): void
  /** Heavy or long calls (big chat loads, file transfers, git work) currently in flight over the tunnel. */
  activeLongCalls?(): number
  /** When the server last announced a restart (WS close 1012); cleared once connected again. */
  getRestartNoticeAt(): number | null
  close(): Promise<void>
}

export interface ClassifiedClientError {
  kind: ServerFailureKind | "procedure"
  message: string
  /** tRPC error code for `kind: "procedure"`. */
  code: string | null
  /** `data` of the server's error shape (code, httpStatus, capability, cause…). */
  data: Record<string, unknown> | null
}

function responseStatusOf(error: TRPCClientError<AnyRouter>): number | null {
  const response = (error.meta as { response?: { status?: number } } | undefined)?.response
  return typeof response?.status === "number" ? response.status : null
}

function looksLikeNetworkFailure(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 6 && current; depth += 1) {
    const candidate = current as { name?: string; code?: string; message?: string; cause?: unknown }
    if (candidate.name === "AbortError" || candidate.name === "TimeoutError") return true
    if (
      typeof candidate.code === "string" &&
      /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|EAI_AGAIN)$/.test(
        candidate.code,
      )
    ) {
      return true
    }
    if (
      typeof candidate.message === "string" &&
      /fetch failed|network error|socket hang up|ECONNREFUSED|ECONNRESET|WebSocket closed|connection closed|Unable to connect/i.test(
        candidate.message,
      )
    ) {
      return true
    }
    current = candidate.cause
  }
  return false
}

/** Decide what a failed server call means for the connection. */
export function classifyClientError(error: unknown): ClassifiedClientError {
  if (error instanceof ServerCallTimeoutError) {
    return { kind: "procedure", message: error.message, code: "TIMEOUT", data: null }
  }
  if (error instanceof TRPCClientError) {
    const data = (error.data ?? null) as Record<string, unknown> | null
    const status = responseStatusOf(error)
    if (status === 426 || (typeof error.message === "string" && /protocol_version_mismatch/.test(error.message))) {
      return { kind: "version-mismatch", message: error.message, code: null, data }
    }
    if (data?.code === "UNAUTHORIZED" || status === 401) {
      return { kind: "unauthenticated", message: error.message, code: "UNAUTHORIZED", data }
    }
    if (!data && looksLikeNetworkFailure(error)) {
      return { kind: "offline", message: error.message, code: null, data: null }
    }
    if (data && typeof data.code === "string") {
      return { kind: "procedure", message: error.message, code: data.code, data }
    }
    if (looksLikeNetworkFailure(error)) {
      return { kind: "offline", message: error.message, code: null, data: null }
    }
    return { kind: "procedure", message: error.message, code: null, data }
  }
  if (looksLikeNetworkFailure(error)) {
    return { kind: "offline", message: error instanceof Error ? error.message : String(error), code: null, data: null }
  }
  return {
    kind: "procedure",
    message: error instanceof Error ? error.message : String(error),
    code: null,
    data: null,
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "")
}

function toWsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/^http/, "ws")}/trpc-ws`
}

export function createServerClient(options: ServerClientOptions): ServerClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl)
  const protocolVersion = options.protocolVersion ?? SERVER_PROTOCOL_VERSION
  const log = options.log ?? ((message: string) => console.log(message))
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const listeners = new Set<(state: ServerConnectionState, lastError: string | null) => void>()
  if (options.onStateChange) listeners.add(options.onStateChange)

  let state: ServerConnectionState = "connecting"
  let lastError: string | null = null
  let health: ServerHealth | null = null
  let closed = false
  let restartNoticeAt: number | null = null

  const setState = (next: ServerConnectionState, error: string | null) => {
    const changed = next !== state || error !== lastError
    state = next
    lastError = error
    if (!changed) return
    for (const listener of [...listeners]) {
      try {
        listener(next, error)
      } catch (listenerError) {
        console.error("[server-connection] state listener failed:", listenerError)
      }
    }
  }

  const headers = (): Record<string, string> => {
    const token = options.getToken()
    const result: Record<string, string> = { [PROTOCOL_VERSION_HEADER]: String(protocolVersion) }
    if (token) result.authorization = `Bearer ${token}`
    return result
  }

  const WS = options.WebSocket ?? WebSocketImpl
  // Subclass so the upgrade request carries the protocol header too; the
  // token itself only ever travels in the connectionParams message.
  class TunnelWebSocket extends WS {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers: { [PROTOCOL_VERSION_HEADER]: String(protocolVersion) } })
    }
  }

  const wsClient = createWSClient({
    url: toWsUrl(baseUrl),
    WebSocket: TunnelWebSocket as unknown as typeof WebSocket,
    connectionParams: () => {
      const token = options.getToken()
      return { token: token ?? "", protocolVersion: String(protocolVersion) }
    },
    lazy: { enabled: true, closeMs: 5_000 },
    retryDelayMs: (attempt) => Math.min(1_000 * 2 ** attempt, 30_000),
    onClose: (cause) => {
      if (cause && cause.code === 4401) setState("unauthenticated", "Device revoked by the server")
      else if (cause && cause.code === WS_CLOSE_SERVICE_RESTART && !closed) {
        restartNoticeAt = Date.now()
        setState("offline", "The server is restarting")
      }
    },
  })

  const httpOptions = {
    url: `${baseUrl}/trpc`,
    transformer: superjson,
    headers,
    fetch: fetchImpl as unknown as NonNullable<Parameters<typeof httpLink>[0]["fetch"]>,
  }

  const trpc: TRPCUntypedClient<AnyRouter> = createTRPCUntypedClient<AnyRouter>({
    links: [
      splitLink({
        // Keys go over the socket only while it is open: a call queued on a closed or reconnecting socket
        // waits for the reconnect (no timeout, backoff up to 30 s) and then runs, minutes late and without any
        // error. Over HTTP it fails fast with an offline error (the terminal shows its notice) or goes through.
        condition: (op) =>
          op.type === "subscription" || (WS_MUTATION_PATHS.has(op.path) && wsClient.connection?.state === "open"),
        true: wsLink({ client: wsClient, transformer: superjson }),
        false: splitLink({
          // a query whose input does not fit a URL goes as a POST of its own
          condition: isLargeQuery,
          true: httpLink({ ...httpOptions, methodOverride: "POST" }),
          false: splitLink({
            condition: (op) => HEAVY_SERVER_PATHS.has(op.path),
            true: httpLink({ ...httpOptions }),
            false: httpBatchStreamLink({ ...httpOptions, maxItems: 12 }),
          }),
        }),
      }),
    ],
  })

  const timeouts = { ...SERVER_CALL_TIMEOUT_MS, ...options.callTimeoutMs }
  let longCalls = 0
  const notifyStall = (path: string) => {
    try {
      options.onStall?.(path)
    } catch (error) {
      console.error("[server-connection] stall listener failed:", error)
    }
  }
  /**
   * Run one call with a time limit. tRPC's batch links drop an aborted operation's HTTP request only when EVERY
   * operation of the batch is aborted and never reject the aborted operation itself, so the limit is a race: the
   * caller gets the timeout error at once, the shared request is aborted when the others are done too, and the
   * neighbours of a hung call still answer.
   */
  function withTimeout<T>(
    kind: "query" | "mutation",
    path: string,
    opts: { signal?: AbortSignal } | undefined,
    run: (opts: { signal: AbortSignal }) => Promise<T>,
  ): Promise<T> {
    const limit = HEAVY_SERVER_PATHS.has(path) || (kind === "mutation" && LONG_MUTATION_PATHS.has(path)) ? timeouts.heavy : timeouts[kind]
    const timer = new AbortController()
    const signal = opts?.signal ? AbortSignal.any([opts.signal, timer.signal]) : timer.signal
    const light = limit === timeouts[kind] && options.onStall !== undefined
    const stallMs = options.stallMs ?? SERVER_CALL_STALL_MS
    const long = HEAVY_SERVER_PATHS.has(path) || (kind === "mutation" && LONG_MUTATION_PATHS.has(path) && !HELD_MUTATION_PATHS.has(path))
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      if (long) longCalls -= 1
    }
    if (long) longCalls += 1
    return new Promise<T>((resolve, reject) => {
      const stall = light && stallMs < limit ? setTimeout(() => notifyStall(path), stallMs) : null
      const handle = setTimeout(() => {
        timer.abort()
        finish()
        if (light) notifyStall(path)
        reject(new ServerCallTimeoutError(path, limit))
      }, limit)
      const done = () => { clearTimeout(handle); if (stall) clearTimeout(stall); finish() }
      run({ signal }).then(
        (value) => { done(); resolve(value) },
        (error: unknown) => { done(); reject(error) },
      )
    })
  }

  /** Reflect a failed call in the connection state (never the input or token). */
  const noteFailure = (error: unknown): ClassifiedClientError => {
    const classified = classifyClientError(error)
    switch (classified.kind) {
      case "offline":
        setState("offline", classified.message)
        break
      case "unauthenticated":
        setState("unauthenticated", "The server no longer accepts this device's token")
        break
      case "version-mismatch":
        setState("version-mismatch", classified.message)
        break
      case "procedure":
        break
    }
    return classified
  }

  const noteSuccess = () => {
    restartNoticeAt = null
    if (state !== "connected") setState("connected", null)
  }

  async function probe(): Promise<ServerConnectionState> {
    if (closed) return state
    if (state !== "connected") setState("connecting", lastError)
    let response: Response
    try {
      response = await fetchImpl(`${baseUrl}/health`, {
        headers: { [PROTOCOL_VERSION_HEADER]: String(protocolVersion) },
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      })
    } catch (error) {
      setState("offline", `Server unreachable: ${error instanceof Error ? error.message : String(error)}`)
      return state
    }
    if (response.status === 426) {
      setState("version-mismatch", "The server speaks another protocol version than this Gora")
      return state
    }
    if (!response.ok) {
      setState("offline", `Server health check failed with HTTP ${response.status}`)
      return state
    }
    let body: ServerHealth
    try {
      body = (await response.json()) as ServerHealth
    } catch {
      setState("offline", "Server health check returned an unreadable document")
      return state
    }
    if (body.protocolVersion !== protocolVersion) {
      setState(
        "version-mismatch",
        `The server speaks protocol ${String(body.protocolVersion)}, this Gora speaks ${protocolVersion}`,
      )
      return state
    }
    if (options.expected && (body.serverId !== options.expected.serverId || body.profileId !== options.expected.profileId)) {
      setState(
        "offline",
        `A different server answered (${body.serverId}/${body.profileId}); expected ${options.expected.serverId}/${options.expected.profileId}`,
      )
      return state
    }
    health = body
    if (!options.getToken()) {
      setState("unauthenticated", "No device token is stored for this server")
      return state
    }
    try {
      await trpc.query("runtime.whoami")
      noteSuccess()
    } catch (error) {
      const classified = noteFailure(error)
      if (classified.kind === "procedure") {
        setState("offline", `runtime.whoami failed: ${classified.message}`)
      }
    }
    return state
  }

  return {
    baseUrl,
    getState: () => state,
    getLastError: () => lastError,
    getHealth: () => health,
    onStateChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    probe,
    async query(path, input, opts) {
      try {
        const result = await withTimeout("query", path, opts, (callOpts) => trpc.query(path, input, callOpts))
        noteSuccess()
        return result
      } catch (error) {
        noteFailure(error)
        throw error
      }
    },
    async mutation(path, input, opts) {
      try {
        const result = await withTimeout("mutation", path, opts, (callOpts) => trpc.mutation(path, input, callOpts))
        noteSuccess()
        return result
      } catch (error) {
        noteFailure(error)
        throw error
      }
    },
    subscription(path, input, observer) {
      return trpc.subscription(path, input, {
        onStarted: () => {
          noteSuccess()
          observer.onStarted?.()
        },
        onData: observer.onData,
        onError: (error) => {
          noteFailure(error)
          observer.onError(error)
        },
        onComplete: observer.onComplete,
      })
    },
    markOffline(reason) {
      setState("offline", reason)
    },
    activeLongCalls: () => longCalls,
    getRestartNoticeAt: () => restartNoticeAt,
    async close() {
      closed = true
      try {
        await wsClient.close()
      } catch (error) {
        log(`[server-connection] closing the WebSocket failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
}
