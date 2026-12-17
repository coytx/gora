/**
 * Settings → Расширения → Плагины, server-rendered with tRPC stubbed. One page for plugins and MCP servers: it opens on
 * «Установленные» (one list: catalog entries of every kind, plugin folders, plugins from a link, the owner's own MCP servers,
 * each with a status), and «Каталог» is its other view (cards, category chips, «нужен ключ», install states).
 */
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { bundledPluginCatalog } from "../../../../../shared/plugin-catalog"

const catalog = bundledPluginCatalog()
const pick = (id: string) => catalog.entries.find((entry) => entry.id === id)!
const items = ["claude:commit-commands", "webapp-testing", "github", "memory", "canvas-design", "claude:hookify", "claude:theme-examples", "claude:terraform"].map((id) => ({ entry: pick(id) }))
const data: Record<string, unknown> = {
  "plugins.catalog": { generatedAt: catalog.generatedAt, marketplaceCommit: null, items },
  "plugins.overview": { installed: [] as unknown[], status: { "claude:commit-commands": { state: "installed" }, "webapp-testing": { state: "installing" }, github: { state: "error", error: { code: "network", detail: "" } }, memory: { state: "outdated" }, "canvas-design": { state: "conflict" }, "claude:terraform": { state: "installed", missingVariables: ["TFE_TOKEN"], contents: { skills: 0, commands: 0, agents: 0, hooks: 0, mcp: 1, variables: ["TFE_TOKEN"] } } } },
  "plugins.list": [{ name: "commit-commands", version: "1.0.1", description: "Git commit helpers", path: "/x", source: "claude-plugins-official:commit-commands", marketplace: "claude-plugins-official", isDisabled: false, components: { commands: [], skills: [], agents: [], mcpServers: [] } }],
  "claude.getAllMcpConfig": { groups: [{ groupName: "Global", projectPath: null, mcpServers: [{ name: "my-postgres", status: "failed", tools: [], needsAuth: false, config: { command: "npx" } }] }, { groupName: "Plugin: claude-plugins-official:commit-commands", projectPath: null, mcpServers: [{ name: "git-helper", status: "connected", tools: [], needsAuth: false, config: { command: "node" } }] }] },
  "codex.getAllMcpConfig": { groups: [] },
  "acpEngine.builtinMcpServers": [],
  "projects.list": [],
  "plugins.installedHealth": { github: { status: "needs-auth" }, memory: { status: "connected", tools: [{ name: "search_nodes", description: "" }, { name: "read_graph", description: "" }] } },
}
const overview = () => data["plugins.overview"] as { installed: unknown[]; status: Record<string, unknown> }
const row = (extra: Record<string, unknown>) => ({ enabled: true, canToggle: true, canRemove: true, outdated: false, skills: [], servers: [], counts: { commands: 0, agents: 0, hooks: 0 }, missingVariables: [], ...extra })
const INSTALLED = [
  row({ id: "plugin:claude-plugins-official:commit-commands", kind: "plugin", name: "commit-commands", catalogId: "claude:commit-commands", source: "claude-plugins-official:commit-commands", counts: { commands: 4, agents: 0, hooks: 0 } }),
  row({ id: "catalog:github", kind: "catalog", name: "GitHub", catalogId: "github", servers: [{ name: "github", transport: "http", target: "api.githubcopilot.com", hub: false, bearer: true }] }),
  row({ id: "catalog:memory", kind: "catalog", name: "Memory", catalogId: "memory", servers: [{ name: "memory", transport: "stdio", target: "npx @modelcontextprotocol/server-memory", hub: false }] }),
  row({ id: "catalog:frontend-design", kind: "catalog", name: "Frontend Design", catalogId: "frontend-design", canToggle: false, skills: ["frontend-design"] }),
  row({ id: "catalog:playwright", kind: "catalog", name: "Playwright", catalogId: "playwright", enabled: false, servers: [{ name: "playwright", transport: "stdio", target: "npx @playwright/mcp", hub: false }] }),
]

