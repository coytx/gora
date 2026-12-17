/**
 * The plugin catalog service behind the «Плагины» tab: the catalog (bundled,
 * or refreshed from the official marketplace), the install state of every entry,
 * and background installs and removals. One service per process; the router
 * (trpc/routers/plugins.ts) is a thin layer over it.
 *
 * An install returns at once with the entry «installing»; the tab polls the
 * list. A failure is kept (by entry id, until the next try) as a code the tab
 * words in the owner's language.
 */
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import {
  bundledPluginCatalog, buildClaudeEntries, catalogFileSchema, entryContents, marketplacePins, mergeCatalogs, refreshedCatalogSchema, type CatalogEntry, type EntryContents, type PluginCatalog,
} from "../../../shared/plugin-catalog"
import curatedJson from "../../../shared/plugin-catalog.curated.json"
import ruJson from "../../../shared/plugin-catalog.ru.json"
import { partCounts, readPluginParts } from "../gora-plugins/parts"
import { localContents } from "./build"
import { createLogger } from "../log"
import { clearPluginCache } from "../plugins"
import {
  ensureTrustedMarketplace, entryState, installEntry, readInstallSnapshot, removeEntry, type CatalogErrorCode, CatalogError, type CatalogPorts, type EntryState,
} from "./installer"

const log = createLogger("plugin-catalog")
export type CatalogItemState = EntryState | "installing" | "removing" | "error"

export interface CatalogItem {
  entry: CatalogEntry
  state: CatalogItemState
  /** What the entry brings: known from the catalog, or read from the installed plugin folder (git-sourced plugins). */
  contents?: EntryContents
  /** Variables the installed plugin needs and the owner has not set yet (names): its MCP servers stay off until they are. */
  missingVariables?: string[]
  error?: { code: CatalogErrorCode; detail: string }
}

export interface CatalogView {
  generatedAt: string
  /** Commit of the marketplace the catalog was built from. */
  marketplaceCommit: string | null
  items: CatalogItem[]
}

export interface PluginCatalogService {
  list(): Promise<CatalogView>
  install(id: string): Promise<void>
  remove(id: string): Promise<void>
  refresh(): Promise<CatalogView>
  /** Resolves when no install or removal is running (tests). */
  idle(): Promise<void>
}

