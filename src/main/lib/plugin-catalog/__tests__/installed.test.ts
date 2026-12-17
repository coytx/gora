/**
 * One list of what is installed. The bug this guards: the catalog showed an entry as installed (a skill or an MCP server
 * entry lives in Gora's registry or the skills folder) while «Установленные» read Claude plugin folders only and had no row.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { CatalogPorts } from "../installer"
import { createMcpRegistry } from "../../gora-plugins/mcp-registry"
import { createPluginState } from "../../gora-plugins/state"
import { createPluginCatalogService } from "../service"
import { buildInstalled, serverTarget, type PluginFolder } from "../installed"
import { installedIdOfCatalog, pluginStatusOf } from "../../../../shared/plugin-installed"

let home: string
let changed = 0

function ports(): CatalogPorts {
  return {
    run: async () => "", claudeBinary: () => "claude", claudePluginsDir: () => join(home, ".claude/plugins"), skillsDir: () => join(home, ".claude/skills"),
    ensureSkillLayout: async () => undefined,
    installSkill: async (input) => {
      const dir = join(home, ".claude/skills", input.name!)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "SKILL.md"), "---\nname: x\n---\n")
      const [, repo, commit] = /github\.com\/([^/]+\/[^/]+)\/tree\/([0-9a-f]+)\//.exec(input.url)!
      writeFileSync(join(dir, ".gora-source.json"), JSON.stringify({ repo, commit }))
      return { status: "installed" } as never
    },
    migrateEnabledPlugins: async () => undefined,
    mcp: createMcpRegistry(join(home, "plugin-mcp.json")), state: createPluginState(join(home, "gora-plugins.json")), setNative: async () => undefined, variables: { names: () => [], clear: () => undefined },
  }
}

const folder = (source: string, isDisabled: boolean, extra: Partial<PluginFolder["components"]> = {}): PluginFolder => ({
  name: source.split(":")[1]!, source, isDisabled, components: { commands: [], skills: [], agents: [], mcpServers: [], hooks: 0, ...extra },
})

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "gora-installed-")); mkdirSync(join(home, ".claude/plugins"), { recursive: true }); changed = 0 })
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe("the installed list", () => {
  it("has a row for every entry the catalog calls installed, whatever it brings", async () => {
    const given = ports()
    const service = createPluginCatalogService({ ports: given, cachePath: join(home, "cache.json"), onChanged: () => { changed += 1 } })
    // An MCP server entry (the owner's case: «GitHub» installed in the catalog, nothing in «Установленные») and a skill entry.
    await service.install("github")
    await service.install("frontend-design")
    await service.idle()
    const view = await service.list()
    const called = view.items.filter((item) => item.state === "installed")
    expect(called.map((item) => item.entry.id).sort()).toEqual(["frontend-design", "github"])

    // No Claude plugin folder exists for either: the old reader (plugin folders) answered with an empty list here.
    const installed = buildInstalled({ items: view.items, plugins: [], owned: new Set(), registry: await given.mcp.list(), ext: [] })
    for (const item of called) expect(installed.map((plugin) => plugin.id)).toContain(installedIdOfCatalog(item.entry))
    const github = installed.find((plugin) => plugin.catalogId === "github")!
    expect(github).toMatchObject({ kind: "catalog", enabled: true, canToggle: true, canRemove: true, servers: [{ name: "github", transport: "http", hub: false }] })
    expect(installed.find((plugin) => plugin.catalogId === "frontend-design")).toMatchObject({ kind: "catalog", skills: ["frontend-design"], servers: [], canToggle: false })
    // Each finished install says so once: the caches of «what is on» are dropped with it.
    expect(changed).toBe(2)

    await service.remove("github")
    await service.idle()
    const after = buildInstalled({ items: (await service.list()).items, plugins: [], owned: new Set(), registry: await given.mcp.list(), ext: [] })
    expect(after.map((plugin) => plugin.catalogId)).toEqual(["frontend-design"])
  })

  it("lists a plugin folder only when it is installed or on, never the whole marketplace", async () => {
    const service = createPluginCatalogService({ ports: ports(), cachePath: join(home, "cache.json") })
    const view = await service.list()
    const official = "claude-plugins-official"
    const installed = buildInstalled({
      items: view.items, registry: [], ext: [],
      // The marketplace clone holds every plugin; none of these three is installed through the catalog.
      plugins: [folder(`${official}:commit-commands`, true), folder(`${official}:code-review`, false), folder("my-market:helper", true)],
      owned: new Set(),
    })
    // Off and in the catalog as «absent»: not installed. On (the old switch): a row. Outside the catalog: a row, off.
    expect(installed.map((plugin) => plugin.id)).toEqual([`plugin:${official}:code-review`, "plugin:my-market:helper"])
    expect(installed[0]).toMatchObject({ enabled: true, canRemove: false })
  })

  it("keeps a catalog plugin's row when its folder is not read yet, and joins the folder when it is", async () => {
    const given = ports()
    const service = createPluginCatalogService({ ports: given, cachePath: join(home, "cache.json") })
    const entry = (await service.list()).items.find((item) => item.entry.id === "claude:commit-commands")!
    const item = { ...entry, state: "installed" as const }
    const source = "claude-plugins-official:commit-commands"
    const bare = buildInstalled({ items: [item], plugins: [], owned: new Set([source]), registry: [], ext: [] })
    expect(bare).toHaveLength(1)
    expect(bare[0]).toMatchObject({ id: `plugin:${source}`, kind: "plugin", catalogId: "claude:commit-commands", source })
    const joined = buildInstalled({ items: [item], plugins: [folder(source, true, { skills: [{ name: "commit" }], mcpServers: ["git"] })], owned: new Set([source]), registry: [], ext: [] })
    expect(joined).toHaveLength(1)
    expect(joined[0]).toMatchObject({ enabled: false, skills: ["commit"], servers: [{ name: "git" }], canRemove: true })
  })

  it("lists a plugin from a link or an archive with its hub servers", () => {
    const installed = buildInstalled({ items: [], plugins: [], owned: new Set(), registry: [], ext: [{ id: "juice", name: "Juice", description: "Design", enabled: true, skills: ["juice"], servers: [{ name: "juice", host: "api.example.com" }] }] })
    expect(installed).toEqual([expect.objectContaining({ id: "ext:juice", kind: "ext", extId: "juice", servers: [{ name: "juice", transport: "http", target: "api.example.com", hub: true }] })])
  })

  it("a catalog MCP entry switched off stays installed and reads as off", async () => {
    const given = ports()
    const service = createPluginCatalogService({ ports: given, cachePath: join(home, "cache.json") })
    await service.install("github")
    await service.idle()
    expect(await given.mcp.setOwnerDisabled("catalog:github", true)).toEqual(["github"])
    const view = await service.list()
    expect(view.items.find((item) => item.entry.id === "github")!.state).toBe("installed")
    const [github] = buildInstalled({ items: view.items, plugins: [], owned: new Set(), registry: await given.mcp.list(), ext: [] })
    expect(github).toMatchObject({ enabled: false })
    expect(pluginStatusOf(github!, {})).toBe("disabled")
    // Installing again (an update) keeps the switch.
    await given.mcp.register([{ name: "github", owner: "catalog:github", transport: "http", url: "https://api.githubcopilot.com/mcp/" }])
    expect((await given.mcp.list())[0]!.disabled).toBe(true)
    expect(await given.mcp.setOwnerDisabled("catalog:github", false)).toEqual(["github"])
    expect((await given.mcp.list())[0]!.disabled).toBeUndefined()
  })

  it("shows where a server runs without its address, arguments or values", () => {
    expect(serverTarget({ transport: "http", url: "https://api.example.com/mcp?key=abc" })).toBe("api.example.com")
    expect(serverTarget({ transport: "stdio", command: "/usr/local/bin/npx", args: ["-y", "@scope/server@1.2.3", "--token", "${TOKEN}"] })).toBe("npx @scope/server@1.2.3")
  })
})

describe("one status per plugin", () => {
  const plugin = { enabled: true, missingVariables: [] as string[], servers: [{ name: "a", transport: "http" as const, target: "", hub: false }, { name: "b", transport: "stdio" as const, target: "", hub: false }] }
  it("is the worst of its servers", () => {
    expect(pluginStatusOf(plugin, { a: { status: "connected" }, b: { status: "connected" } })).toBe("connected")
    expect(pluginStatusOf(plugin, { a: { status: "connected" }, b: { status: "needs-auth" } })).toBe("needs-auth")
    expect(pluginStatusOf(plugin, { a: { status: "error" }, b: { status: "needs-auth" } })).toBe("error")
    expect(pluginStatusOf(plugin, { a: { status: "connected" } })).toBe("checking")
  })
  it("is off, needs setup, or simply ready without servers", () => {
    expect(pluginStatusOf({ ...plugin, enabled: false }, { a: { status: "connected" } })).toBe("disabled")
    expect(pluginStatusOf({ ...plugin, missingVariables: ["TOKEN"] }, {})).toBe("needs-setup")
    expect(pluginStatusOf({ ...plugin, servers: [] }, {})).toBe("ready")
  })
})
