/**
 * The undici dispatcher behind the server's own outbound fetches (model APIs, Telegram, plugin calls)
 * while «Весь исходящий трафик через VDS» is on:
 *
 *  - an http(s) proxy → undici `ProxyAgent` (CONNECT tunnel);
 *  - a socks5 / socks5h proxy → an `Agent` whose connector opens the socket through the SOCKS server
 *    (socks5h hands the name to the proxy, socks5 resolves it here first);
 *  - requests to loopback, private ranges and docker service names (`bypassesProxy`) always use a plain
 *    `Agent`, so nothing internal ever leaves through the VDS.
 */
import { lookup } from "node:dns/promises"
import { Agent, Dispatcher, ProxyAgent, buildConnector } from "undici"
import { SocksClient } from "socks"
import { bypassesProxy, dispatcherKindFor, type EgressDispatcherKind, type ParsedProxyUrl } from "../../../shared/egress-proxy"

export interface ProxyCredentials { username: string; password: string }

type Connect = (options: any, callback: any) => void

/** An undici `connect` function that tunnels through a SOCKS5 server. */
export function createSocksConnect(proxy: ParsedProxyUrl, auth: ProxyCredentials, tlsOptions: Record<string, unknown> = {}): Connect {
  const tls = buildConnector({ timeout: 10_000, ...tlsOptions })
  const resolveLocally = proxy.protocol === "socks5:"
  return (options: { hostname: string; host?: string; protocol: string; port: string; servername?: string }, callback: (error: Error | null, socket?: unknown) => void) => {
    const port = Number(options.port) || (options.protocol === "https:" ? 443 : 80)
    void (async () => {
      const host = resolveLocally ? (await lookup(options.hostname)).address : options.hostname
      const { socket } = await SocksClient.createConnection({
        proxy: { host: proxy.host, port: proxy.port, type: 5, ...(auth.username ? { userId: auth.username, password: auth.password } : {}) },
        command: "connect",
        destination: { host, port },
        timeout: 10_000,
      })
      if (options.protocol !== "https:") { socket.setNoDelay(true); callback(null, socket); return }
      tls({ ...options, httpSocket: socket } as never, callback as never)
    })().catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error))))
  }
}

/** Sends each request to `direct` or `proxied` by its destination. Closing it does not close the two it routes to. */
export class EgressRouter extends Dispatcher {
  constructor(
    private readonly direct: Dispatcher,
    private readonly proxied: Dispatcher,
    private readonly extraNoProxy = "",
  ) {
    super()
  }

  /** Which of the two a destination uses; exported for tests. */
  routeFor(origin: string | URL | undefined): "direct" | "proxy" {
    try {
      const url = origin instanceof URL ? origin : new URL(String(origin))
      const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : null
      return bypassesProxy(url.hostname, port, this.extraNoProxy) ? "direct" : "proxy"
    } catch {
      return "proxy"
    }
  }

  dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
    const target = this.routeFor(options.origin) === "direct" ? this.direct : this.proxied
    return target.dispatch(options, handler)
  }

  async close(): Promise<void> { await Promise.all([this.direct.close(), this.proxied.close()]) }
  async destroy(): Promise<void> { await Promise.all([this.direct.destroy(), this.proxied.destroy()]) }
}

export interface DispatcherPlan { kind: EgressDispatcherKind; dispatcher: Dispatcher }

/** The dispatcher for the settings, or null when traffic stays direct. */
export function createEgressDispatcher(input: { enabled: boolean; proxy: ParsedProxyUrl | null; auth: ProxyCredentials; extraNoProxy?: string }): DispatcherPlan | null {
  const kind = dispatcherKindFor(input.enabled, input.proxy)
  if (kind === "direct" || !input.proxy) return null
  const proxied = createProxyOnlyDispatcher(input.proxy, input.auth)
  const direct = new Agent()
  return { kind, dispatcher: new EgressRouter(direct, proxied, input.extraNoProxy ?? "") }
}

/** A dispatcher that always goes through the proxy (the «check» button must not skip it). */
export function createProxyOnlyDispatcher(proxy: ParsedProxyUrl, auth: ProxyCredentials): Dispatcher {
  return proxy.kind === "socks"
    ? new Agent({ connect: createSocksConnect(proxy, auth) as never })
    : new ProxyAgent({
        uri: `${proxy.protocol}//${proxy.host.includes(":") ? `[${proxy.host}]` : proxy.host}:${proxy.port}`,
        ...(auth.username ? { token: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}` } : {}),
      })
}
