/**
 * A pool of MCP connections for API agents. A turn used to start every stdio server (a browser, Blender, a plugin's
 * tool) and stop it when the turn ended, so each message of a chat paid the start again and lost the server's state
 * (an open browser tab). With the pool a connection is kept for the chat (`scope`) while its turns come, and closed
 * IDLE_MS after the last one has released it. A connection that turns out dead (the process exited) is dropped and
 * the next turn starts a fresh one.
 */
import { createHash } from "node:crypto"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { connectServer, type ConnectFn } from "../gora-plugins/mcp-client"
import type { GoraMcpServer } from "../gora-plugins/mcp-registry"
import { createLogger } from "../log"

const log = createLogger("mcp-pool")
const DEFAULT_IDLE_MS = 5 * 60_000
const MAX_ENTRIES = 24

interface Entry { key: string; promise: Promise<Client>; refs: number; timer?: ReturnType<typeof setTimeout>; dead: boolean }
const entries = new Map<string, Entry>()

function idleMs(): number {
  const n = Number(process.env.GORA_MCP_POOL_IDLE_MS)
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_IDLE_MS
}

/** What makes two servers the same connection (never the secrets themselves in the key: hashed). */
export function serverFingerprint(server: GoraMcpServer): string {
  return createHash("sha256").update(JSON.stringify([server.name, server.transport, server.command, server.args, server.env, server.url, server.headers, server.bearerTokenEnvVar])).digest("hex").slice(0, 16)
}

function closeEntry(entry: Entry): void {
  if (entries.get(entry.key) === entry) entries.delete(entry.key)
  if (entry.timer) clearTimeout(entry.timer)
  entry.promise.then((client) => client.close()).catch(() => undefined)
}

const DEAD = /connection closed|not connected|transport (is )?closed|EPIPE|ECONNRESET|process exited/i

/** A `connect` for createMcpToolset that shares connections of `scope` (a chat) between its turns. */
export function pooledConnect(scope: string, base: ConnectFn = connectServer): ConnectFn {
  return async (server, env, signal) => {
    const key = `${scope}\0${serverFingerprint(server)}`
    let entry = entries.get(key)
    if (!entry || entry.dead) {
      if (entries.size >= MAX_ENTRIES) {
        // Make room: the connection nobody holds that has been idle longest goes.
        const idle = [...entries.values()].find((candidate) => candidate.refs === 0)
        if (idle) closeEntry(idle)
        else if (entries.size >= MAX_ENTRIES) throw new Error(`The server already keeps ${MAX_ENTRIES} MCP connections in use by other chats; try again when one of them has finished.`)
      }
      const created: Entry = { key, refs: 0, dead: false, promise: base(server, env, signal) }
      created.promise.catch(() => { if (entries.get(key) === created) entries.delete(key) })
      entries.set(key, created)
      entry = created
    }
    const held = entry
    held.refs += 1
    if (held.timer) { clearTimeout(held.timer); held.timer = undefined }
    let client: Client
    try { client = await held.promise } catch (error) { held.refs -= 1; throw error }
    // The process going away (a crash, a kill) while nobody calls it: the entry is dropped, so the next turn starts a fresh one.
    const previousOnClose = client.onclose
    client.onclose = () => { previousOnClose?.(); if (!held.dead) { held.dead = true; closeEntry(held) } }
    let released = false
    const release = async () => {
      if (released) return
      released = true
      held.refs -= 1
      if (held.refs > 0 || held.dead) return
      held.timer = setTimeout(() => closeEntry(held), idleMs())
      held.timer.unref?.()
    }
    const markDead = (error: unknown) => {
      if (DEAD.test(error instanceof Error ? error.message : String(error))) { held.dead = true; log.warn(`MCP server ${server.name} is gone: the next turn starts it again`); closeEntry(held) }
    }
    return {
      listTools: async (...args: Parameters<Client["listTools"]>) => { try { return await client.listTools(...args) } catch (error) { markDead(error); throw error } },
      callTool: async (...args: Parameters<Client["callTool"]>) => { try { return await client.callTool(...args) } catch (error) { markDead(error); throw error } },
      close: release,
    } as unknown as Client
  }
}

/** Close every pooled connection (shutdown, tests). */
export async function closeMcpPool(): Promise<void> {
  for (const entry of [...entries.values()]) closeEntry(entry)
}

export function mcpPoolSize(): number {
  return entries.size
}
