/** The pure part of the session panel: connector rows and the remote-access state. */
import type { MCPServer } from "../../lib/atoms"

export type ConnectorState = "connected" | "needsAuth" | "off" | "pending"

export interface ConnectorRow {
  name: string
  state: ConnectorState
  /** Tools the server offers, when known */
  tools?: number
}

const STATE_ORDER: Record<ConnectorState, number> = { needsAuth: 0, off: 1, pending: 2, connected: 3 }

export function connectorState(status: string | undefined): ConnectorState {
  if (status === "connected") return "connected"
  if (status === "needs-auth") return "needsAuth"
  if (status === "pending") return "pending"
  return "off"
}

/** The servers of a running session (their live status), problems first, then by name. */
export function connectorsFromSession(servers: ReadonlyArray<Pick<MCPServer, "name" | "status">>, tools: readonly string[] = []): ConnectorRow[] {
  const count = new Map<string, number>()
  for (const tool of tools) {
    const match = /^mcp__(.+?)__/.exec(tool)
    if (match) count.set(match[1], (count.get(match[1]) ?? 0) + 1)
  }
  return sortConnectors(servers.map((server) => ({ name: server.name, state: connectorState(server.status), tools: count.get(server.name) })))
}

export interface McpConfigGroup {
  groupName?: string
  projectPath: string | null
  mcpServers: Array<{ name: string; status: string; tools?: unknown[] }>
}

/** Before a session started: the configured servers (global ones and this project's own), deduplicated by name. */
export function connectorsFromConfig(groups: ReadonlyArray<McpConfigGroup> | undefined, projectPath: string | null): ConnectorRow[] {
  const seen = new Map<string, ConnectorRow>()
  for (const group of groups ?? []) {
    if (group.projectPath && group.projectPath !== projectPath) continue
    for (const server of group.mcpServers) {
      if (seen.has(server.name)) continue
      seen.set(server.name, { name: server.name, state: connectorState(server.status), tools: Array.isArray(server.tools) && server.tools.length ? server.tools.length : undefined })
    }
  }
  return sortConnectors([...seen.values()])
}

function sortConnectors(rows: ConnectorRow[]): ConnectorRow[] {
  return [...rows].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.name.localeCompare(b.name))
}

export type RemoteState = "on" | "connecting" | "offline" | "off"

/**
 * Remote access of this chat: a chat that runs on the server is reachable from the phone and the web as long as this client
 * is connected to it; a chat on this computer has no way in from outside. `connection` is the client's link to the server
 * (the web build has no desktop link and counts as connected).
 */
export function remoteState(runsOn: "server" | "local", connection: string | null | undefined): RemoteState {
  if (runsOn === "local") return "off"
  if (!connection || connection === "connected" || connection === "local") return "on"
  if (connection === "connecting" || connection === "reconnecting") return "connecting"
  return "offline"
}
