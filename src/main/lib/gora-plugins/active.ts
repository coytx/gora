/**
 * The MCP servers that are on for a run, from Gora's registry, in the shape of
 * each engine. One reader serves Claude (run config), ACP agents (session
 * servers) and API agents (the MCP client): a server that follows a plugin
 * leaves with that plugin's switch; a catalog MCP entry is always on.
 */
import { createHash } from "node:crypto"
import { getEnabledPlugins } from "../trpc/routers/claude-settings"
import { createLogger } from "../log"
import { decideMcpServer } from "../mcp-policy/policy"
import { loadMcpPolicyState } from "../mcp-policy/store"
import { MCP_GLOBAL_ORIGIN } from "../../../shared/mcp-policy"
import { toAcpServer, toClaudeServer, type AcpHttpServer, type AcpStdioServer, type GoraMcpServer } from "./mcp-registry"
import { CATALOG_OWNER_PREFIX } from "./owner"
import { getVariableStore, expandServer } from "./variables"
import { getMcpRegistry } from "./singletons"

const log = createLogger("gora-plugin-mcp")


/** The servers of the registry whose plugin is on (or catalog entries), before any project policy. */
async function enabledGoraMcpServers(): Promise<GoraMcpServer[]> {
  try {
    const [servers, enabled] = await Promise.all([getMcpRegistry().list(), getEnabledPlugins()])
    // A catalog MCP entry has its own switch (the registry keeps it); a plugin's servers follow the plugin's.
    const on = servers.filter((server) => (server.owner.startsWith(CATALOG_OWNER_PREFIX) ? !server.disabled : enabled.includes(server.owner)))
    // A plugin's variables are filled from that plugin's own stored values and nothing else; a server with a variable
    // that has no value stays off (the owner sees which one is missing in the plugin's settings).
    const out: GoraMcpServer[] = []
    for (const server of on) {
      if (server.owner.startsWith(CATALOG_OWNER_PREFIX)) { out.push(server); continue }
      let values: Record<string, string> = {}
      try { values = server.variables?.length ? getVariableStore().values(server.owner) : {} } catch (error) { log.error(`plugin variables unreadable for ${server.owner}: ${error instanceof Error ? error.message : String(error)}`) }
      const { server: ready, missing } = expandServer(server, values)
      if (missing.length) { log.info(`plugin MCP server ${server.name} is off until ${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} set`); continue }
      out.push(ready)
    }
    return out
  } catch (error) {
    log.error("plugin MCP registry unreadable, leaving its servers out:", error)
    return []
  }
}

/** Rebuilds a server from the run config the policy decided on (a per-project credential changed its headers); placeholders are dropped. */
function fromDecidedConfig(server: GoraMcpServer, config: Record<string, unknown>): GoraMcpServer {
  if (server.transport !== "http") return server
  const headers = Object.fromEntries(Object.entries((config.headers as Record<string, string> | undefined) ?? {}).filter(([, value]) => !value.includes("${")))
  const { bearerTokenEnvVar, ...rest } = server
  const hasBearer = Object.keys(headers).some((name) => name.toLowerCase() === "authorization")
  return { ...rest, headers, ...(bearerTokenEnvVar && !hasBearer ? { bearerTokenEnvVar } : {}) }
}

/**
 * Servers of the registry that are on now. With `projectPath` (a run: a folder, or null for none) Gora's MCP
 * policy decides each one as it does for Claude, under the same key (engine claude, origin `plugin:<owner>`),
 * so one setting in Settings → MCP governs every engine. An unreadable policy leaves them out.
 */
export async function activeGoraMcpServers(options: { projectPath?: string | null; /** `only`: the servers Gora's hub talks to (plugins from a URL or archive); default: the ones engines connect to themselves. */ hub?: "exclude" | "only" } = {}): Promise<GoraMcpServer[]> {
  // A hub server is never given to an engine: its credential lives in the vault and only the hub's connection ever holds it.
  const servers = (await enabledGoraMcpServers()).filter((server) => (options.hub === "only") === (server.access === "hub"))
  if (options.projectPath === undefined) return servers
  try {
    const { policies, credentials } = await loadMcpPolicyState()
    const projectPath = options.projectPath && options.projectPath !== MCP_GLOBAL_ORIGIN ? options.projectPath : null
    const out: GoraMcpServer[] = []
    for (const server of servers) {
      const decision = decideMcpServer({ ref: { engine: "claude", origin: `plugin:${server.owner}`, name: server.name }, config: toClaudeServer(server), projectPath, policies, credentials })
      if (decision.include) out.push(decision.credential ? fromDecidedConfig(server, decision.config) : server)
    }
    return out
  } catch (error) {
    log.error(`MCP policy unreadable, leaving plugin servers out: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

export type ResolvedGoraServer = { server: GoraMcpServer } | { name: string; off: "disabled" | "needs-setup" | "needs-auth" }

/**
 * One registry server as a run outside any project would start it (its plugin's variables filled, the shared or the
 * «everywhere» credential applied), or why it would not start. «Плагины → Установленные» checks exactly this server.
 */
export async function resolveGoraServers(servers: readonly GoraMcpServer[]): Promise<ResolvedGoraServer[]> {
  const enabled = await getEnabledPlugins().catch(() => [] as string[])
  const state = await loadMcpPolicyState().catch(() => null)
  return servers.map((server): ResolvedGoraServer => {
    const catalog = server.owner.startsWith(CATALOG_OWNER_PREFIX)
    if (catalog ? server.disabled : !enabled.includes(server.owner)) return { name: server.name, off: "disabled" }
    let ready = server
    if (!catalog && server.variables?.length) {
      let values: Record<string, string> = {}
      try { values = getVariableStore().values(server.owner) } catch { /* the vault is closed: nothing is set */ }
      const expanded = expandServer(server, values)
      if (expanded.missing.length) return { name: server.name, off: "needs-setup" }
      ready = expanded.server
    }
    if (!state) return { server: ready }
    const decision = decideMcpServer({ ref: { engine: "claude", origin: `plugin:${server.owner}`, name: server.name }, config: toClaudeServer(ready), projectPath: null, policies: state.policies, credentials: state.credentials })
    if (!decision.include) return decision.reason === "no-credential" ? { name: server.name, off: "needs-auth" } : { server: ready }
    return { server: decision.credential ? fromDecidedConfig(ready, decision.config) : ready }
  })
}

/** Plugin servers for an ACP session of this project (policy applied); a name the base list already has is the base's. */
export async function withGoraMcpForAcp<T extends { name: string }>(base: readonly T[], projectPath: string | null): Promise<Array<T | AcpStdioServer | AcpHttpServer>> {
  const taken = new Set(base.map((server) => server.name))
  return [...base, ...(await activeGoraMcpServers({ projectPath })).filter((server) => !taken.has(server.name)).map((server) => toAcpServer(server))]
}

/** Run-config servers of Claude Code, by name. */
export async function goraMcpForClaude(): Promise<Array<{ name: string; owner: string; config: Record<string, unknown> }>> {
  return (await activeGoraMcpServers()).map((server) => ({ name: server.name, owner: server.owner, config: toClaudeServer(server) }))
}

/** Part of an ACP provider's reuse identity: another set of plugin servers is another session. */
export function goraMcpFingerprint(servers: ReadonlyArray<{ name: string }>, base: ReadonlyArray<{ name: string }> = []): string {
  const baseNames = new Set(base.map((server) => server.name))
  const added = servers.filter((server) => !baseNames.has(server.name))
  return added.length ? `:plugins-${createHash("sha256").update(JSON.stringify(added)).digest("hex").slice(0, 12)}` : ""
}