export function createPluginCatalogService(options: { ports: CatalogPorts; catalog?: () => PluginCatalog; cachePath?: string; /** Something was installed or removed (or failed half way): caches of what is installed are stale. */ onChanged?: () => void }): PluginCatalogService {
  const { ports } = options
  const cachePath = options.cachePath ?? join(homedir(), ".gora", "plugin-catalog.json")
  const busy = new Map<string, "installing" | "removing">()
  const failures = new Map<string, { code: CatalogErrorCode; detail: string }>()
  const running = new Set<Promise<unknown>>()
  let cached: PluginCatalog | null = null

  async function catalog(): Promise<PluginCatalog> {
    if (options.catalog) return options.catalog()
    if (cached) return cached
    try {
      const refreshed = refreshedCatalogSchema.parse(JSON.parse(await readFile(cachePath, "utf8")))
      const bundled = bundledPluginCatalog()
      // A refresh older than the bundled catalog is ignored: an app update ships a newer one.
      cached = refreshed.generatedAt >= bundled.generatedAt
        ? mergeCatalogs(catalogFileSchema.parse(curatedJson), refreshed)
        : bundled
    } catch {
      cached = bundledPluginCatalog()
    }
    return cached
  }

  async function view(): Promise<CatalogView> {
    const current = await catalog()
    const skillNames = current.entries.flatMap((entry) => entry.recipes.flatMap((recipe) => (recipe.kind === "skill" ? [recipe.name] : [])))
    const snapshot = await readInstallSnapshot(ports, skillNames)
    return {
      generatedAt: current.generatedAt,
      marketplaceCommit: current.marketplaces[0]?.commit ?? null,
      items: await Promise.all(current.entries.map(async (entry) => {
        const working = busy.get(entry.id)
        const error = failures.get(entry.id)
        const state = working ?? (error ? "error" : entryState(entry, snapshot))
        // A plugin from its own repository has no contents in the catalog: once installed, the folder says. The folder
        // also says which variables it needs, and the vault which of them have a value.
        let contents = entryContents(entry)
        let missingVariables: string[] | undefined
        if (state === "installed" || state === "outdated") {
          const plugin = entry.recipes.find((recipe) => recipe.kind === "claude-plugin")
          const record = plugin?.kind === "claude-plugin" ? snapshot.claudePlugins.get(`${plugin.plugin}@${plugin.marketplace}`) : undefined
          if (plugin?.kind === "claude-plugin" && record?.installPath) {
            const parts = await readPluginParts(record.installPath)
            const counts = partCounts(parts)
            contents = contents ? { ...contents, ...(counts.variables ? { variables: counts.variables } : {}) } : counts
            const set = new Set((() => { try { return ports.variables.names(`${plugin.marketplace}:${plugin.plugin}`) } catch { return [] } })())
            const missing = parts.variables.filter((name) => !set.has(name))
            if (missing.length) missingVariables = missing
          }
        }
        return { entry, state, ...(contents ? { contents } : {}), ...(missingVariables ? { missingVariables } : {}), ...(error ? { error } : {}) }
      })),
    }
  }

  async function find(id: string): Promise<CatalogEntry> {
    const entry = (await catalog()).entries.find((item) => item.id === id)
    if (!entry) throw new CatalogError("refused", "unknown entry")
    return entry
  }

  function start(id: string, kind: "installing" | "removing", work: () => Promise<void>): void {
    busy.set(id, kind)
    failures.delete(id)
    const task = work()
      .catch((error) => {
        const failure = error instanceof CatalogError ? error : new CatalogError("failed", error instanceof Error ? error.message.slice(0, 160) : "")
        failures.set(id, { code: failure.code, detail: failure.detail })
        log.warn(`${kind} ${id} failed: ${failure.message}`)
      })
      .finally(() => {
        busy.delete(id)
        // The plugin lists of the other tabs are cached for a few seconds, and so is the list of plugins that are on:
        // without this a plugin installed a moment ago was read as off.
        clearPluginCache()
        options.onChanged?.()
        running.delete(task)
      })
    running.add(task)
  }

  return {
    list: view,
    async install(id) {
      const entry = await find(id)
      if (busy.has(id)) return
      start(id, "installing", async () => {
        const skillNames = entry.recipes.flatMap((recipe) => (recipe.kind === "skill" ? [recipe.name] : []))
        await installEntry(ports, entry, await readInstallSnapshot(ports, skillNames), marketplacePins(await catalog()))
      })
    },
    async remove(id) {
      const entry = await find(id)
      if (busy.has(id)) return
      start(id, "removing", () => removeEntry(ports, entry))
    },
    async refresh() {
      // The marketplace is updated by the pinned CLI, then read from disk: no URL of ours is fetched.
      // The registered marketplace must be the trusted repository before anything of it is read.
      const claude = ports.claudeBinary()
      const name = "claude-plugins-official"
      try {
        await ports.migrateEnabledPlugins()
        await ensureTrustedMarketplace(ports, name)
        await ports.run(claude, ["plugin", "marketplace", "update", name])
        await ensureTrustedMarketplace(ports, name)
      } catch (error) {
        throw new CatalogError(/ENOTFOUND|ECONNRE|ETIMEDOUT|network|Could not resolve/i.test(String(error)) ? "network" : "failed")
      }
      const dir = join(ports.claudePluginsDir(), "marketplaces", name)
      const json = JSON.parse(await readFile(join(dir, ".claude-plugin", "marketplace.json"), "utf8")) as { plugins?: unknown[] }
      const commit = (await ports.run("git", ["-C", dir, "rev-parse", "HEAD"])).trim()
      const ru = { ...(ruJson as Record<string, string>) }
      // What each marketplace-local plugin brings is read from its folder at the commit just fetched, not from the
      // bundled catalog (which describes the older pin); a folder that cannot be read leaves the contents unknown.
      const contents = await localContents(dir, (json.plugins ?? []) as Array<{ source?: unknown }>)
      const { entries } = buildClaudeEntries({
        marketplaceName: name, marketplaceCommit: commit, plugins: (json.plugins ?? []) as never, ru,
        contentsOf: (source) => contents.get(source),
      })
      const file = refreshedCatalogSchema.parse({
        generatedAt: new Date().toISOString().slice(0, 10),
        marketplaces: [{ name, repo: "anthropics/claude-plugins-official", commit, source: "https://github.com/anthropics/claude-plugins-official" }],
        entries,
      })
      await mkdir(dirname(cachePath), { recursive: true })
      const temporary = `${cachePath}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify(file), { mode: 0o600 })
      await rename(temporary, cachePath)
      cached = null
      return view()
    },
    async idle() {
      while (running.size) await Promise.allSettled([...running])
    },
  }
}
