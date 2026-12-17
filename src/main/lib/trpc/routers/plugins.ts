import { z } from "zod"
import { TRPCError } from "@trpc/server"
import { router, publicProcedure } from "../index"
import { getPluginCatalogService, type CatalogView } from "../../plugin-catalog"
import { CatalogError } from "../../plugin-catalog/installer"
import { readPluginHooksDetailed } from "../../gora-plugins/hooks/config"
import { getMcpRegistry } from "../../gora-plugins/singletons"
import { getVariableStore, VARIABLE_NAME } from "../../gora-plugins/variables"
import { tm } from "../../i18n"
import * as fs from "fs/promises"
import * as path from "path"
import { safeMatter as matter } from "../../safe-matter"
import { resolveDirentType } from "../../fs/dirent"
import {
  discoverInstalledPlugins,
  getPluginComponentPaths,
  discoverPluginMcpServers,
  clearPluginCache,
} from "../../plugins"
import { getEnabledPlugins } from "./claude-settings"
import { pluginsExtProcedures } from "./plugins-ext"
import type { InstalledPlugin } from "../../../../shared/plugin-installed"
import { buildInstalled } from "../../plugin-catalog/installed"
import { readInstalledClaudePlugins } from "../../plugin-catalog/installer"
import { getPluginState } from "../../gora-plugins/singletons"
import { listInstalledExt } from "../../gora-plugins/ext/store"
import { getServerHealth } from "../../gora-plugins/health"
import { resolveGoraServers } from "../../gora-plugins/active"
import { CATALOG_OWNER_PREFIX } from "../../gora-plugins/owner"
import { claudeHomePath } from "../../claude-home"

interface PluginComponent {
  name: string
  description?: string
}

interface PluginWithComponents {
  name: string
  version: string
  description?: string
  path: string
  source: string // e.g., "ccsetup:ccsetup"
  marketplace: string
  category?: string
  homepage?: string
  tags?: string[]
  isDisabled: boolean
  components: {
    commands: PluginComponent[]
    skills: PluginComponent[]
    agents: PluginComponent[]
    mcpServers: string[]
    /** Hook commands the plugin declares (Gora's own runner fires them in front of every engine). */
    hooks: number
    /** Hooks Gora cannot run (a matcher outside the subset it runs safely). */
    hooksSkipped: number
  }
  /** Settings the plugin's MCP servers need: names, and whether the owner has set them (never the values). */
  variables: Array<{ name: string; set: boolean }>
}

/**
 * Validate entry name for security (prevent path traversal)
 */
function isValidEntryName(name: string): boolean {
  return !name.includes("..") && !name.includes("/") && !name.includes("\\")
}

/**
 * Scan commands directory and return component info
 */
async function scanPluginCommands(dir: string): Promise<PluginComponent[]> {
  const components: PluginComponent[] = []

  try {
    await fs.access(dir)
  } catch {
    return components
  }

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })

    for (const entry of entries) {
      if (!isValidEntryName(entry.name)) continue

      const fullPath = path.join(dir, entry.name)
      const { isDirectory, isFile } = await resolveDirentType(dir, entry)

      if (isDirectory) {
        // Recursively scan nested directories for namespaced commands
        const nested = await scanPluginCommands(fullPath)
        components.push(...nested)
      } else if (isFile && entry.name.endsWith(".md")) {
        try {
          const content = await fs.readFile(fullPath, "utf-8")
          const { data } = matter(content)
          const baseName = entry.name.replace(/\.md$/, "")
          components.push({
            name: typeof data.name === "string" ? data.name : baseName,
            description:
              typeof data.description === "string" ? data.description : undefined,
          })
        } catch {
          // Skip files that can't be read
        }
      }
    }
  } catch {
    // Directory read failed
  }

  return components
}

/**
 * Scan skills directory and return component info
 */
