import { currentIntlLocale, translate } from "../../lib/i18n"
import { isLinux, isWebBuild, isWindows } from "../../lib/utils/platform"

export type SettingsGroupId = "general" | "ai" | "tools" | "server" | "about"
/** A caption of the sidebar. A page keeps its id (`server:devices`) wherever it is shown, so links never break when it moves under another caption. */
export type SettingsCaptionId = SettingsGroupId | "people"
export type SettingsRoute = {
  group: SettingsGroupId
  /** The page inside the group. */
  section: string
  /** A titled section on the page (`data-settings-section`), scrolled to and highlighted. */
  anchor?: string
  itemId?: string
  provider?: string
  projectId?: string
  scope?: string
}
/** A titled section of a page; search lands on it. */
export type SettingsAnchor = { id: string; label: string; keywords: string }
/** One sidebar item = one page: a single vertical scroll of titled sections. */
export type SettingsSection = Omit<SettingsRoute, "anchor"> & { id: string; /** The sidebar caption the page stands under; its own group unless said otherwise. */ caption: SettingsCaptionId; label: string; description: string; keywords: string; debug?: boolean; /** Exists on the Mac only (the Mac executor): left out on Windows and Linux. */ macOnly?: boolean; collection?: boolean; /** Tabs of a collection page where only some tabs are lists. */ collectionTabs?: string[]; anchors: SettingsAnchor[] }
export type SettingsSearchResult = { id: string; group: SettingsGroupId; section: string; anchor?: string; label: string; trail: string }

/** Labels read their text at access time, so they follow the interface language. */
const camel = (id: string) => id.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())
const text = (key: string) => translate(`settings.model.${key}`)
const group = (id: SettingsCaptionId) => ({ id, get label() { return text(`groups.${id}`) } })
/** Sidebar captions (not clickable). */
export const SETTINGS_GROUPS: Array<{ id: SettingsCaptionId; label: string }> = [
  group("general"), group("ai"), group("tools"), group("server"), group("people"), group("about"),
]
const page = (groupId: SettingsGroupId, name: string, anchorIds: string[] = [], extra: Partial<SettingsSection> = {}): SettingsSection => {
  const key = `pages.${groupId}.${name}`
  const anchors = anchorIds.map((id): SettingsAnchor => ({ id, get label() { return text(`${key}.anchors.${camel(id)}.label`) }, get keywords() { return text(`${key}.anchors.${camel(id)}.keywords`) } }))
  // In the browser «Сервер и файлы» holds the owner's servers only, so it is described as that.
  const descriptionKey = groupId === "server" && name === "connection" && isWebBuild() ? "webDescription" : "description"
  return { group: groupId, caption: groupId, section: name, id: `${groupId}:${name}`, get label() { return text(`${key}.label`) }, get description() { return text(`${key}.${descriptionKey}`) }, get keywords() { return text(`${key}.keywords`) }, anchors, ...extra }
}
/** The Mac executor (AI access to this Mac, Keychain quick access, mirror) is a macOS-only feature: its pages are not drawn elsewhere. */
export const showsMacOnlySettings = (): boolean => !isWindows() && !isLinux()
const ALL_SETTINGS_SECTIONS: SettingsSection[] = [
  page("general", "general", isWebBuild() ? ["notifications", "navigation", "profile"] : ["notifications", "navigation", "startup", "profile"]),
  page("general", "appearance", ["chat-view"]),
  page("general", "modules"),
  page("general", "keyboard"),

  page("ai", "providers", ["connections", "accounts", "limits", "agent-spend", "advanced"]),
  page("ai", "models", ["defaults", "exceptions", "helpers", "visibility"]),
  page("ai", "local-models"),
  page("ai", "behavior", ["behavior"]),
  page("ai", "voice", ["voice-recognition", "voice-synthesis", "voice-dictionary", "voice-keys"]),
  page("ai", "mac", ["setup", "permissions", "mode", "activity"], { macOnly: true }),

  page("tools", "projects", ["project", "git", "worktree", "servers", "secrets", "structure"]),
  page("tools", "integrations", ["github", "figma"]),
  page("tools", "extensions", ["skills", "agents", "plugins", "mcp", "agent-tools"], { collectionTabs: ["skills", "agents", "plugins"] }),
  page("tools", "secrets"),
  page("ai", "phone-emulator", ["android", "iphone"], { caption: "tools" }),

  // The tunnel and Finder parts manage this Mac's link to a server, so a browser gets the servers alone.
  page("server", "connection", isWebBuild() ? ["servers"] : ["connection", "finder", "servers"], { collectionTabs: ["servers"] }),
  page("server", "storage", ["cleanup", "previews"]),
  page("server", "proxy", ["proxy", "status"]),

  page("server", "team", ["members", "invites", "access"], { caption: "people" }),
  page("server", "devices", showsMacOnlySettings() ? ["phone-pairing", "trusted-devices", "web-access", "mac-access"] : ["phone-pairing", "trusted-devices", "web-access"], { caption: "people" }),
  page("server", "api", ["model-api"], { caption: "people" }),
  page("server", "telegram", ["bot", "access", "chats", "business", "whatsapp", "journal"], { caption: "people" }),

  page("about", "version"),
  page("about", "diagnostics", [], { debug: true }),
]
/** Every page, in the order of the sidebar and of the phone list. */
export const SETTINGS_SECTIONS: SettingsSection[] = ALL_SETTINGS_SECTIONS.filter(section => !section.macOnly || showsMacOnlySettings())

