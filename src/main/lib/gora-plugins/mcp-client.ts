/**
 * Gora's MCP client for API agents (OpenAI-compatible endpoints), which have no
 * MCP support of their own: each registry server is connected for the turn, its
 * tools become AI SDK tools named `mcp__<server>__<tool>` (the names the other
 * engines show), and every connection is closed when the turn ends.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createHash } from "node:crypto"
import { jsonSchema, tool } from "ai"
import { buildSafeEnv, sanitizeEnv } from "../terminal/env"
import { createLogger } from "../log"
import type { GoraMcpServer } from "./mcp-registry"

const log = createLogger("gora-mcp-client")
/** One server: connecting and listing its tools each get this long. */
const CONNECT_TIMEOUT_MS = 6_000
/** The whole startup of a turn: servers not ready by then are left out of it. */
const STARTUP_DEADLINE_MS = 8_000
const CALL_TIMEOUT_MS = 120_000
const MAX_RESULT_CHARS = 30_000

export interface McpToolset {
  tools: Record<string, any>
  /** Servers that did not connect, by name (their tools are simply absent). */
  failed: string[]
  close(): Promise<void>
}

export type ConnectFn = (server: GoraMcpServer, env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<Client>

export const connectServer: ConnectFn = async (server, env, signal) => {
  const client = new Client({ name: "gora", version: "1.0.0" })
  if (server.transport === "http") {
    const headers: Record<string, string> = { ...(server.headers ?? {}) }
    const token = server.bearerTokenEnvVar ? env[server.bearerTokenEnvVar] : undefined
    if (token) headers.Authorization = `Bearer ${token}`
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url!), { requestInit: { headers } }), { timeout: CONNECT_TIMEOUT_MS, ...(signal ? { signal } : {}) })
  } else {
    // The same scrubbed environment as the Bash workspace tool (no server secrets, no tokens), plus the server's own variables.
    await client.connect(new StdioClientTransport({
      command: server.command!, args: server.args ?? [],
      env: { ...buildSafeEnv(sanitizeEnv(env) ?? {}), ...(server.env ?? {}) },
      stderr: "ignore",
    }), { timeout: CONNECT_TIMEOUT_MS, ...(signal ? { signal } : {}) })
  }
  return client
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = Array.isArray(content) ? content.map((item) => (item.type === "text" ? item.text ?? "" : `[${item.type}]`)).join("\n") : JSON.stringify(result)
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[cut]` : text
}

function toolName(server: string, remote: string, taken: Record<string, unknown>): string {
  const base = `mcp__${server}__${remote}`.replace(/[^A-Za-z0-9_-]/g, "_")
  if (base.length <= 64 && !(base in taken)) return base
  // Truncation or a clash: a short hash of the full name keeps every tool apart.
  const hash = createHash("sha256").update(`${server}\0${remote}`).digest("hex").slice(0, 6)
  return `${base.slice(0, 57)}_${hash}`
}

/**
 * Connects the servers in parallel and lists their tools. The turn starts with whatever is ready
 * at the deadline (a slow or broken server is left out and closed when it ends), an abort of the turn
 * stops the connecting, and `close()` ends every server process: nothing outlives the turn, so
 * connections are not kept between turns.
 */
export async function createMcpToolset(servers: readonly GoraMcpServer[], options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv; connect?: ConnectFn; deadlineMs?: number } = {}): Promise<McpToolset> {
  const connect = options.connect ?? connectServer
  const env = options.env ?? process.env
  const clients: Client[] = []
  const tools: Record<string, any> = {}
  const failed: string[] = []
  const settled = new Set<string>()
  const stop = new AbortController()
  let finished = false
  const abortAll = () => stop.abort()
  options.signal?.addEventListener("abort", abortAll, { once: true })
  if (options.signal?.aborted) abortAll()
  const closeAll = async () => { await Promise.allSettled(clients.splice(0).map((client) => client.close())) }

  const starts = servers.map(async (server) => {
    let client: Client | undefined
    try {
      client = await connect(server, env, stop.signal)
      if (finished) { await client.close().catch(() => undefined); return }
      clients.push(client)
      const listed = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS, signal: stop.signal })
      if (finished) return
      settled.add(server.name)
      for (const remote of listed.tools) {
        const name = toolName(server.name, remote.name, tools)
        const live = client
        tools[name] = tool({
          description: remote.description ?? remote.name,
          inputSchema: jsonSchema((remote.inputSchema ?? { type: "object", properties: {} }) as never),
          execute: async (args: unknown, executeOptions?: { abortSignal?: AbortSignal }) => {
            const signal = executeOptions?.abortSignal ?? options.signal
            const result = await live.callTool({ name: remote.name, arguments: (args ?? {}) as Record<string, unknown> }, undefined, { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) })
            return { content: [{ type: "text", text: textOf(result) }], isError: Boolean((result as { isError?: boolean }).isError) }
          },
        })
      }
    } catch (error) {
      if (!finished) { failed.push(server.name); settled.add(server.name) }
      await client?.close().catch(() => undefined)
      log.warn(`MCP server ${server.name} did not start: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, options.deadlineMs ?? STARTUP_DEADLINE_MS)
    stop.signal.addEventListener("abort", () => resolve(), { once: true })
  })
  await Promise.race([Promise.allSettled(starts), deadline])
  clearTimeout(timer)
  finished = true
  // Servers still starting are not part of this turn (their processes end with the abort or when they finish).
  for (const server of servers) if (!settled.has(server.name)) { failed.push(server.name); settled.add(server.name) }
  return {
    tools, failed,
    close: async () => {
      options.signal?.removeEventListener("abort", abortAll)
      stop.abort()
      await closeAll()
    },
  }
}

// i18n-ignore: instructions for the model
/** The system-prompt section for the tools of plugin MCP servers. */
export function mcpGuide(servers: readonly string[]): string {
  if (!servers.length) return ""
  return `# MCP tools\nThe owner's plugins bring MCP servers (${servers.join(", ")}). Their tools are named mcp__<server>__<tool>; call them like your other tools.`
}