async function scanPluginSkills(dir: string): Promise<PluginComponent[]> {
  const components: PluginComponent[] = []

  try {
    await fs.access(dir)
  } catch {
    return components
  }

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })

    for (const entry of entries) {
      if (!isValidEntryName(entry.name)) continue

      const { isDirectory } = await resolveDirentType(dir, entry)
      if (!isDirectory) continue

      const skillMdPath = path.join(dir, entry.name, "SKILL.md")
      try {
        const content = await fs.readFile(skillMdPath, "utf-8")
        const { data } = matter(content)
        components.push({
          name: typeof data.name === "string" ? data.name : entry.name,
          description:
            typeof data.description === "string" ? data.description : undefined,
        })
      } catch {
        // Skill directory doesn't have SKILL.md - skip
      }
    }
  } catch {
    // Directory read failed
  }

  return components
}

/**
 * Scan agents directory and return component info
 */
async function scanPluginAgents(dir: string): Promise<PluginComponent[]> {
  const components: PluginComponent[] = []

  try {
    await fs.access(dir)
  } catch {
    return components
  }

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })

    for (const entry of entries) {
      if (!entry.name.endsWith(".md") || !isValidEntryName(entry.name)) continue

      const { isFile } = await resolveDirentType(dir, entry)
      if (!isFile) continue

      const fullPath = path.join(dir, entry.name)
      try {
        const content = await fs.readFile(fullPath, "utf-8")
        const { data } = matter(content)
        const baseName = entry.name.replace(/\.md$/, "")
        components.push({
          name: typeof data.name === "string" ? data.name : baseName,
          description:
            typeof data.description === "string" ? data.description : undefined,
        })
      } catch {
        // Skip files that can't be read
      }
    }
  } catch {
    // Directory read failed
  }

  return components
}

/** A catalog failure reaches the tab as a plain message (a refused entry or the network), never as raw CLI output with paths. */
async function guardedCatalog<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    const code = error instanceof CatalogError ? error.code : "failed"
    throw new TRPCError({ code: "BAD_REQUEST", message: tm(`srvMisc.pluginCatalog.error.${code === "cli-missing" ? "cliMissing" : code}`) })
  }
}

/** Owner-only, like the secrets vault itself: an agent token never sets or clears a plugin's variable. */
const ownerProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: tm("srvMisc.pluginVariables.ownerOnly") })
  return next()
})

async function assertDeclared(source: string, name: string): Promise<void> {
  const servers = await getMcpRegistry().list()
  if (!servers.some((server) => server.owner === source && server.variables?.includes(name))) throw new TRPCError({ code: "BAD_REQUEST", message: tm("srvMisc.pluginVariables.unknown") })
}

/** Every plugin folder (the marketplaces on disk and what the CLI installed) with its parts and switch. */
async function readPluginFolders(): Promise<PluginWithComponents[]> {
  const [installedPlugins, enabledPlugins, mcpConfigs] = await Promise.all([
    discoverInstalledPlugins(),
    getEnabledPlugins(),
    discoverPluginMcpServers(),
  ])

  // Build a map of plugin source -> MCP server names
  const pluginMcpMap = new Map<string, string[]>()
  for (const config of mcpConfigs) {
    pluginMcpMap.set(config.pluginSource, Object.keys(config.mcpServers))
  }

  // Scan components for each plugin in parallel
  const registry = await getMcpRegistry().list().catch(() => [])
  const pluginsWithComponents = await Promise.all(
    installedPlugins.map(async (plugin) => {
      const paths = getPluginComponentPaths(plugin)

      const [commands, skills, agents] = await Promise.all([
        scanPluginCommands(paths.commands),
        scanPluginSkills(paths.skills),
        scanPluginAgents(paths.agents),
      ])

      return {
        name: plugin.name,
        version: plugin.version,
        description: plugin.description,
        path: plugin.path,
        source: plugin.source,
        marketplace: plugin.marketplace,
        category: plugin.category,
        homepage: plugin.homepage,
        tags: plugin.tags,
        variables: (() => {
          const needed = [...new Set(registry.filter((server) => server.owner === plugin.source).flatMap((server) => server.variables ?? []))].sort()
          let set: string[] = []
          try { set = needed.length ? getVariableStore().names(plugin.source) : [] } catch { /* the vault is not available: nothing is set */ }
          return needed.map((name) => ({ name, set: set.includes(name) }))
        })(),
        isDisabled: !enabledPlugins.includes(plugin.source),
        components: {
          commands,
          skills,
          agents,
          mcpServers: pluginMcpMap.get(plugin.source) || [],
          ...(await (async () => { const hooked = await readPluginHooksDetailed(plugin.path, plugin.source).catch(() => ({ defs: [], skipped: 0 })); return { hooks: hooked.defs.length, hooksSkipped: hooked.skipped } })()),
        },
      }
    })
  )

  return pluginsWithComponents
}