vi.mock("../../../../lib/trpc", () => {
  const node = (path: string[]): unknown => new Proxy({}, {
    get: (_target, key: string) =>
      key === "useQuery" ? () => ({ data: data[path.join(".")], isLoading: false, isFetching: false, isError: false, refetch: async () => ({}) })
      : key === "useMutation" ? () => ({ mutate: () => {}, mutateAsync: async () => ({}), isPending: false })
      : key === "useUtils" ? () => node([])
      : node([...path, key]),
  })
  return { trpc: node([]) }
})
vi.mock("../../../../lib/runtime-target", () => ({ useRuntimeTarget: () => ({ target: { kind: "local", status: "local" } }) }))
vi.mock("../../../../features/agents/atoms", async () => {
  const { atom } = await import("jotai")
  return { settingsPluginsSidebarWidthAtom: atom(240), settingsMcpSidebarWidthAtom: atom(240), selectedProjectAtom: atom(null), lastSelectedAgentIdAtom: atom(null) }
})

import { TooltipProvider } from "../../../ui/tooltip"
import { AgentsPluginsTab, InstalledPluginDetail, PluginDetail } from "../agents-plugins-tab"
import { PluginCatalogView } from "../plugin-catalog-view"

/** The catalog view of the page. */
const render = () => renderToStaticMarkup(<TooltipProvider><PluginCatalogView runtimeReady /></TooltipProvider>)
/** The whole page (it opens on «Установленные»). */
const renderTab = (props: { initialSelection?: { itemId?: string; provider?: string }; anchor?: string } = {}) =>
  renderToStaticMarkup(<TooltipProvider><AgentsPluginsTab embedded {...(props as object)} /></TooltipProvider>)

