import { describe, expect, it } from "vitest"
import { LEGACY_SETTINGS_ALIASES, SETTINGS_GROUPS, SETTINGS_SECTIONS, SETTINGS_TABS, isCollectionPane, resolveSettingsRoute, searchSettings, settingsRouteId, settingsSelectionForRoute, settingsKeyboardIntent, settingsTabForRoute } from "./settings-model"

const first = (query: string) => searchSettings(query)[0]?.id

describe("settings destinations", () => {
  it("one level: five group captions over 19 pages (two more for diagnostics) in the approved order", () => {
    expect(SETTINGS_GROUPS.map(x => x.label)).toEqual(["Приложение", "ИИ", "Расширения и проекты", "Сервер и устройства", "Система"])
    expect(SETTINGS_SECTIONS.map(x => x.label)).toEqual([
      "Основные", "Разделы и модули", "Внешний вид", "Сочетания клавиш",
      "Провайдеры и лимиты", "Модели", "Локальные модели", "Эмулятор телефона", "Поведение агентов", "Доступ ИИ к Mac", "Голос",
      "Расширения", "Секреты", "Интеграции", "Проекты",
      "Сервер и файлы", "Команда", "Устройства и доступ", "Прокси / VDS", "Телеграм-бот",
      "О программе", "Диагностика",
    ])
    expect(SETTINGS_SECTIONS.filter(x => !x.debug)).toHaveLength(21)
    // Pages are grouped contiguously, so the sidebar reads top to bottom.
    const order = SETTINGS_SECTIONS.map(x => SETTINGS_GROUPS.findIndex(g => g.id === x.group))
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })
  it("resolves every old destination to a concrete page and section", () => {
    expect(Object.keys(LEGACY_SETTINGS_ALIASES)).toHaveLength(17)
    for (const old of Object.keys(LEGACY_SETTINGS_ALIASES)) expect(SETTINGS_SECTIONS.some(x => x.group === resolveSettingsRoute(old).group && x.section === resolveSettingsRoute(old).section)).toBe(true)
    expect(resolveSettingsRoute("models")).toEqual({ group: "ai", section: "models" })
    expect(resolveSettingsRoute("providers")).toEqual({ group: "ai", section: "providers" })
    expect(resolveSettingsRoute("acp-agents")).toEqual({ group: "ai", section: "providers", anchor: "advanced" })
    expect(resolveSettingsRoute("skills")).toEqual({ group: "tools", section: "extensions", anchor: "skills" })
    expect(resolveSettingsRoute("mcp")).toEqual({ group: "tools", section: "extensions", anchor: "mcp" })
    expect(resolveSettingsRoute("plugins")).toEqual({ group: "tools", section: "extensions", anchor: "plugins" })
    expect(resolveSettingsRoute("agents")).toEqual({ group: "tools", section: "extensions", anchor: "agents" })
    expect(resolveSettingsRoute("profile")).toEqual({ group: "general", section: "general", anchor: "profile" })
    expect(resolveSettingsRoute("worktrees")).toEqual({ group: "tools", section: "projects", anchor: "worktree" })
    expect(resolveSettingsRoute("projects")).toEqual({ group: "tools", section: "projects" })
    expect(resolveSettingsRoute("github")).toEqual({ group: "tools", section: "projects", anchor: "git" })
    expect(resolveSettingsRoute("server-runtime")).toEqual({ group: "server", section: "connection" })
    expect(resolveSettingsRoute("remote-control")).toEqual({ group: "server", section: "devices", anchor: "trusted-devices" })
    expect(resolveSettingsRoute("preferences")).toEqual({ group: "general", section: "general" })
    expect(resolveSettingsRoute("server")).toEqual({ group: "server", section: "connection" })
  })
  it("maps the previous two-level and one-level ids used by deep links, whatever page they moved to", () => {
    const moved: Record<string, string> = {
      "general:notifications": "general:general#notifications", "general:navigation": "general:general#navigation", "general:profile": "general:general#profile",
      "ai:connections": "ai:providers#connections", "ai:accounts": "ai:providers#accounts", "ai:endpoint": "ai:providers#advanced", "ai:acp": "ai:providers#advanced", "ai:limits": "ai:providers#limits",
      "ai:defaults": "ai:models#defaults", "ai:models": "ai:models",
      "tools:skills": "tools:extensions#skills", "tools:agents": "tools:extensions#agents", "tools:mcp": "tools:extensions#mcp", "tools:plugins": "tools:extensions#plugins",
      "projects:projects": "tools:projects", "projects:project": "tools:projects#project", "projects:git": "tools:projects#git", "projects:servers": "tools:projects#servers", "projects:worktree": "tools:projects#worktree",
      "server:runtime": "server:connection", "server:devices": "server:devices#trusted-devices", "server:files": "server:connection#files", "server:servers": "server:connection#servers",
      "server:vault": "server:connection#vault", "server:mac-access": "server:devices#mac-access", "server:companion": "server:devices#trusted-devices",
      "about:version": "about:version",
    }
    for (const [old, next] of Object.entries(moved)) expect(settingsRouteId(resolveSettingsRoute(old)), old).toBe(next)
    // A new id with an anchor round-trips; an old page id with an inner anchor keeps the inner anchor.
    expect(resolveSettingsRoute("server:connection#finder")).toEqual({ group: "server", section: "connection", anchor: "finder" })
    expect(resolveSettingsRoute("server:files#finder")).toEqual({ group: "server", section: "connection", anchor: "finder" })
    expect(resolveSettingsRoute("projects:projects#git")).toEqual({ group: "tools", section: "projects", anchor: "git" })
    expect(resolveSettingsRoute("tools:skills#x")).toEqual({ group: "tools", section: "extensions", anchor: "x" })
  })
  it("pages made of tabs open the tab that owns the anchor; list-and-detail tabs are full-height panes", () => {
    const extensions = SETTINGS_SECTIONS.find(x => x.id === "tools:extensions")!
    const connection = SETTINGS_SECTIONS.find(x => x.id === "server:connection")!
    expect(SETTINGS_TABS["tools:extensions"]!.map(x => x.label)).toEqual(["Навыки", "Агенты", "Плагины", "Инструменты агентов"])
    expect(SETTINGS_TABS["server:connection"]!.map(x => x.label)).toEqual(["Подключение", "Диски и файлы", "Мои серверы"])
    expect(settingsTabForRoute("tools:extensions")).toBe("skills")
    // MCP servers live in «Плагины»: an old link to the MCP tab opens that tab.
    expect(settingsTabForRoute("tools:extensions", "mcp")).toBe("plugins")
    expect(isCollectionPane(extensions, "mcp")).toBe(true)
    expect(settingsTabForRoute("tools:extensions", "stale")).toBe("skills")
    expect(settingsTabForRoute("server:connection", "finder")).toBe("files")
    expect(settingsTabForRoute("server:connection", "servers")).toBe("servers")
    expect(settingsTabForRoute("ai:models")).toBeUndefined()
    expect(isCollectionPane(extensions, "plugins")).toBe(true)
    expect(isCollectionPane(connection)).toBe(false)
    expect(isCollectionPane(connection, "finder")).toBe(false)
    expect(isCollectionPane(connection, "servers")).toBe(true)
  })
  it("preserves provider/project/scope identity without carrying it into a different destination", () => {
    expect(resolveSettingsRoute("mcp", { group: "tools", section: "extensions", anchor: "mcp", itemId: "same-name", provider: "codex", projectId: "p1", scope: "global" })).toMatchObject({ provider: "codex", projectId: "p1", scope: "global", itemId: "same-name" })
    // Another tab of the same page is another destination.
    expect(resolveSettingsRoute("skills", { group: "tools", section: "extensions", anchor: "mcp", itemId: "same-name", provider: "codex" }).itemId).toBeUndefined()
    expect(resolveSettingsRoute("ai:models", { group: "tools", section: "extensions", anchor: "mcp", itemId: "same-name" }).itemId).toBeUndefined()
    expect(resolveSettingsRoute("tools:extensions", { group: "tools", section: "extensions", anchor: "stale" }).anchor).toBeUndefined()
  })
  it("search lands on the exact section, not just the page", () => {
    expect(first("finder")).toBe("server:connection#finder")
    expect(first("диск")).toBe("server:connection#finder")
    expect(first("телефон")).toBe("server:devices#phone-pairing")
    expect(first("сопряжение")).toBe("server:devices#phone-pairing")
    expect(first("модель по умолчанию")).toBe("ai:models#defaults")
    expect(first("ключ")).toBe("ai:providers#connections")
    expect(first("голос клонирование")).toBe("ai:voice#voice-synthesis")
    expect(first("постоянный доступ")).toBe("ai:mac#mode")
    expect(first("worktree")).toBe("tools:projects#worktree")
    expect(first("структура бэкенда")).toBe("tools:projects#structure")
    expect(first("backend structure")).toBe("tools:projects#structure")
    expect(first("личное облако")).toBe("server:connection#vault")
  })
  it("searches Russian and old English labels, hides gated diagnostics and does not index field values", () => {
    expect(searchSettings("whisper").map(x=>x.id)).toContain("ai:voice#voice-recognition")
    expect(searchSettings("сочетания").map(x=>x.id)).toContain("general:keyboard")
    expect(searchSettings("debug")).toEqual([])
    expect(searchSettings("debug", { showDebug: true }).map(x=>x.id)).toContain("about:diagnostics")
    expect(searchSettings("secret-owner-key")).toEqual([])
  })
  it("does not inject a workspace project into plugin or global item identity", () => {
    expect(settingsSelectionForRoute({group:"tools",section:"extensions",anchor:"skills",scope:"plugin",itemId:"plugin-skill"}, "workspace").projectId).toBeUndefined()
    expect(settingsSelectionForRoute({group:"tools",section:"extensions",anchor:"mcp",scope:"global",provider:"codex",itemId:"server"}, "workspace").projectId).toBeUndefined()
    expect(settingsSelectionForRoute({group:"tools",section:"projects",anchor:"worktree"}, "workspace").projectId).toBe("workspace")
    expect(settingsSelectionForRoute({group:"tools",section:"extensions",anchor:"skills",scope:"project"}, "workspace").projectId).toBe("workspace")
  })
  it("lets the shortcut recorder and nested overlays consume Escape and command K first", () => {
    expect(settingsKeyboardIntent({key:"Escape",defaultPrevented:true},false)).toBeNull()
    expect(settingsKeyboardIntent({key:"k",metaKey:true,defaultPrevented:true},false)).toBeNull()
    expect(settingsKeyboardIntent({key:"Escape"},true)).toBeNull()
    expect(settingsKeyboardIntent({key:"k",ctrlKey:true},false)).toBe("search")
    expect(settingsKeyboardIntent({key:"Escape"},false)).toBe("escape")
  })
})

