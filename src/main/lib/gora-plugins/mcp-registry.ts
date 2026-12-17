/**
 * Gora's own list of MCP servers that plugins bring: one place, read by every
 * engine's launch. Claude gets them as run-config servers, ACP agents (Codex,
 * Kimi, custom) as the session's `mcpServers`, and API agents through Gora's
 * MCP client (mcp-client.ts). The definitions are written here once, when a
 * plugin or a catalog MCP entry is installed; no engine config is edited.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"

export interface GoraMcpServer {
  name: string
  /** `marketplace:plugin` of the plugin that brought it (the server follows that plugin's on/off switch), or the id of the catalog MCP entry (always on). */
  owner: string
  transport: "stdio" | "http"
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  /** Name of the environment variable that holds a bearer token for an HTTP server. */
  bearerTokenEnvVar?: string
  /** Variables the owner must set for this server (names only): the server runs when all have values; `${NAME}` in the fields below is replaced by them. */
  variables?: string[]
  /**
   * `hub`: the server belongs to a plugin installed from a URL or an archive (owner `ext:<id>`). Only Gora's server talks to it
   * (gora-plugins/hub) and re-exposes its tools to every engine, so no engine's configuration ever holds its credential.
   * Absent or `direct`: the engines connect themselves, as before.
   */
  access?: "direct" | "hub"
  /** For a `hub` server: its own name inside its plugin (`name` is made unique across plugins). */
  hubName?: string
  /** How the hub signs in to a `hub` server (the credential itself lives in the vault, never here). */
  auth?: { kind: "none" | "oauth" | "bearer" }
  /** Switched off by the owner (a catalog MCP entry has no plugin switch to follow, so its own is kept here). */
  disabled?: boolean
}

interface RegistryFile { version: 1; servers: Record<string, GoraMcpServer> }

export interface McpRegistry {
  list(): Promise<GoraMcpServer[]>
  /** Adds or replaces servers; a name another owner holds is refused (the owner's own server stays). */
  register(servers: GoraMcpServer[]): Promise<{ registered: string[]; refused: string[] }>
  /** Removes every server of the owner. */
  unregisterOwner(owner: string): Promise<string[]>
  /** Removes the owner's servers that are not in `keep` (an update that dropped them); other owners' servers are never touched. */
  pruneOwner(owner: string, keep: readonly string[]): Promise<string[]>
  /** Switches every server of the owner off or on again; the names it changed. */
  setOwnerDisabled(owner: string, disabled: boolean): Promise<string[]>
}

export function createMcpRegistry(path: string): McpRegistry {
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task)
    queue = run.catch(() => undefined)
    return run
  }
  async function read(): Promise<RegistryFile> {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as RegistryFile
      return parsed?.servers && typeof parsed.servers === "object" ? { version: 1, servers: parsed.servers } : { version: 1, servers: {} }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, servers: {} }
      throw error
    }
  }
  async function write(file: RegistryFile): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(file, null, 2), { mode: 0o600 })
    await rename(temporary, path)
  }
  return {
    list: async () => Object.values((await read()).servers),
    register: (servers) => serial(async () => {
      const file = await read()
      const registered: string[] = [], refused: string[] = []
      for (const server of servers) {
        const current = file.servers[server.name]
        if (current && current.owner !== server.owner) { refused.push(server.name); continue }
        // An update keeps the owner's switch.
        file.servers[server.name] = current?.disabled && server.disabled === undefined ? { ...server, disabled: true } : server
        registered.push(server.name)
      }
      if (registered.length) await write(file)
      return { registered, refused }
    }),
    pruneOwner: (owner, keep) => serial(async () => {
      const file = await read()
      const removed = Object.values(file.servers).filter((server) => server.owner === owner && !keep.includes(server.name)).map((server) => server.name)
      for (const name of removed) delete file.servers[name]
      if (removed.length) await write(file)
      return removed
    }),
    setOwnerDisabled: (owner, disabled) => serial(async () => {
      const file = await read()
      const changed = Object.values(file.servers).filter((server) => server.owner === owner && Boolean(server.disabled) !== disabled)
      for (const server of changed) {
        if (disabled) server.disabled = true
        else delete server.disabled
      }
      if (changed.length) await write(file)
      return changed.map((server) => server.name)
    }),
    unregisterOwner: (owner) => serial(async () => {
      const file = await read()
      const removed = Object.values(file.servers).filter((server) => server.owner === owner).map((server) => server.name)
      for (const name of removed) delete file.servers[name]
      if (removed.length) await write(file)
      return removed
    }),
  }
}

/** The registry file of this Gora: in its data folder, never in the agents' HOME (GORA_PLUGIN_MCP_REGISTRY overrides it in tests). */
export function defaultRegistryPath(dataDir: string): string {
  return process.env.GORA_PLUGIN_MCP_REGISTRY?.trim() || join(dataDir, "plugin-mcp.json")
}

// ---- shapes the engines take ----------------------------------------------------------------------------------------

export type AcpStdioServer = { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
export type AcpHttpServer = { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> }

/** ACP `McpServer` of a registry server (Codex, Kimi, custom ACP agents). A bearer variable that is not set adds no header. */
export function toAcpServer(server: GoraMcpServer, env: NodeJS.ProcessEnv = process.env): AcpStdioServer | AcpHttpServer {
  if (server.transport === "http") {
    const headers = Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value }))
    const token = server.bearerTokenEnvVar ? env[server.bearerTokenEnvVar] : undefined
    if (token) headers.push({ name: "Authorization", value: `Bearer ${token}` })
    return { type: "http", name: server.name, url: server.url!, headers }
  }
  return { name: server.name, command: server.command!, args: server.args ?? [], env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })) }
}

/** The Claude Code run-config shape (`mcpServers` entry). */
export function toClaudeServer(server: GoraMcpServer): Record<string, unknown> {
  if (server.transport === "http") {
    const headers = { ...(server.headers ?? {}), ...(server.bearerTokenEnvVar ? { Authorization: `Bearer \${${server.bearerTokenEnvVar}}` } : {}) }
    return { type: "http", url: server.url!, ...(Object.keys(headers).length ? { headers } : {}) }
  }
  return { type: "stdio", command: server.command!, args: server.args ?? [], env: server.env ?? {} }
}
