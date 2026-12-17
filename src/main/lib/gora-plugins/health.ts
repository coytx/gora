/**
 * Whether the MCP servers of installed plugins answer: «Плагины → Установленные» shows one status per plugin (connected,
 * error, needs sign-in, off), and that has to be a fact, not a guess from the configuration. A server is connected the way
 * an API agent's turn connects it (mcp-client.ts), its tools are listed, and the connection is closed. The answer is kept
 * for a short while; a read never waits for a probe: it returns «checking» and the screen asks again.
 */
import { createHash } from "node:crypto"
import type { ServerHealth } from "../../../shared/plugin-installed"
import { connectServer, type ConnectFn } from "./mcp-client"
import type { GoraMcpServer } from "./mcp-registry"

/** A check starts the server (a stdio server is a process): an answer is kept for minutes, a failure for less. */
const TTL_MS = 5 * 60_000
const FAILED_TTL_MS = 30_000
const PROBE_TIMEOUT_MS = 12_000
const MAX_TOOLS = 200

export type ProbeTarget = { server: GoraMcpServer } | { name: string; off: "disabled" | "needs-setup" | "needs-auth" }

export interface ServerHealthReader {
  /** The known state of each server by name; starts a probe for what is unknown or stale. */
  read(targets: readonly ProbeTarget[]): Record<string, ServerHealth>
  /** Forgets what is known (all of it, or the named servers): the next read probes again. */
  forget(names?: readonly string[]): void
  /** Resolves when no probe is running (tests). */
  idle(): Promise<void>
}

/** A reason a person can read, with no address, token or path in it. */
export function probeReason(error: unknown): { auth: boolean; text: string } {
  const raw = error instanceof Error ? error.message : String(error)
  const auth = /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[_ ]token|authenticat|oauth/i.test(raw)
  const text = raw.replace(/https?:\/\/[^\s"')]+/gi, (url) => { try { return new URL(url).host } catch { return "…" } })
    .replace(/(bearer|token|key|secret|password)([=:\s]+)\S+/gi, "$1$2…").replace(/\/[^\s:"']*\/[^\s:"']*/g, "…").replace(/\s+/g, " ").trim().slice(0, 140)
  return { auth, text }
}

export function createServerHealth(options: { connect?: ConnectFn; env?: () => NodeJS.ProcessEnv; now?: () => number; ttlMs?: number } = {}): ServerHealthReader {
  const connect = options.connect ?? connectServer
  const now = options.now ?? Date.now
  const known = new Map<string, { at: number; key: string; health: ServerHealth }>()
  const running = new Map<string, Promise<void>>()

  const keyOf = (server: GoraMcpServer) => createHash("sha256").update(JSON.stringify(server)).digest("hex").slice(0, 16)

  function probe(server: GoraMcpServer, key: string): void {
    if (running.has(server.name)) return
    const stop = new AbortController()
    const timer = setTimeout(() => stop.abort(), PROBE_TIMEOUT_MS)
    timer.unref?.()
    const task = (async () => {
      let client: Awaited<ReturnType<ConnectFn>> | undefined
      let health: ServerHealth
      try {
        client = await connect(server, options.env?.() ?? process.env, stop.signal)
        const listed = await client.listTools(undefined, { timeout: PROBE_TIMEOUT_MS, signal: stop.signal })
        health = { status: "connected", tools: listed.tools.slice(0, MAX_TOOLS).map((tool) => ({ name: tool.name, description: (tool.description ?? "").slice(0, 300) })) }
      } catch (error) {
        const reason = probeReason(error)
        health = { status: reason.auth ? "needs-auth" : "error", ...(reason.text ? { error: reason.text } : {}) }
      } finally {
        clearTimeout(timer)
        await client?.close().catch(() => undefined)
      }
      known.set(server.name, { at: now(), key, health })
    })().finally(() => { running.delete(server.name) })
    running.set(server.name, task)
  }

  return {
    read(targets) {
      const out: Record<string, ServerHealth> = {}
      for (const target of targets) {
        if ("off" in target) { out[target.name] = { status: target.off }; continue }
        const { server } = target
        const key = keyOf(server)
        const have = known.get(server.name)
        const fresh = have && have.key === key && now() - have.at < (have.health.status === "connected" ? options.ttlMs ?? TTL_MS : Math.min(options.ttlMs ?? FAILED_TTL_MS, FAILED_TTL_MS))
        if (fresh) { out[server.name] = have.health; continue }
        probe(server, key)
        // What was true a minute ago is shown while it is checked again; a server never seen is «checking».
        out[server.name] = have && have.key === key ? have.health : { status: "checking" }
      }
      return out
    },
    forget(names) {
      if (!names) known.clear()
      else for (const name of names) known.delete(name)
    },
    async idle() {
      while (running.size) await Promise.allSettled([...running.values()])
    },
  }
}

let shared: ServerHealthReader | null = null
export const getServerHealth = (): ServerHealthReader => (shared ??= createServerHealth())
