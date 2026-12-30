/**
 * Loopback HTTP + WebSocket transport of the headless server (server-runtime
 * slice S7, plan §3.2 step 5 / §3.3).
 *
 * One `http.createServer`:
 *   GET  /health        unauthenticated liveness document (ids only)
 *   POST /bootstrap     one-time device bootstrap (`./bootstrap.ts`)
 *   *    /trpc/<path>   @trpc/server standalone adapter; the bearer token is
 *                       resolved to a device identity (or, for `gat_` tokens,
 *                       a scoped agent identity) in createContext or the
 *                       request ends with 401 before any procedure runs
 *   WS   /trpc-ws       @trpc/server ws adapter; the token travels in the
 *                       first `connectionParams` message, never in the URL;
 *                       a connection without a valid token is answered with
 *                       UNAUTHORIZED and closed
 *   *    /assets/:id, /uploads  token required, then `./assets.ts` (Range
 *                       downloads) and `./uploads.ts` (resumable uploads), S15
 *   * + WS /preview/<port>/...  token + projects area, then `./preview-http.ts`
 *                       (dev-server proxy to the server's loopback)
 *
 * Protocol version: an `X-Gora-Protocol-Version` header (HTTP, WS upgrade) or
 * `connectionParams.protocolVersion` (WS) that differs from the server's is a
 * 426-style refusal. Revoking a device closes its live WS connections (4401).
 */
import { withHttpCompression } from "./http-compress"
import { AUTOMATION_HOOK_PREFIX } from "../shared/automations/types"
import { TELEGRAM_HOOK_PREFIX } from "./telegram-http"
import { PLUGIN_OAUTH_PREFIX } from "./plugin-oauth-http"
import { WHATSAPP_HOOK_PREFIX } from "./whatsapp-http"
import type { AnyRouter } from "@trpc/server"
import { TRPCError } from "@trpc/server"
import { createHTTPHandler } from "@trpc/server/adapters/standalone"
import { applyWSSHandler } from "@trpc/server/adapters/ws"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { Duplex } from "node:stream"
import { WebSocketServer, type WebSocket } from "ws"
import { SERVER_PROTOCOL_VERSION, type ServerHealth } from "../shared/server-protocol"
import {
  createDeviceContext,
  parseBearerToken,
  resolveCallerIdentity,
  type AgentTokenAuthenticator,
  type LockedAssistantTokenAuthenticator,
  type DeviceRegistry,
} from "./auth"
import { isModelApiPath } from "./model-api-http"
import { isLockedAssistantToken } from "./locked-assistant-tokens"
import { TICKETS_PATH, type WebTickets } from "./web-tickets"
import { decideDeviceHttpPath, permissionsOf, type DevicePermissions, type DeviceRole } from "../shared/device-roles"
import { deviceRoleForbidden } from "../main/lib/trpc/device-access"
import { attachSocket } from "../main/lib/terminal/backpressure"
import type { VoicePathHandler } from "./voice-http"
import type { WebTransport } from "./web/web-http"

export const PROTOCOL_VERSION_HEADER = "x-gora-protocol-version"
export const TRPC_HTTP_PREFIX = "/trpc/"
export const TRPC_WS_PATH = "/trpc-ws"
export const VOICE_STREAM_WS_PATH = "/voice/transcribe/stream"
/** Application close code sent to a device's sockets when it is revoked. */
export const WS_CLOSE_REVOKED = 4401
/** Standard "Service Restart" close code: clients reconnect with backoff instead of reporting an outage. */
export const WS_CLOSE_SERVICE_RESTART = 1012
/** The owner closed this device's sessions ("disconnect now"); the pairing stays and the client may reconnect. */
export const WS_CLOSE_DISCONNECTED = 4408
/** The device's role changed: its subscriptions restart under the new role when it reconnects. */
export const WS_CLOSE_ACCESS_CHANGED = 4409
/** Authenticated non-tRPC paths: the token is checked first, then the mounted handler (404 without one). */
/** Speech; unlike the reserved paths it also takes a lock-screen token. */
const VOICE_PREFIX = "/voice"
const RESERVED_AUTHENTICATED_PREFIXES = ["/assets", "/uploads", "/executor", "/files", "/models", "/updates", "/vault-objects", "/preview", "/installer"]
/** Dev-server preview (`./preview-http.ts`): HTTP through the reserved paths above, WebSocket upgrades on the same path. */
const PREVIEW_PREFIX = "/preview"