type CatalogStatus = Record<string, { state: string; contents?: NonNullable<CatalogView["items"][number]["contents"]>; missingVariables?: string[]; error?: { code: string; detail: string } }>

function statusOf(view: CatalogView): CatalogStatus {
  const status: CatalogStatus = {}
  for (const item of view.items) status[item.entry.id] = { state: item.state, ...(item.contents ? { contents: item.contents } : {}), ...(item.missingVariables ? { missingVariables: item.missingVariables } : {}), ...(item.error ? { error: item.error } : {}) }
  return status
}

async function installedOf(view: CatalogView): Promise<InstalledPlugin[]> {
  const [plugins, managed, cli, registry, ext] = await Promise.all([
    readPluginFolders(),
    getPluginState().list().catch(() => ({} as Record<string, unknown>)),
    readInstalledClaudePlugins(claudeHomePath("plugins")).catch(() => new Map<string, unknown>()),
    getMcpRegistry().list().catch(() => []),
    listInstalledExt().catch(() => []),
  ])
  const owned = new Set(Object.keys(managed))
  for (const id of cli.keys()) { const at = id.lastIndexOf("@"); if (at > 0) owned.add(`${id.slice(at + 1)}:${id.slice(0, at)}`) }
  return buildInstalled({
    items: view.items, plugins, owned, registry,
    ext: ext.map((item) => ({ id: item.id, name: item.info.meta.name, description: item.info.meta.description, enabled: item.state.enabled, skills: item.info.skills, servers: item.info.servers.map((server) => ({ name: server.name, host: server.host })) })),
  })
}

