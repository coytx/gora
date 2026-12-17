/**
 * The one list of what is installed (shared/plugin-installed.ts), built from the catalog's own view.
 *
 * Before this the screen had two readers: the catalog decided «Установлен» from every kind of recipe (a Claude plugin, a
 * skill, an MCP server in Gora's registry), while «Установленные» listed Claude plugin folders only. A catalog entry that
 * brings a skill or an MCP server was installed in one view and absent from the other, and the plugins folder (every plugin
 * of a marketplace that was ever cloned) filled the list with plugins nobody installed. Here every entry the catalog view
 * calls installed becomes a row, and a plugin folder is a row only when it is really installed or switched on.
 */
import type { InstalledPlugin, InstalledServer } from "../../../shared/plugin-installed"
import { installedIdOfCatalog } from "../../../shared/plugin-installed"
import { CATALOG_OWNER_PREFIX } from "../gora-plugins/owner"
import type { GoraMcpServer } from "../gora-plugins/mcp-registry"
import type { CatalogItem } from "./service"

export interface PluginFolder {
  name: string
  source: string
  description?: string
  isDisabled: boolean
  components: { commands: unknown[]; skills: Array<{ name: string }>; agents: unknown[]; mcpServers: string[]; hooks: number }
}

export interface ExtFolder {
  id: string
  name: string
  description: string
  enabled: boolean
  skills: string[]
  servers: Array<{ name: string; host: string }>
}

export interface InstalledInputs {
  /** The catalog view: the same pass `catalogStatus` answers from. */
  items: readonly CatalogItem[]
  /** Plugin folders (the marketplaces on disk and what the CLI installed). */
  plugins: readonly PluginFolder[]
  /** Sources that are really installed: Gora manages them or the CLI recorded them. */
  owned: ReadonlySet<string>
  registry: readonly GoraMcpServer[]
  ext: readonly ExtFolder[]
}

/** Where a server runs or answers, without its address, arguments or values. */
export function serverTarget(server: Pick<GoraMcpServer, "transport" | "url" | "command" | "args">): string {
  if (server.transport === "http") { try { return new URL(server.url ?? "").host } catch { return "" } }
  const program = (server.command ?? "").split(/[\\/]/).pop() ?? ""
  const pack = (server.args ?? []).find((arg) => !arg.startsWith("-") && !arg.includes("${"))
  return [program, pack].filter(Boolean).join(" ").slice(0, 80)
}

const toServer = (server: GoraMcpServer): InstalledServer => ({
  name: server.name, transport: server.transport, target: serverTarget(server), hub: server.access === "hub",
  ...(server.bearerTokenEnvVar ? { bearer: true } : {}), ...(server.env && Object.keys(server.env).length ? { envNames: Object.keys(server.env) } : {}),
})
const INSTALLED = new Set(["installed", "outdated", "removing"])

export function buildInstalled(input: InstalledInputs): InstalledPlugin[] {
  const out: InstalledPlugin[] = []
  const seen = new Set<string>()
  const byOwner = (owner: string) => input.registry.filter((server) => server.owner === owner)
  const folders = new Map(input.plugins.map((plugin) => [plugin.source, plugin]))
  const add = (plugin: InstalledPlugin) => { if (!seen.has(plugin.id)) { seen.add(plugin.id); out.push(plugin) } }

  const fromFolder = (folder: PluginFolder, item: CatalogItem | undefined): InstalledPlugin => {
    const servers = byOwner(folder.source)
    return {
      id: `plugin:${folder.source}`, kind: "plugin", name: item?.entry.name ?? folder.name,
      ...(item ? { description: item.entry.descriptionEn, catalogId: item.entry.id } : folder.description ? { description: folder.description } : {}),
      source: folder.source, enabled: !folder.isDisabled, canToggle: true, canRemove: Boolean(item) && input.owned.has(folder.source),
      outdated: item?.state === "outdated",
      skills: folder.components.skills.map((skill) => skill.name),
      // The registry is what the engines get; a plugin Gora does not manage has only its own file's names.
      servers: servers.length ? servers.map(toServer) : folder.components.mcpServers.map((name) => ({ name, transport: "stdio" as const, target: "", hub: false })),
      counts: { commands: folder.components.commands.length, agents: folder.components.agents.length, hooks: folder.components.hooks },
      missingVariables: item?.missingVariables ?? [],
    }
  }

  // 1. Everything the catalog calls installed, whatever its recipes are.
  const covered = new Map<string, CatalogItem>()
  for (const item of input.items) {
    const recipe = item.entry.recipes.find((part) => part.kind === "claude-plugin")
    if (recipe?.kind === "claude-plugin") covered.set(`${recipe.marketplace}:${recipe.plugin}`, item)
    if (!INSTALLED.has(item.state)) continue
    if (recipe?.kind === "claude-plugin") {
      const source = `${recipe.marketplace}:${recipe.plugin}`
      const folder = folders.get(source)
      add(folder ? fromFolder(folder, item) : {
        // Installed, and its folder is not read yet (a list cached a moment ago): still a row, never a gap.
        id: installedIdOfCatalog(item.entry), kind: "plugin", name: item.entry.name, description: item.entry.descriptionEn, catalogId: item.entry.id, source,
        enabled: true, canToggle: true, canRemove: true, outdated: item.state === "outdated", skills: [], servers: byOwner(source).map(toServer),
        counts: { commands: item.contents?.commands ?? 0, agents: item.contents?.agents ?? 0, hooks: item.contents?.hooks ?? 0 }, missingVariables: item.missingVariables ?? [],
      })
      continue
    }
    const servers = byOwner(`${CATALOG_OWNER_PREFIX}${item.entry.id}`)
    add({
      id: installedIdOfCatalog(item.entry), kind: "catalog", name: item.entry.name, description: item.entry.descriptionEn, catalogId: item.entry.id,
      enabled: servers.length ? servers.some((server) => !server.disabled) : true, canToggle: servers.length > 0, canRemove: true, outdated: item.state === "outdated",
      skills: item.entry.recipes.flatMap((part) => (part.kind === "skill" ? [part.name] : [])), servers: servers.map(toServer),
      counts: { commands: 0, agents: 0, hooks: 0 }, missingVariables: [],
    })
  }

  // 2. Plugin folders that are installed or on without a catalog card saying so.
  for (const folder of input.plugins) {
    const item = covered.get(folder.source)
    const installed = input.owned.has(folder.source) || !folder.isDisabled || !item
    if (installed) add(fromFolder(folder, item))
  }

  // 3. Plugins from a link or an archive.
  for (const ext of input.ext) {
    add({
      id: `ext:${ext.id}`, kind: "ext", name: ext.name, ...(ext.description ? { description: ext.description } : {}), extId: ext.id,
      enabled: ext.enabled, canToggle: true, canRemove: true, outdated: false, skills: ext.skills,
      servers: ext.servers.map((server) => ({ name: server.name, transport: "http" as const, target: server.host, hub: true })),
      counts: { commands: 0, agents: 0, hooks: 0 }, missingVariables: [],
    })
  }
  return out.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name, "en"))
}