/** Pages made of tabs. A tab is picked by the route anchor; deep anchors inside a tab name that tab too. */
export type SettingsTabDef = { id: string; label: string; anchors: string[] }
const tab = (pageKey: string, id: string, anchors: string[] = []): SettingsTabDef => ({ id, anchors: [id, ...anchors], get label() { return text(`tabs.${pageKey}.${camel(id)}`) } })
/** «Плагины» holds the MCP servers too (a bare server is a plugin with one server): the `mcp` anchor of older links opens that tab. */
export const SETTINGS_TABS: Record<string, SettingsTabDef[]> = {
  "tools:extensions": [tab("extensions", "skills"), tab("extensions", "agents"), tab("extensions", "plugins", ["mcp"]), tab("extensions", "agent-tools")],
  "server:connection": [...(isWebBuild() ? [] : [tab("connection", "connection"), tab("connection", "files", ["finder", "vault"])]), tab("connection", "servers")],
}
/** The tab a route shows: the one that owns the anchor, otherwise the first. */
export function settingsTabForRoute(pageId: string, anchor?: string): string | undefined {
  const tabs = SETTINGS_TABS[pageId]
  if (!tabs) return undefined
  return (anchor ? tabs.find(item => item.anchors.includes(anchor)) : undefined)?.id ?? tabs[0]!.id
}
/** Whether the page body is a list + detail pane (full height, no page scroll) for this route. */
export function isCollectionPane(section: SettingsSection, anchor?: string): boolean {
  if (section.collection) return true
  return !!section.collectionTabs?.includes(settingsTabForRoute(section.id, anchor) ?? "")
}