/** The device behind an authenticated non-tRPC request, with its current role. */
export interface ReservedPathCaller {
  deviceId: string
  role: DeviceRole
  permissions: DevicePermissions
}

/**
 * Handler of an authenticated non-tRPC path; the transport has already
 * accepted the token and the role's rule for the path prefix. Handlers that
 * take paths (`/files`) also check them against `caller.permissions`.
 */
export type ReservedPathHandler = (req: IncomingMessage, res: ServerResponse, pathname: string, caller?: ReservedPathCaller) => Promise<void>

/** One live WebSocket session, as the device list shows it. */
export interface LiveSession {
  id: string
  /** "device" sessions carry the device id; agent and lock-screen token sessions their token id. */
  kind: "device" | "agent"
  ownerId: string
  connectedAt: number
  remoteAddress: string | null
  userAgent: string | null
}

export interface ServerHttpOptions {
  router: AnyRouter
  registry: DeviceRegistry
  /**
   * Scoped agent tokens (`./agent-tokens.ts`); without it `gat_` tokens are
   * refused. Agent tokens reach tRPC only (never the reserved paths below).
   */
  agentTokens?: AgentTokenAuthenticator & {
    onRevoked?: (listener: (tokenId: string) => void) => () => void
  }
  /** A phone's lock-screen tokens (`./locked-assistant-tokens.ts`); without it `gla_` tokens are refused. */
  lockedAssistantTokens?: LockedAssistantTokenAuthenticator & {
    onRevoked?: (listener: (tokenId: string) => void) => () => void
  }
  health: () => ServerHealth
  bootstrap: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  /** `POST /internal/pair/consume` (loopback + shared secret); phone pairing. */
  internalPair?: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  /** `POST /internal/invite/exchange` (loopback + shared secret): an invitation code becomes a short pairing code (`./invites.ts`). */
  internalInvite?: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  /** `GET /assets/:id` (S15, `./assets.ts`). */
  assets?: ReservedPathHandler
  /** `/uploads` resumable uploads (S15, `./uploads.ts`). */
  uploads?: ReservedPathHandler
  /** Public-key pairing only; native Mac owner approval remains separate. */
  executor?: ReservedPathHandler
  /** `GET /files/raw|thumb` of the file manager (`./file-manager/http.ts`). */
  files?: ReservedPathHandler
  /** `GET /models/<file>`: offline models for devices (`./models.ts`). */
  models?: ReservedPathHandler
  /** `GET /installer/image-info|image`: this server's own image for installing a second server; owner devices only (`./server-image-http.ts`). */
  serverImage?: ReservedPathHandler
  /** `GET /updates/<product>/<channel>/<version>/<file>`: signed release artifacts (`./updates-http.ts`). */
  updates?: ReservedPathHandler
  /** `POST /hooks/automations/<token>`: an automation's incoming webhook; the token in the path is its only credential. */
  automationHook?: ReservedPathHandler
  /** `POST /telegram/<secretPath>`: the Telegram webhook (`./telegram-http.ts`), its own secret path and header decide. */
  telegramHook?: ReservedPathHandler
  /** `GET /plugin-oauth/callback`: where a plugin's OAuth provider sends the browser back (`./plugin-oauth-http.ts`); the one-use `state` decides. */
  pluginOauth?: ReservedPathHandler
  /** `/whatsapp/webhook`: Meta's WhatsApp Business webhook (`./whatsapp-http.ts`): the verify token and the app-secret signature decide. */
  whatsappHook?: ReservedPathHandler
  /** `/v1/models` and `/v1/chat/completions` (`./model-api-http.ts`); it checks its own bearer keys. */
  modelApi?: ReservedPathHandler
  /** `POST /v1/scanner-gaps[/example]`: public, only mounted on a vendor server (`./scanner-gaps-http.ts`). */
  scannerGaps?: ReservedPathHandler
  /** Raw vault ciphertext segments (`./vault-objects-http.ts`). */
  vaultObjects?: ReservedPathHandler
  /**
   * `/preview/<port>/...` dev-server proxy (`./preview-http.ts`): HTTP requests
   * and WebSocket upgrades, device tokens whose role holds the projects area
   * (upgrades need it at full). Its upgraded sockets close with the device.
   */
  preview?: {
    http: ReservedPathHandler
    upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer, caller?: { permissions?: { memberId?: string } }) => Promise<void>
  }
  /**
   * `/voice/*` speech (`./voice-http.ts`): a device token, or a phone's
   * lock-screen token (`gla_`, transcribe/synthesize only). Agent tokens never.
   */
  voice?: VoicePathHandler
  /** `WS /voice/transcribe/stream` streaming ASR (`./voice-transcribe-stream.ts`); device or lock-screen token. */
  voiceStream?: (ws: WebSocket, identity: ReturnType<typeof resolveCallerIdentity>) => void
  /**
   * Browser access (`./web/`): the static app, `/web/*` login, and the cookie session as a second way to present a device.
   * Absent = the server is exactly as before (cookies are ignored, nothing under /app, /web).
   */
  web?: WebTransport
  /** Short-lived URL tickets for page elements that cannot send a header (`./web-tickets.ts`); without it `POST /tickets` is a 404. */
  tickets?: WebTickets
  protocolVersion?: number
  log?: (message: string) => void
  /** WS keep-alive ping interval (default 30 s); tests shorten it. */
  keepAliveMs?: number
}

