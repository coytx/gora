/**
 * The web build's tRPC link: replaces `ipcLink` (trpc-electron) of src/renderer/lib/trpc.ts.
 *
 * The renderer is typed against the desktop router (RendererRouter) and the Electron main process decides where a
 * procedure runs. In a browser this link takes that role (route classes: ./route-decisions.ts):
 *
 *   published by gora-server   queries and mutations: httpBatchStreamLink to /trpc, subscriptions: wsLink to /trpc-ws,
 *                              both with superjson and the device token (Authorization header; WS connectionParams)
 *   alias                      the same call under the server's name (runtimeTarget.team.* is runtime.team.*)
 *   client                     answered in the browser (./client-handlers.ts)
 *   hide                       PRECONDITION_FAILED, data.cause WEB_UNAVAILABLE
 *
 * Failures of the transport are turned into the desktop facade's SERVER_OFFLINE / SERVER_UNAUTHENTICATED errors.
 */
import { createWSClient, httpBatchStreamLink, httpLink, splitLink, wsLink, type Operation, type TRPCLink, type TRPCWebSocketClient } from "@trpc/client"
import type { AnyRouter } from "@trpc/server"
import { observable, type Observable } from "@trpc/server/observable"
import superjson from "superjson"
import { HEAVY_SERVER_PATHS, WS_CLOSE_SERVICE_RESTART, WS_MUTATION_PATHS, isLargeQuery } from "../shared/server-transport-paths"
import type { ClientHandler } from "./client-handlers"
import { WEB_ROUTE_DECISIONS, WEB_UNAVAILABLE, type WebDecision } from "./route-decisions"
import { toRendererError, webClientError, classifyTransportError, type TransportFailure } from "./errors"
import { authHeaders, type WebLogin } from "./session"

export interface WebLinkOptions {
  /** The server origin; empty means this page's origin (the dev server / serve script proxies /trpc and /trpc-ws). */
  baseUrl?: string
  getLogin: () => WebLogin | null
  clientHandlers: Record<string, ClientHandler>
  decisions?: Readonly<Record<string, WebDecision>>
  /** Called on every transport failure and on every answer (the target status follows it). */
  onTransport?: (event: { kind: "ok" } | { kind: TransportFailure; message: string }) => void
  /** Tests replace the HTTP/WebSocket transport. */
  transport?: TRPCLink<AnyRouter>
  fetch?: typeof fetch
}

export interface WebLink {
  link: TRPCLink<AnyRouter>
  /** Close the WebSocket (logout). */
  close(): void
}

const PROTOCOL_VERSION = 1

function wsUrlOf(baseUrl: string): string {
  const origin = baseUrl || (typeof location !== "undefined" ? location.origin : "http://localhost")
  return `${origin.replace(/^http/, "ws")}/trpc-ws`
}

function createTransport(options: WebLinkOptions): { link: TRPCLink<AnyRouter>; close: () => void } {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "")
  let wsClient: TRPCWebSocketClient | null = null
  const getWs = (): TRPCWebSocketClient => {
    wsClient ??= createWSClient({
      url: wsUrlOf(baseUrl),
      // Evaluated on every (re)connect: a re-login or a token change is picked up without a reload.
      connectionParams: () => {
        const login = options.getLogin()
        // Cookie mode: no token (the HttpOnly cookie rides on the upgrade), the csrf value proves the page is ours.
        return { token: login?.token ?? "", ...(login?.csrf ? { csrf: login.csrf } : {}), protocolVersion: String(login?.protocolVersion ?? PROTOCOL_VERSION) }
      },
      // Connect on first use, then stay connected; retry with the default backoff.
      lazy: { enabled: true, closeMs: 0 },
      retryDelayMs: (attempt) => Math.min(1_000 * 2 ** attempt, 30_000),
      onClose: (cause) => {
        if (cause?.code === 4401) options.onTransport?.({ kind: "unauthenticated", message: "token rejected" })
        else if (cause?.code === WS_CLOSE_SERVICE_RESTART) options.onTransport?.({ kind: "offline", message: "the server is restarting" })
        else if (cause?.code !== 1000) options.onTransport?.({ kind: "offline", message: `socket closed (${cause?.code ?? "?"})` })
      },
      onOpen: () => options.onTransport?.({ kind: "ok" }),
    })
    return wsClient
  }
  const httpOptions = {
    url: `${baseUrl}/trpc`,
    transformer: superjson,
    maxURLLength: 4_000,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    headers: () => authHeaders(options.getLogin(), PROTOCOL_VERSION),
  }
  // Same split as the desktop's ServerClient (src/main/server-connection/client.ts): subscriptions and terminal keystrokes
  // on the socket, transcript-sized calls in a request of their own, everything else in a streamed batch.
  const link = splitLink<AnyRouter>({
    condition: (op) => op.type === "subscription" || (WS_MUTATION_PATHS.has(op.path) && getWs().connection?.state === "open"),
    true: (runtime) => wsLink<AnyRouter>({ client: getWs(), transformer: superjson })(runtime),
    false: splitLink<AnyRouter>({
      // a query whose input does not fit a URL goes as a POST of its own
      condition: isLargeQuery,
      true: httpLink<AnyRouter>({ ...httpOptions, methodOverride: "POST" }),
      false: splitLink<AnyRouter>({
        condition: (op) => HEAVY_SERVER_PATHS.has(op.path),
        true: httpLink<AnyRouter>(httpOptions),
        false: httpBatchStreamLink<AnyRouter>({ ...httpOptions, maxItems: 12 }),
      }),
    }),
  })
  return { link, close: () => { wsClient?.close(); wsClient = null } }
}