describe("Settings → Плагины: one page for plugins and MCP servers", () => {
  it("has three views, opens on «Установленные», and is where an old link to the MCP servers lands", () => {
    overview().installed = INSTALLED
    const tab = renderTab()
    expect(tab).toContain('data-plugin-view="installed"')
    for (const label of ["Установленные", "Каталог", "Добавить свой"]) expect(tab).toContain(label)
    expect(tab).not.toContain("Сторонние")
    expect(tab).not.toContain("data-plugin-catalog")
    // The settings shell scrolls to `data-settings-section="mcp"` for a route that still says `#mcp`.
    expect(tab).toContain('data-settings-section="mcp"')
    overview().installed = []
  })

  it("lists everything that is installed in one list, each row with its status: a catalog MCP entry and a skill entry too", () => {
    overview().installed = INSTALLED
    const tab = renderTab()
    const rows = tab.slice(tab.indexOf("data-plugin-rows"))
    for (const id of ["plugin:claude-plugins-official:commit-commands", "catalog:github", "catalog:memory", "catalog:frontend-design", "catalog:playwright"]) expect(rows).toContain(`data-plugin-row="${id}"`)
    // The owner's case: an MCP entry of the catalog (GitHub) has its row here, like any plugin.
    expect(rows).toMatch(/data-plugin-row="catalog:github" data-plugin-row-status="needs-auth"[\s\S]*?Нужен вход · 1 сервер/)
    expect(rows).toMatch(/data-plugin-row="catalog:memory" data-plugin-row-status="connected"[\s\S]*?Подключён · 2 инструмента/)
    expect(rows).toMatch(/data-plugin-row="catalog:frontend-design" data-plugin-row-status="ready"[\s\S]*?Включён · 1 навык/)
    expect(rows).toMatch(/data-plugin-row="catalog:playwright" data-plugin-row-status="disabled"[\s\S]*?Выключен/)
    overview().installed = []
  })

  it("keeps the owner's own MCP servers in the same list, and a plugin's servers inside the plugin's row", () => {
    overview().installed = INSTALLED
    const tab = renderTab()
    expect(tab).toContain("Свои MCP · Claude Code")
    expect(tab).toContain('data-item-id="claude-code:Global:my-postgres"')
    expect(tab).toContain("Ошибка подключения")
    // commit-commands has a row: its server is not listed a second time as a server of its own.
    expect(tab).not.toContain('data-item-id="claude-code:Plugin: claude-plugins-official:commit-commands:git-helper"')
    expect(tab).toContain("Встроено в Gora")
    overview().installed = []
  })

  it("shows an entry being installed as a row that is coming, before it has anything to show", () => {
    const tab = renderTab()
    const coming = tab.slice(tab.indexOf("data-plugin-coming"))
    expect(coming).toContain('data-item-id="installing:webapp-testing"')
    expect(coming).toContain("Устанавливается…")
  })

  it("says so when nothing is installed, with the two ways to get something", () => {
    const servers = data["claude.getAllMcpConfig"]
    data["claude.getAllMcpConfig"] = { groups: [] }
    const status = overview().status
    overview().status = {}
    const tab = renderTab()
    expect(tab).toContain("Пока ничего не установлено")
    expect(tab).toContain("Открыть каталог")
    expect(tab).toContain("Добавить свой")
    overview().status = status
    data["claude.getAllMcpConfig"] = servers
  })

  it("gives a catalog MCP entry the same detail as any plugin: status, switch, removal, its server with what the check says, tools", () => {
    const plugin = INSTALLED[2] as never
    const detail = renderToStaticMarkup(<TooltipProvider><InstalledPluginDetail plugin={plugin} status="connected" health={{ memory: { status: "connected", tools: [{ name: "search_nodes", description: "Найти узлы" }] } }} projects={[]} toggling={false} onToggle={() => undefined} onRemove={() => undefined} onRecheck={() => undefined} /></TooltipProvider>)
    expect(detail).toContain('data-plugin-status="connected"')
    expect(detail).toContain('role="switch"')
    expect(detail).toContain("Удалить")
    expect(detail).toContain('data-plugin-server="memory" data-plugin-server-status="connected"')
    expect(detail).toContain("Подключён · 1 инструмент")
    expect(detail).toContain("search_nodes")
    expect(detail).toContain("Проверить ещё раз")
    const failed = renderToStaticMarkup(<TooltipProvider><InstalledPluginDetail plugin={plugin} status="error" health={{ memory: { status: "error", error: "spawn npx ENOENT" } }} projects={[]} toggling={false} onToggle={() => undefined} onRecheck={() => undefined} /></TooltipProvider>)
    expect(failed).toContain("Сервер не ответил: spawn npx ENOENT")
    const skill = renderToStaticMarkup(<TooltipProvider><InstalledPluginDetail plugin={INSTALLED[3] as never} status="ready" health={{}} projects={[]} toggling={false} onToggle={() => undefined} onRemove={() => undefined} onRecheck={() => undefined} /></TooltipProvider>)
    expect(skill).not.toContain('role="switch"')
    expect(skill).toContain("Во всех агентах и проектах")
    expect(skill).toContain("frontend-design")
  })
})