export interface ServerHttp {
  server: Server
  wss: WebSocketServer
  /** Live authenticated WS connections, optionally of one device. */
  connectionCount(deviceId?: string): number
  /** Live WS sessions (devices and tokens), oldest first. */
  listSessions(): LiveSession[]
  /** Close a device's live WS sessions without revoking it; returns how many were closed. */
  disconnectDevice(deviceId: string): number
  /** Close every connection (WS first), then the listener. */
  close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    "Cache-Control": "no-store",
    ...headers,
  })
  res.end(payload)
}

function pathnameOf(req: IncomingMessage): string | null {
  try {
    return new URL(req.url ?? "/", "http://localhost").pathname
  } catch {
    return null
  }
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : value
}

/** True when the header is present and names another protocol version. */
function protocolMismatch(received: string | undefined, expected: number): boolean {
  if (received === undefined) return false
  return received.trim() !== String(expected)
}

function protocolMismatchError(expected: number, received: unknown): TRPCError {
  return new TRPCError({
    code: "PRECONDITION_FAILED",
    message: `protocol_version_mismatch: server speaks ${expected}, client sent ${String(received)}`,
  })
}

function rejectUpgrade(socket: Duplex, status: number, reason: string, headers: string[] = []): void {
  socket.write(
    [`HTTP/1.1 ${status} ${reason}`, "Connection: close", "Content-Length: 0", ...headers, "", ""].join("\r\n"),
  )
  socket.destroy()
}