const noNext = () => {
  throw new Error("terminating link")
}

function mapErrors(source: Observable<any, any>, options: WebLinkOptions): Observable<any, any> {
  return observable((emit) => {
    const subscription = source.subscribe({
      next(value) {
        options.onTransport?.({ kind: "ok" })
        emit.next(value)
      },
      error(error) {
        const failure = classifyTransportError(error)
        if (failure) options.onTransport?.({ kind: failure.kind, message: failure.message })
        emit.error(toRendererError(error) as never)
      },
      complete: () => emit.complete(),
    })
    return () => subscription.unsubscribe()
  })
}

function runClientHandler(op: Operation, handler: ClientHandler | undefined, name: string): Observable<any, any> {
  return observable((emit) => {
    if (!handler || handler.type !== op.type) {
      emit.error(webClientError("WEB_UNAVAILABLE", `No web handler ${name} for ${op.type} ${op.path}`))
      return () => {}
    }
    if (handler.type === "subscription") {
      emit.next({ result: { type: "started" }, context: op.context })
      return handler.run(op.input, {
        next: (value) => emit.next({ result: { type: "data", data: value }, context: op.context }),
        error: (error) => emit.error(error as never),
      })
    }
    let cancelled = false
    Promise.resolve()
      .then(() => handler.run(op.input))
      .then(
        (data) => {
          if (cancelled) return
          emit.next({ result: { type: "data", data }, context: op.context })
          emit.complete()
        },
        (error) => {
          if (!cancelled) emit.error(error as never)
        },
      )
    return () => {
      cancelled = true
    }
  })
}

function hidden(op: Operation, decision: Extract<WebDecision, { kind: "hide" }>): Observable<any, any> {
  return observable((emit) => {
    if (op.type === "subscription") {
      // A hidden feed is an empty feed (the preview host's event streams): it starts and never delivers.
      emit.next({ result: { type: "started" }, context: op.context })
      return () => {}
    }
    emit.error(webClientError(WEB_UNAVAILABLE, `${op.path} is not available in the web version`, { path: op.path, phase: decision.phase, reason: decision.reason }))
    return () => {}
  })
}

export function createWebLink(options: WebLinkOptions): WebLink {
  const decisions = options.decisions ?? WEB_ROUTE_DECISIONS
  const owned = options.transport ? null : createTransport(options)
  const transport = options.transport ?? owned!.link
  const link: TRPCLink<AnyRouter> = (runtime) => {
    const remote = transport(runtime)
    return ({ op }) => {
      const decision = decisions[op.path]
      if (!decision) return mapErrors(remote({ op, next: noNext }), options)
      if (decision.kind === "alias") return mapErrors(remote({ op: { ...op, path: decision.to }, next: noNext }), options)
      if (decision.kind === "client") return runClientHandler(op, options.clientHandlers[decision.handler], decision.handler)
      return hidden(op, decision)
    }
  }
  return { link, close: () => owned?.close() }
}
