/**
 * What is installed, as one list: the reader behind «Плагины → Установленные».
 *
 * A plugin is a bundle of MCP servers, skills and settings, wherever it came from: the catalog (a Claude plugin, a skill or
 * an MCP server entry), a link or an archive, or the plugins folder. The catalog's «Установлен» and this list are built from
 * the same pass over the same state (plugin-catalog/installed.ts), so an entry the catalog calls installed is always here.
 */
export type InstalledKind = "catalog" | "plugin" | "ext"

export interface InstalledServer {
  name: string
  transport: "stdio" | "http"
  /** Where it runs or answers: the host of an HTTP server, the program of a stdio one. Never a full URL or arguments. */
  target: string
  /** Gora's hub talks to it (a plugin from a link or an archive); its sign-in lives in that plugin's own panel. */
  hub: boolean
  /** It takes a bearer token (the name of the variable is the server's business; the value is never here). */
  bearer?: boolean
  /** Names of the environment variables it is started with. */
  envNames?: string[]
}

export interface InstalledPlugin {
  /** `plugin:<marketplace:name>`, `catalog:<entry id>` or `ext:<id>`. */
  id: string
  kind: InstalledKind
  name: string
  description?: string
  /** The catalog card it was installed from, when there is one. */
  catalogId?: string
  /** A Claude plugin's `marketplace:name`. */
  source?: string
  /** The id of a plugin installed from a link or an archive. */
  extId?: string
  enabled: boolean
  /** It has a switch (a bare skill has none: it is removed instead). */
  canToggle: boolean
  canRemove: boolean
  /** The catalog has a newer version or a part is missing. */
  outdated: boolean
  skills: string[]
  servers: InstalledServer[]
  counts: { commands: number; agents: number; hooks: number }
  /** Settings its servers need and the owner has not given yet (names). */
  missingVariables: string[]
}

export type ServerHealthStatus = "checking" | "connected" | "error" | "needs-auth" | "needs-setup" | "disabled"

export interface ServerHealth {
  status: ServerHealthStatus
  tools?: Array<{ name: string; description: string }>
  /** A short reason for `error` and `needs-auth` (no addresses, no values). */
  error?: string
}

/** One status per plugin row: the worst of its servers; a plugin without servers that is on is simply «ready». */
export type PluginStatus = "disabled" | "needs-setup" | "needs-auth" | "error" | "checking" | "connected" | "ready"

export function pluginStatusOf(plugin: Pick<InstalledPlugin, "enabled" | "servers" | "missingVariables">, health: Readonly<Record<string, ServerHealth | undefined>>): PluginStatus {
  if (!plugin.enabled) return "disabled"
  if (plugin.missingVariables.length) return "needs-setup"
  if (!plugin.servers.length) return "ready"
  const states = plugin.servers.map((server) => health[server.name]?.status ?? "checking")
  for (const worst of ["error", "needs-auth", "needs-setup", "checking"] as const) if (states.includes(worst)) return worst
  return states.every((state) => state === "disabled") ? "disabled" : "connected"
}

export const installedIdOfCatalog = (entry: { id: string; recipes: ReadonlyArray<{ kind: string; marketplace?: string; plugin?: string }> }): string => {
  const recipe = entry.recipes.find((item) => item.kind === "claude-plugin")
  return recipe ? `plugin:${recipe.marketplace}:${recipe.plugin}` : `catalog:${entry.id}`
}