export function createServerHttp(options: ServerHttpOptions): ServerHttp {
  const protocolVersion = options.protocolVersion ?? SERVER_PROTOCOL_VERSION
  const log = options.log ?? ((message: string) => console.log(message))
  const { registry } = options

  // ── Live WS connections per device (closed on revocation) ────────────────
  const connections = new Map<string, Set<WebSocket>>()
  const sessionInfo = new WeakMap<WebSocket, LiveSession>()
  let sessionSeq = 0
  const track = (deviceId: string, socket: WebSocket, req?: IncomingMessage): void => {
    let set = connections.get(deviceId)
    if (!set) {
      set = new Set()
      connections.set(deviceId, set)
    }
    if (set.has(socket)) return
    set.add(socket)
    const agent = deviceId.startsWith("agent:")
    const userAgent = req ? headerValue(req, "user-agent") : undefined
    sessionInfo.set(socket, {
      id: `s${++sessionSeq}`,
      kind: agent ? "agent" : "device",
      ownerId: agent ? deviceId.slice("agent:".length) : deviceId,
      connectedAt: Date.now(),
      remoteAddress: req?.socket?.remoteAddress ?? null,
      // Bounded and printable only: it is shown in the device list.
      userAgent: userAgent ? userAgent.replace(/[^\x20-\x7e]/g, "").slice(0, 160) : null,
    })
    socket.once("close", () => {
      const current = connections.get(deviceId)
      if (!current) return
      current.delete(socket)
      if (current.size === 0) connections.delete(deviceId)
    })
  }
  /** Sockets bound to a device that are not its own tRPC sessions: its lock-screen token's tRPC and voice streams. */
  const boundSockets = new Map<string, Set<WebSocket>>()
  const bind = (deviceId: string, socket: WebSocket): void => {
    let set = boundSockets.get(deviceId)
    if (!set) {
      set = new Set()
      boundSockets.set(deviceId, set)
    }
    set.add(socket)
    socket.once("close", () => {
      const current = boundSockets.get(deviceId)
      if (!current) return
      current.delete(socket)
      if (current.size === 0) boundSockets.delete(deviceId)
    })
  }
  /** Close politely, then cut a peer that does not answer the close within 2 s. */
  const closeSocket = (socket: WebSocket, code: number, reason: string): void => {
    try {
      socket.close(code, reason)
    } catch {
      socket.terminate()
      return
    }
    setTimeout(() => {
      if (socket.readyState !== socket.CLOSED) socket.terminate()
    }, 2_000).unref?.()
  }
  /** Upgraded preview pipes (raw sockets, not ws): cut when their device is revoked, disconnected or changes role. */
  const previewSockets = new Map<string, Set<Duplex>>()
  const bindPreview = (deviceId: string, socket: Duplex): void => {
    let set = previewSockets.get(deviceId)
    if (!set) {
      set = new Set()
      previewSockets.set(deviceId, set)
    }
    set.add(socket)
    socket.once("close", () => {
      const current = previewSockets.get(deviceId)
      if (!current) return
      current.delete(socket)
      if (current.size === 0) previewSockets.delete(deviceId)
    })
  }
  const cutPreviewSockets = (deviceId: string): void => {
    for (const socket of [...(previewSockets.get(deviceId) ?? [])]) socket.destroy()
  }
  const closeDeviceSockets = (deviceId: string, code: number, reason: string): number => {
    const own = [...(connections.get(deviceId) ?? [])]
    const bound = [...(boundSockets.get(deviceId) ?? [])]
    for (const socket of [...own, ...bound]) closeSocket(socket, code, reason)
    cutPreviewSockets(deviceId)
    return own.length
  }
  const unsubscribeAccessChanged = registry.onAccessChanged((deviceId) => {
    const closed = closeDeviceSockets(deviceId, WS_CLOSE_ACCESS_CHANGED, "access changed")
    if (closed > 0) log(`[server] Device ${deviceId} role changed; closing ${closed} connection(s)`)
  })
  const unsubscribeRevoked = registry.onRevoked((deviceId) => {
    cutPreviewSockets(deviceId)
    const sockets = connections.get(deviceId)
    const bound = boundSockets.get(deviceId)
    if ((!sockets || sockets.size === 0) && (!bound || bound.size === 0)) return
    log(`[server] Device ${deviceId} revoked; closing ${(sockets?.size ?? 0) + (bound?.size ?? 0)} connection(s)`)
    for (const socket of [...(sockets ?? []), ...(bound ?? [])]) {
      try {
        socket.close(WS_CLOSE_REVOKED, "device revoked")
      } catch {
        socket.terminate()
      }
    }
  })

  const closeAgentSockets = (tokenId: string) => {
    const sockets = new Set([...(connections.get(`agent:${tokenId}`) ?? []), ...(boundSockets.get(`agent:${tokenId}`) ?? [])])
    if (sockets.size === 0) return
    log(`[server] Locked-assistant token ${tokenId} revoked; closing ${sockets.size} connection(s)`)
    for (const socket of [...sockets]) {
      try {
        socket.close(WS_CLOSE_REVOKED, "token revoked")
      } catch {
        socket.terminate()
      }
    }
  }
  const unsubscribeLockedRevoked = options.lockedAssistantTokens?.onRevoked?.(closeAgentSockets) ?? (() => {})

  const unsubscribeAgentRevoked =
    options.agentTokens?.onRevoked?.((tokenId) => {
      const key = `agent:${tokenId}`
      const sockets = connections.get(key)
      if (!sockets || sockets.size === 0) return
      log(`[server] Agent token ${tokenId} revoked; closing ${sockets.size} connection(s)`)
      for (const socket of [...sockets]) {
        try {
          socket.close(WS_CLOSE_REVOKED, "agent token revoked")
        } catch {
          socket.terminate()
        }
      }
    }) ?? (() => {})

  /**
   * The credential a request presents: its Bearer token, or - with the web module on and no Authorization header - the token of
   * the browser's cookie session (still valid: not revoked, not past its idle or absolute limit). Origin and csrf were judged by
   * `web.guardCookieRequest` before the request got here.
   */
  const requestToken = (req: IncomingMessage): string | null => {
    const bearer = parseBearerToken(req.headers.authorization)
    if (bearer || !options.web) return bearer
    const cookie = options.web.cookieToken(req)
    return cookie && options.web.authenticateCookie(cookie) ? cookie : null
  }
  const byCookie = (req: IncomingMessage): boolean => Boolean(options.web && !req.headers.authorization && options.web.cookieToken(req))

  const logError = (type: string, path: string | undefined, error: TRPCError): void => {
    // Codes and paths only: never headers, inputs or tokens.
    log(`[server] ${type} ${path ?? "(connection)"} -> ${error.code}`)
  }

  // ── HTTP: /trpc/* ────────────────────────────────────────────────────────
  const trpcHandler = createHTTPHandler({
    router: options.router,
    basePath: TRPC_HTTP_PREFIX,
    // a query with a large input arrives as a POST (see `isLargeQuery`): a URL cannot hold it
    allowMethodOverride: true,
    createContext: ({ req }) => {
      const identity = resolveCallerIdentity(registry, options.agentTokens, requestToken(req), options.lockedAssistantTokens)
      return createDeviceContext(identity, registry)
    },
    responseMeta: ({ errors }) =>
      errors.some((error) => error.code === "UNAUTHORIZED")
        ? { headers: { "www-authenticate": "Bearer" } }
        : {},
    onError: ({ type, path, error }) => logError(type, path, error),
  })

  // ── WS: /trpc-ws ─────────────────────────────────────────────────────────
  const wss = new WebSocketServer({ noServer: true })
  applyWSSHandler({
    wss,
    router: options.router,
    keepAlive: { enabled: true, pingMs: options.keepAliveMs ?? 30_000, pongWaitMs: 5_000 },
    createContext: ({ req, res: socket, info }) => {
      const params = info.connectionParams
      if (params && params.protocolVersion !== undefined && protocolMismatch(params.protocolVersion, protocolVersion)) {
        throw protocolMismatchError(protocolVersion, params.protocolVersion)
      }
      // A browser sends no token: its cookie (the upgrade's Origin was checked) plus the csrf value in the connection params.
      let token: string | null = typeof params?.token === "string" && params.token ? params.token : null
      if (!token && options.web) {
        const cookie = options.web.cookieToken(req)
        if (cookie && options.web.csrfValid(cookie, typeof params?.csrf === "string" ? params.csrf : undefined) && options.web.authenticateCookie(cookie)) token = cookie
      }
      const identity = resolveCallerIdentity(registry, options.agentTokens, token, options.lockedAssistantTokens)
      if (identity.kind === "device") track(identity.deviceId, socket, req)
      else if (identity.kind === "agent") {
        track(`agent:${identity.tokenId}`, socket, req)
        if (identity.deviceId) bind(identity.deviceId, socket)
      }
      // The socket rides on the context so streams (terminal output) can read its send buffer.
      return attachSocket(createDeviceContext(identity, registry), socket)
    },
    onError: ({ type, path, error }) => logError(type, path, error),
  })

  /** 403 with the role error (same `cause` as tRPC) when the role does not open `prefix`. */
  const allowReservedPath = (res: ServerResponse, role: DeviceRole, prefix: string, method: string | undefined, pathname?: string): boolean => {
    const decision = decideDeviceHttpPath(role, prefix, method, pathname)
    if (decision.allowed) return true
    const error = deviceRoleForbidden(role, decision.reason, decision.area)
    sendJson(res, 403, { error: "forbidden", cause: "DEVICE_ROLE_FORBIDDEN", reason: decision.reason, area: decision.area, role: role.preset, message: error.message })
    return false
  }

  // ── WS: /voice/transcribe/stream (streaming ASR) ─────────────────────────
  const voiceStreamWss = options.voiceStream ? new WebSocketServer({ noServer: true }) : null

  const server = createServer((req, res) => {
    options.tickets?.prepare(req)
    const pathname = pathnameOf(req)
    if (pathname === null) {
      sendJson(res, 400, { error: "bad_request" })
      return
    }

    if (pathname === "/health") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" })
        return
      }
      const payload = JSON.stringify(options.health())
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(payload)),
        "Cache-Control": "no-store",
      })
      res.end(req.method === "HEAD" ? undefined : payload)
      return
    }

    if (options.web?.owns(pathname)) {
      options.web.handle(req, res, pathname).catch((error) => {
        console.error("[server] Web handler failed:", error instanceof Error ? error.message : String(error))
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" })
        else res.end()
      })
      return
    }

    if (pathname === "/bootstrap") {
      options.bootstrap(req, res).catch((error) => {
        console.error("[server] Bootstrap handler failed:", error)
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" })
        else res.end()
      })
      return
    }

    if (pathname === "/internal/invite/exchange") {
      if (!options.internalInvite) {
        sendJson(res, 404, { error: "not_found" })
        return
      }
      options.internalInvite(req, res).catch((error) => {
        console.error("[server] Invite exchange handler failed:", error)
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" })
        else res.end()
      })
      return
    }

    if (pathname === "/internal/pair/consume") {
      if (!options.internalPair) {
        sendJson(res, 404, { error: "not_found" })
        return
      }
      options.internalPair(req, res).catch((error) => {
        console.error("[server] Pair consume handler failed:", error)
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" })
        else res.end()
      })
      return
    }

    if (options.automationHook && pathname.startsWith(`${AUTOMATION_HOOK_PREFIX}/`)) {
      options.automationHook(req, res, pathname).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: "internal_error" }); else res.end() })
      return
    }

    if (options.pluginOauth && pathname.startsWith(`${PLUGIN_OAUTH_PREFIX}/`)) {
      options.pluginOauth(req, res, pathname).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: "internal_error" }); else res.end() })
      return
    }

    if (options.telegramHook && pathname.startsWith(`${TELEGRAM_HOOK_PREFIX}/`)) {
      options.telegramHook(req, res, pathname).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: "internal_error" }); else res.end() })
      return
    }

    if (options.whatsappHook && pathname.startsWith(`${WHATSAPP_HOOK_PREFIX}/`)) {
      options.whatsappHook(req, res, pathname).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: "internal_error" }); else res.end() })
      return
    }

    if (options.modelApi && isModelApiPath(pathname)) {
      options.modelApi(req, res, pathname).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: "internal_error" }); else res.end() })
      return
    }

    if (options.scannerGaps && pathname.startsWith("/v1/scanner-gaps")) {
      options.scannerGaps(req, res, pathname).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: "internal_error" }); else res.end() })
      return
    }

    if (protocolMismatch(headerValue(req, PROTOCOL_VERSION_HEADER), protocolVersion)) {
      sendJson(res, 426, {
        error: "protocol_version_mismatch",
        expected: protocolVersion,
        received: headerValue(req, PROTOCOL_VERSION_HEADER),
      })
      return
    }

    // A browser's cookie is an ambient credential: its requests must come from an allowed origin and mutations carry the csrf value.
    if (options.web && byCookie(req)) {
      const failure = options.web.guardCookieRequest(req)
      if (failure) {
        sendJson(res, failure.status, { error: failure.error })
        return
      }
    }

    if (pathname.startsWith(TRPC_HTTP_PREFIX)) {
      options.web?.hardenResponse(req, res, pathname, byCookie(req))
      withHttpCompression(req, res)
      trpcHandler(req, res)
      return
    }

    if (pathname === VOICE_PREFIX || pathname.startsWith(`${VOICE_PREFIX}/`)) {
      const token = requestToken(req)
      const device = token && !isLockedAssistantToken(token) ? registry.authenticate(token) : null
      const locked = token && isLockedAssistantToken(token) ? options.lockedAssistantTokens?.authenticate(token) ?? null : null
      const caller = !token ? null : locked ? "locked" as const : device ? "device" as const : null
      if (!caller) {
        sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" })
        return
      }
      // A lock-screen token speaks for its device: held to the device's role too.
      const voiceRole = device ? device.role : locked ? registry.roleOf(locked.deviceId) : null
      if (!voiceRole) {
        sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" })
        return
      }
      if (!allowReservedPath(res, voiceRole, VOICE_PREFIX, req.method, pathname)) return
      if (!options.voice) {
        sendJson(res, 404, { error: "not_found" })
        return
      }
      options.voice(req, res, pathname, caller).catch((error) => {
        log(`[server] ${req.method} ${pathname} -> ${error instanceof Error ? error.message : String(error)}`)
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" })
        else res.destroy()
      })
      return
    }

    if (options.tickets && pathname === TICKETS_PATH) {
      const token = requestToken(req)
      const device = token ? registry.authenticate(token) : null
      if (!device) {
        sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" })
        return
      }
      options.tickets.mint(req, res, device).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: "internal_error" }); else res.end() })
      return
    }

    if (RESERVED_AUTHENTICATED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
      const token = requestToken(req)
      // A header-less page element is a device by its URL ticket (`./web-tickets.ts`).
      const device = (token ? registry.authenticate(token) : null) ?? options.tickets?.deviceOf(req) ?? null
      if (!device) {
        sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" })
        return
      }
      const prefix = RESERVED_AUTHENTICATED_PREFIXES.find((candidate) => pathname === candidate || pathname.startsWith(`${candidate}/`))!
      if (!allowReservedPath(res, device.role, prefix, req.method, pathname)) return
      options.web?.hardenResponse(req, res, pathname, byCookie(req))
      const caller: ReservedPathCaller = { deviceId: device.id, role: device.role, permissions: permissionsOf(device.role) }
      const handler =
        pathname === "/assets" || pathname.startsWith("/assets/")
          ? options.assets
          : pathname === "/executor" || pathname.startsWith("/executor/")
            ? options.executor
            : pathname === "/files" || pathname.startsWith("/files/")
              ? options.files
              : pathname === "/models" || pathname.startsWith("/models/")
                ? options.models
                : pathname === "/installer" || pathname.startsWith("/installer/")
                ? options.serverImage
                : pathname === "/updates" || pathname.startsWith("/updates/")
                ? options.updates
                : pathname === "/vault-objects" || pathname.startsWith("/vault-objects/")
                  ? options.vaultObjects
                  : pathname === PREVIEW_PREFIX || pathname.startsWith(`${PREVIEW_PREFIX}/`)
                    ? options.preview?.http
                    : options.uploads
      if (!handler) {
        sendJson(res, 404, { error: "not_found" })
        return
      }
      handler(req, res, pathname, caller).catch((error) => {
        // Paths and messages only: never headers or tokens.
        log(`[server] ${req.method} ${pathname} -> ${error instanceof Error ? error.message : String(error)}`)
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" })
        else res.destroy()
      })
      return
    }

    sendJson(res, 404, { error: "not_found" })
  })

  server.on("upgrade", (req, socket, head) => {
    options.tickets?.prepare(req)
    const pathname = pathnameOf(req)
    // A browser origin must be on the allowlist (cookie or not); a cookie without an Origin is refused: sockets cannot carry the csrf header.
    const gate = options.web?.guardUpgrade(req)
    if (gate) {
      rejectUpgrade(socket, gate.status, "Forbidden")
      return
    }
    if (pathname === VOICE_STREAM_WS_PATH && voiceStreamWss && options.voiceStream) {
      // Auth from the upgrade request's Bearer header (device or lock-screen token), like /voice/transcribe.
      let identity: ReturnType<typeof resolveCallerIdentity>
      try {
        identity = resolveCallerIdentity(registry, options.agentTokens, requestToken(req), options.lockedAssistantTokens)
      } catch {
        rejectUpgrade(socket, 401, "Unauthorized")
        return
      }
      // Accept a device token, or a phone's lock-screen token (agent-kind with a lockedSubChatId); never a plain agent token.
      const boundDeviceId =
        identity.kind === "device"
          ? identity.deviceId
          : identity.kind === "agent" && "lockedSubChatId" in identity && identity.lockedSubChatId && identity.deviceId
            ? identity.deviceId
            : null
      const deviceRole = boundDeviceId ? registry.roleOf(boundDeviceId) : null
      const streamAllowed = deviceRole !== null && decideDeviceHttpPath(deviceRole, VOICE_PREFIX, "POST").allowed
      if (!streamAllowed || !boundDeviceId) {
        rejectUpgrade(socket, 401, "Unauthorized")
        return
      }
      const handler = options.voiceStream
      voiceStreamWss.handleUpgrade(req, socket, head, (ws) => {
        // Closed with the device on a role change, "disconnect now" or revocation,
        // and with its lock-screen token when that token is revoked or rotated.
        bind(boundDeviceId, ws)
        if (identity.kind === "agent") bind(`agent:${identity.tokenId}`, ws)
        handler(ws, identity)
      })
      return
    }
    if (pathname !== null && pathname.startsWith(`${PREVIEW_PREFIX}/`)) {
      if (!options.preview) {
        rejectUpgrade(socket, 404, "Not Found")
        return
      }
      if (protocolMismatch(headerValue(req, PROTOCOL_VERSION_HEADER), protocolVersion)) {
        rejectUpgrade(socket, 426, "Upgrade Required", [`${PROTOCOL_VERSION_HEADER}: ${protocolVersion}`])
        return
      }
      // Device tokens only (no agent or lock-screen tokens), like the other reserved paths.
      const token = requestToken(req)
      const device = (token ? registry.authenticate(token) : null) ?? options.tickets?.deviceOf(req) ?? null
      if (!device) {
        rejectUpgrade(socket, 401, "Unauthorized", ["WWW-Authenticate: Bearer"])
        return
      }
      // A socket talks both ways: it needs the projects area at full, like any non-GET request.
      if (!decideDeviceHttpPath(device.role, PREVIEW_PREFIX, "POST").allowed) {
        rejectUpgrade(socket, 403, "Forbidden")
        return
      }
      bindPreview(device.id, socket)
      options.preview.upgrade(req, socket, head, { permissions: permissionsOf(device.role) }).catch((error) => {
        log(`[server] preview upgrade ${pathname} -> ${error instanceof Error ? error.message : String(error)}`)
        socket.destroy()
      })
      return
    }
    if (pathname !== TRPC_WS_PATH) {
      rejectUpgrade(socket, 404, "Not Found")
      return
    }
    if (protocolMismatch(headerValue(req, PROTOCOL_VERSION_HEADER), protocolVersion)) {
      rejectUpgrade(socket, 426, "Upgrade Required", [`${PROTOCOL_VERSION_HEADER}: ${protocolVersion}`])
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req)
    })
  })

  // Node closes idle keep-alive connections after 5 s; through the ssh tunnel every reconnect
  // pays a new channel and a full round trip. 65 s outlives the usual 60 s idle timers; headersTimeout stays above it.
  server.keepAliveTimeout = 65_000
  server.headersTimeout = 66_000

  return {
    server,
    wss,
    listSessions() {
      const sessions: LiveSession[] = []
      for (const set of connections.values()) {
        for (const socket of set) {
          const info = sessionInfo.get(socket)
          if (info) sessions.push(info)
        }
      }
      return sessions.sort((a, b) => a.connectedAt - b.connectedAt)
    },
    disconnectDevice(deviceId) {
      const closed = closeDeviceSockets(deviceId, WS_CLOSE_DISCONNECTED, "disconnected by owner")
      if (closed > 0) log(`[server] Device ${deviceId} disconnected by the owner; closing ${closed} connection(s)`)
      return closed
    },
    connectionCount(deviceId) {
      if (deviceId !== undefined) return connections.get(deviceId)?.size ?? 0
      let total = 0
      for (const set of connections.values()) total += set.size
      return total
    },
    async close() {
      unsubscribeRevoked()
      unsubscribeAccessChanged()
      unsubscribeAgentRevoked()
      unsubscribeLockedRevoked()
      // Tell connected desktops this is a restart, then drop whatever did not close in time.
      for (const client of wss.clients) {
        try { client.close(WS_CLOSE_SERVICE_RESTART, "server restarting") } catch { /* already closing */ }
      }
      if (wss.clients.size > 0) await new Promise<void>((resolve) => setTimeout(resolve, 200).unref?.())
      for (const client of wss.clients) client.terminate()
      for (const deviceId of [...previewSockets.keys()]) cutPreviewSockets(deviceId)
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
        if (!server.listening) resolve()
      })
    },
  }
}