export const pluginsRouter = router({
  // «Плагины» from a URL or an archive, and the sign-in of their servers (plugins-ext.ts).
  ...pluginsExtProcedures,
  /**
   * List all installed plugins with their components and disabled status
   */
  list: publicProcedure.query(() => readPluginFolders()),

  /**
   * What is installed, as one list (shared/plugin-installed.ts): the catalog's installed entries of every kind, the plugin
   * folders that are really installed or on, and plugins from a link or an archive. Built from the same catalog view
   * `catalogStatus` answers from, so the two never disagree.
   */
  installed: publicProcedure.query(async (): Promise<InstalledPlugin[]> => installedOf(await getPluginCatalogService().list())),

  /**
   * The catalog's install states and the installed list in one answer, from one pass: what the «Плагины» page reads, so
   * «Установлен» on a catalog card and the row in «Установленные» cannot come from different moments.
   */
  overview: publicProcedure.query(async () => {
    const view = await getPluginCatalogService().list()
    return { status: statusOf(view), installed: await installedOf(view) }
  }),

  /**
   * Whether the MCP servers that plugins and catalog entries brought answer (gora-plugins/health.ts): by server name,
   * «checking» until the first answer. Servers of a plugin from a link or an archive are not here: Gora's hub holds their
   * sign-in and `extList` reports it. Owner only: a check starts the server.
   */
  installedHealth: ownerProcedure
    .input(z.object({ recheck: z.array(z.string().min(1).max(200)).max(50).optional() }).strict().optional())
    .query(async ({ input }) => {
      const servers = (await getMcpRegistry().list().catch(() => [])).filter((server) => server.access !== "hub")
      const health = getServerHealth()
      if (input?.recheck?.length) health.forget(input.recheck)
      return health.read(await resolveGoraServers(servers))
    }),

  /** The switch of a catalog MCP entry (a plugin's own switch is `claudeSettings.setPluginEnabled`, an ext plugin's `extSetEnabled`). Owner only. */
  setCatalogEntryEnabled: ownerProcedure
    .input(z.object({ id: z.string().min(1).max(100), enabled: z.boolean() }).strict())
    .mutation(async ({ input }) => {
      const changed = await getMcpRegistry().setOwnerDisabled(`${CATALOG_OWNER_PREFIX}${input.id}`, !input.enabled)
      getServerHealth().forget(changed)
      return { ok: true, changed: changed.length }
    }),

  /**
   * The plugin catalog (src/shared/plugin-catalog.ts): every entry with the
   * engines it installs for. Static between refreshes; the install state is
   * `catalogStatus`, which the tab polls while something is installing.
   */
  catalog: publicProcedure.query(async () => {
    const view = await getPluginCatalogService().list()
    return {
      generatedAt: view.generatedAt,
      marketplaceCommit: view.marketplaceCommit,
      items: view.items.map(({ entry }) => ({ entry })),
    }
  }),

  /** Install state of every catalog entry (absent, installed, outdated, conflict, installing, removing, error) with what it brings. */
  catalogStatus: publicProcedure.query(async () => statusOf(await getPluginCatalogService().list())),

  /** One-click install of a catalog entry for every engine it supports. Starts in the background; owner only. */
  catalogInstall: ownerProcedure
    .input(z.object({ id: z.string().min(1).max(100) }).strict())
    .mutation(async ({ input }) => {
      await guardedCatalog(() => getPluginCatalogService().install(input.id))
      return { started: true }
    }),

  /** Removes what an entry's recipes installed. Owner only. */
  catalogRemove: ownerProcedure
    .input(z.object({ id: z.string().min(1).max(100) }).strict())
    .mutation(async ({ input }) => {
      await guardedCatalog(() => getPluginCatalogService().remove(input.id))
      return { started: true }
    }),

  /** «Обновить каталог»: reads the official marketplace again through the pinned CLI. Owner only. */
  catalogRefresh: ownerProcedure.mutation(async () => {
    const view = await guardedCatalog(() => getPluginCatalogService().refresh())
    return { generatedAt: view.generatedAt, count: view.items.length }
  }),

  /**
   * Gives one variable of an installed plugin its value (stored in the secrets vault under the plugin's name; write-only: no
   * procedure returns it). Only a variable the plugin's own MCP servers declare can be set. Owner only.
   */
  setVariable: ownerProcedure
    .input(z.object({ source: z.string().min(3).max(200), name: z.string().regex(VARIABLE_NAME), value: z.string().min(1).max(20_000) }).strict())
    .mutation(async ({ input }) => {
      await assertDeclared(input.source, input.name)
      try { getVariableStore().set(input.source, input.name, input.value) } catch { throw new TRPCError({ code: "BAD_REQUEST", message: tm("srvMisc.pluginVariables.failed") }) }
      return { ok: true }
    }),

  /** Removes the value of one variable. Owner only. */
  clearVariable: ownerProcedure
    .input(z.object({ source: z.string().min(3).max(200), name: z.string().regex(VARIABLE_NAME) }).strict())
    .mutation(async ({ input }) => {
      await assertDeclared(input.source, input.name)
      try { getVariableStore().remove(input.source, input.name) } catch { throw new TRPCError({ code: "BAD_REQUEST", message: tm("srvMisc.pluginVariables.failed") }) }
      return { ok: true }
    }),

  /**
   * Clear plugin cache (forces re-scan on next list)
   */
  clearCache: publicProcedure.mutation(async () => {
    clearPluginCache()
    return { success: true }
  }),
})