describe("Settings → Плагины → Каталог", () => {
  const html = render()

  it("has a search field, category chips and the catalog's refresh", () => {
    expect(html).toContain("data-plugin-catalog")
    expect(html).toContain("Поиск по каталогу")
    expect(html).toContain("Разработка")
    expect(html).toContain("Обновить каталог")
  })

  it("shows a card per plugin with what it contains and where it works, never a per-engine badge", () => {
    expect(html).toContain('data-plugin-id="claude:commit-commands"')
    expect(html).not.toContain("Для: Claude")
    expect(html).not.toContain("data-plugin-engines")
    expect(html).toContain("навыки 1")
    expect(html).toContain("MCP 1")
    expect(html).toContain("команды 4")
    expect(html).toContain("Работает во всех агентах")
  })

  it("keeps ONE line on the card for where it works, with «есть ограничения» when there are limits, and the notes off the card", () => {
    const hookify = html.slice(html.indexOf('data-plugin-id="claude:hookify"'), html.indexOf('data-plugin-id="claude:theme-examples"'))
    expect(hookify).toContain("хуки")
    expect(hookify).toContain("Работает во всех агентах · есть ограничения")
    expect(hookify).toContain('data-plugin-limits="true"')
    expect(hookify).not.toContain("У ACP-агентов")
    expect(hookify).not.toContain("transcript")
    expect(hookify).not.toContain("data-plugin-hook-note")
    expect(hookify.match(/data-plugin-universal/g)).toHaveLength(1)
    const memory = html.slice(html.indexOf('data-plugin-id="memory"'), html.indexOf('data-plugin-id="canvas-design"'))
    expect(memory).toContain("Работает во всех агентах<")
    expect(memory).toContain('data-plugin-limits="false"')
    expect(html).not.toContain("только в Claude Code")
  })

  it("puts the limits in the installed plugin's detail panel: the ACP pre-tool note, the transcript note, hooks Gora cannot run", () => {
    const plugin = { name: "hookify", version: "1", path: "/x", source: "mp:hookify", marketplace: "mp", isDisabled: false, components: { commands: [], skills: [], agents: [], mcpServers: [], hooks: 4, hooksSkipped: 1 } }
    const detail = renderToStaticMarkup(<TooltipProvider><PluginDetail plugin={plugin as never} onToggleEnabled={() => undefined} isTogglingEnabled={false} onNavigateToTab={() => undefined} mcpServerStatuses={{}} onMcpAuth={() => undefined} isAuthenticating={false} /></TooltipProvider>)
    expect(detail).toContain("У ACP-агентов хук до инструмента срабатывает только там, где агент спрашивает разрешение")
    expect(detail).toContain("Правила хуков, которые читают историю чата (transcript), работают только в Claude")
    expect(detail).toContain("Хуков, которые Гора не умеет запускать: 1")
  })

  it("keeps the name readable: badges have their own row under the title, the title row holds the name only", () => {
    const github = html.slice(html.indexOf('data-plugin-id="github"'), html.indexOf('data-plugin-id="memory"'))
    expect(github).toMatch(/<header class="plugin-card-head"><h3 class="plugin-card-name"[^>]*>GitHub<\/h3><\/header><div class="plugin-card-badges">/)
    expect(github).toContain("нужен ключ")
    const badges = github.slice(github.indexOf("plugin-card-badges"), github.indexOf("plugin-card-description"))
    expect(badges).toContain("нужен ключ")
  })

  it("puts a gap between an icon and its label on the buttons", () => {
    expect(html).toMatch(/<button[^>]*class="[^"]*\bgap-2\b[^"]*"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Установить/)
    expect(html).toMatch(/<button[^>]*class="[^"]*\bgap-2\b[^"]*"[^>]*>(?:<svg[\s\S]*?<\/svg>)Обновить каталог/)
  })

  it("lists the variables a plugin will need (names only) before install, and after install says it needs setup and which are not set", () => {
    const terraform = html.slice(html.indexOf('data-plugin-id="claude:terraform"'))
    expect(terraform).toContain("data-plugin-needs-setup")
    expect(terraform).toContain("нужна настройка")
    expect(terraform).toContain("Не задано: TFE_TOKEN")
    expect(terraform).toContain("MCP 1")
    const catalog = bundledPluginCatalog().entries.find((entry) => entry.id === "claude:terraform")!
    const status = overview().status
    const all = data["plugins.catalog"]
    overview().status = {}
    data["plugins.catalog"] = { generatedAt: "x", marketplaceCommit: null, items: [{ entry: catalog }] }
    const before = render()
    expect(before).toContain("Понадобятся значения: TFE_TOKEN")
    expect(before).not.toContain("data-plugin-needs-setup")
    overview().status = status
    data["plugins.catalog"] = all
  })

  it("asks for each variable of an installed plugin in the detail panel: a write-only password field, set or not set, and never a value", () => {
    const plugin = { name: "terraform", version: "1", path: "/x", source: "mp:terraform", marketplace: "mp", isDisabled: false, components: { commands: [], skills: [], agents: [], mcpServers: ["terraform"], hooks: 0 }, variables: [{ name: "TFE_TOKEN", set: false }, { name: "TFE_ORG", set: true }] }
    const detail = renderToStaticMarkup(<TooltipProvider><PluginDetail plugin={plugin as never} onToggleEnabled={() => undefined} isTogglingEnabled={false} onNavigateToTab={() => undefined} mcpServerStatuses={{}} onMcpAuth={() => undefined} isAuthenticating={false} /></TooltipProvider>)
    expect(detail).toContain("Настройка")
    expect(detail).toContain('data-plugin-variable="TFE_TOKEN"')
    expect(detail).toContain('data-plugin-variable-set="false"')
    expect(detail).toContain('data-plugin-variable-set="true"')
    expect(detail).toContain("Не задано: сервер выключен")
    expect(detail).toContain("Задано")
    expect(detail.match(/type="password"/g)).toHaveLength(2)
    expect(detail).not.toMatch(/<input type="password"[^>]*value="[^"]+"/)
    expect(detail).toContain("Очистить")
  })

  it("promises nothing for hook files Gora does not run: «хуки не поддерживаются», no hook claim, no ACP or transcript note", () => {
    const theme = html.slice(html.indexOf('data-plugin-id="claude:theme-examples"'))
    expect(theme).toContain("хуки не поддерживаются")
    expect(theme).not.toContain("хуки тоже")
    expect(theme).not.toContain("data-plugin-hook-note")
    expect(theme).not.toContain("data-plugin-transcript-note")
    expect(theme).toContain("Работает во всех агентах")
  })

  it("shows the contents of a git-sourced plugin only after install, and until then says they are unknown", () => {
    const external = catalog.entries.find((entry) => entry.recipes[0]?.kind === "claude-plugin" && !entry.contents)!
    data["plugins.catalog"] = { generatedAt: catalog.generatedAt, marketplaceCommit: null, items: [{ entry: external }] }
    const status = overview().status
    overview().status = {}
    expect(render()).toContain("Состав появится после установки")
    overview().status = { [external.id]: { state: "installed", contents: { skills: 3, commands: 2, agents: 0, mcp: 1, hooks: 0 } } }
    expect(render()).toContain("навыки 3 · команды 2 · MCP 1")
    data["plugins.catalog"] = { generatedAt: catalog.generatedAt, marketplaceCommit: null, items }
    overview().status = status
  })

  it("marks services that need a key and shows each install state with its action", () => {
    expect(html).toMatch(/data-plugin-id="github"[^>]*>[\s\S]*нужен ключ/)
    // The button itself is the state: «Установить» → «Устанавливается…» → «Установлен», or the error with its reason and «Повторить».
    const card = (id: string, next: string) => html.slice(html.indexOf(`data-plugin-id="${id}"`), html.indexOf(`data-plugin-id="${next}"`))
    expect(card("claude:commit-commands", "webapp-testing")).toMatch(/data-plugin-action="installed"[^>]*>(?:<svg[\s\S]*?<\/svg>)Установлен</)
    const installing = card("webapp-testing", "github")
    expect(installing).toMatch(/<button[^>]*disabled=""[^>]*data-plugin-action="installing"[^>]*>(?:<svg[\s\S]*?<\/svg>)Устанавливается…/)
    expect(installing).not.toContain(">Установить<")
    const failed = card("github", "memory")
    expect(failed).toContain("data-plugin-error")
    expect(failed).toContain("Ошибка: Нет доступа к сети или к GitHub")
    expect(failed).toMatch(/data-plugin-action="error"[^>]*>(?:<svg[\s\S]*?<\/svg>)Повторить/)
    expect(card("memory", "canvas-design")).toMatch(/data-plugin-action="outdated"[^>]*>(?:<svg[\s\S]*?<\/svg>)Обновить</)
    expect(html).toContain("Удалить")
  })

  it("opens the installed view on a routed item", () => {
    overview().installed = INSTALLED
    const installed = renderTab({ initialSelection: { itemId: "plugin:claude-plugins-official:commit-commands" } })
    expect(installed).toContain('data-plugin-view="installed"')
    expect(installed).not.toContain("data-plugin-catalog")
    overview().installed = []
  })
})