describe("Провайдеры page", () => {
  it("is found by outrun, openrouter and ключ, and by adding a provider", () => {
    for (const query of ["outrun", "openrouter", "ключ", "добавить провайдера", "ollama", "api key"]) expect(searchSettings(query).some(r => r.id.startsWith("ai:providers")), query).toBe(true)
  })
  it("keeps the old anchors working as aliases (connections, accounts, acp, advanced)", () => {
    const page = SETTINGS_SECTIONS.find(x => x.id === "ai:providers")!
    expect(page.anchors.map(a => a.id)).toEqual(["connections", "accounts", "limits", "advanced"])
    expect(resolveSettingsRoute("ai:connections")).toEqual({ group: "ai", section: "providers", anchor: "connections" })
    expect(resolveSettingsRoute("ai:accounts")).toEqual({ group: "ai", section: "providers", anchor: "accounts" })
    expect(resolveSettingsRoute("ai:acp")).toEqual({ group: "ai", section: "providers", anchor: "advanced" })
    expect(resolveSettingsRoute("ai:limits")).toEqual({ group: "ai", section: "providers", anchor: "limits" })
    expect(resolveSettingsRoute("ai:endpoint")).toEqual({ group: "ai", section: "providers", anchor: "advanced" })
    expect(resolveSettingsRoute("ai:providers#advanced")).toEqual({ group: "ai", section: "providers", anchor: "advanced" })
  })
})