/** Destinations from before the current layout, kept for deep links. A value may be moved again. */
const MOVED: Record<string, string> = {
  "general:notifications": "general:general#notifications", "general:navigation": "general:general#navigation", "general:profile": "general:general#profile",
  "ai:connections": "ai:providers#connections", "ai:accounts": "ai:providers#accounts", "ai:acp": "ai:providers#advanced", "ai:endpoint": "ai:providers#advanced", "ai:limits": "ai:providers#limits",
  "ai:defaults": "ai:models#defaults",
  "tools:skills": "tools:extensions#skills", "tools:agents": "tools:extensions#agents", "tools:mcp": "tools:extensions#mcp", "tools:plugins": "tools:extensions#plugins",
  "projects:projects": "tools:projects", "projects:project": "tools:projects#project", "projects:git": "tools:projects#git", "projects:worktree": "tools:projects#worktree", "projects:servers": "tools:projects#servers",
  "server:runtime": "server:connection", "server:files": "server:connection#files", "server:servers": "server:connection#servers", "server:vault": "server:connection#vault",
  "server:devices": "server:devices#trusted-devices", "server:model-api": "server:api", "server:cleanup": "server:storage#cleanup", "ai:helpers": "ai:models#helpers", "server:mac-access": "server:devices#mac-access", "server:companion": "server:devices#trusted-devices",
}
/** Sections that moved to another page and kept their name. */
const MOVED_ANCHORS: Record<string, string> = { "tools:extensions#agent-spend": "ai:providers" }
export const LEGACY_SETTINGS_ALIASES: Record<string, string> = {
  profile: "general:general#profile", appearance: "general:appearance", preferences: "general:general", keyboard: "general:keyboard",
  providers: "ai:providers", models: "ai:models", "acp-agents": "ai:providers#advanced", skills: "tools:extensions#skills", agents: "tools:extensions#agents", mcp: "tools:extensions#mcp", plugins: "tools:extensions#plugins",
  projects: "tools:projects", worktrees: "tools:projects#worktree", "server-runtime": "server:connection", "remote-control": "server:devices#trusted-devices", beta: "about:version", debug: "about:diagnostics",
}
export function resolveSettingsRoute(id: string, context?: SettingsRoute | null): SettingsRoute {
  let current = LEGACY_SETTINGS_ALIASES[id] ?? (id === "github" ? "tools:integrations#github" : id)
  let anchorId: string | undefined
  // Follow moves until the page exists; the first anchor named wins (the most specific one).
  for (let step = 0; step < 4; step++) {
    const [base = "", hash] = current.split("#")
    if (hash && !anchorId) anchorId = hash
    const moved = MOVED[base]
    if (!moved) { current = base; break }
    const [target = "", movedHash] = moved.split("#")
    if (movedHash && !anchorId) anchorId = movedHash
    if (target === base) { current = target; break }
    current = target
  }
  // A section that moved to another page: old links name the page it was on.
  const elsewhere = MOVED_ANCHORS[`${current}#${anchorId ?? ""}`]
  if (elsewhere) current = elsewhere
  const found = SETTINGS_SECTIONS.find(x => x.id === current) ?? SETTINGS_SECTIONS.find(x => x.group === current) ?? SETTINGS_SECTIONS[0]!
  // Identity (item, provider, project) travels only within the same page and, on tabbed pages, the same tab.
  const same = context?.group === found.group && context.section === found.section && settingsTabForRoute(found.id, context.anchor) === settingsTabForRoute(found.id, anchorId)
  const route: SettingsRoute = { group: found.group, section: found.section, ...(same ? context : {}) }
  if (anchorId) route.anchor = anchorId
  else delete route.anchor
  return route
}
export function settingsRouteId(route: SettingsRoute) {
  return `${route.group}:${route.section}${route.anchor ? `#${route.anchor}` : ""}`
}

const lower = (value: string) => value.toLocaleLowerCase(currentIntlLocale())
/** Pages and their titled sections; a section hit lands on that exact section. */
export function searchSettings(query: string, options: { showDebug?: boolean } = {}): SettingsSearchResult[] {
  const words = lower(query).trim().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const scored: Array<SettingsSearchResult & { score: number; order: number }> = []
  let order = 0
  for (const item of SETTINGS_SECTIONS) {
    if (item.debug && !options.showDebug) continue
    const groupLabel = SETTINGS_GROUPS.find(g => g.id === item.caption)!.label
    const pageText = lower(`${item.label} ${item.description} ${item.keywords} ${groupLabel}`)
    let anchored = false
    for (const a of item.anchors) {
      const text = lower(`${a.label} ${a.keywords} ${item.label} ${item.keywords}`)
      if (!words.every(word => text.includes(word))) continue
      anchored = true
      const label = lower(a.label)
      const score = words.filter(word => label.includes(word)).length * 2 + words.filter(word => lower(a.keywords).includes(word)).length
      scored.push({ id: `${item.id}#${a.id}`, group: item.group, section: item.section, anchor: a.id, label: a.label, trail: `${item.label} · ${groupLabel}`, score: score + 1, order: order++ })
    }
    if (!anchored && words.every(word => pageText.includes(word))) {
      const score = words.filter(word => lower(item.label).includes(word)).length * 2
      scored.push({ id: item.id, group: item.group, section: item.section, label: item.label, trail: `${groupLabel} · ${item.description}`, score, order: order++ })
    }
  }
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).map(({ score: _score, order: _order, ...result }) => result)
}

export function settingsSelectionForRoute(route: SettingsRoute, currentProjectId?: string) {
  return {
    itemId: route.itemId, provider: route.provider, scope: route.scope,
    projectId: route.projectId ?? (route.section === "projects" || route.scope === "project" ? currentProjectId : undefined),
  }
}
export function settingsKeyboardIntent(event: { key: string; metaKey?: boolean; ctrlKey?: boolean; defaultPrevented?: boolean }, overlayOpen: boolean): "search" | "escape" | null {
  if (event.defaultPrevented || overlayOpen) return null
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") return "search"
  return event.key === "Escape" ? "escape" : null
}
