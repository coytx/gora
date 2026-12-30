import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { isWebBuild, shortcutLabel } from "../../lib/utils/platform"
import { UnfoldSidebarButton } from "../sidebar/unfold-sidebar-button"
import { ModelsSettingsPane } from "./models/models-settings-pane"
import { useEffect, useMemo, useRef, useState } from "react"
import { PanelLeft, Search, X } from "../../icons/gora"
import { devToolsUnlockedAtom } from "../../lib/atoms"
import { useT } from "../../lib/i18n"
import { useRuntimeTarget, isProfileFenced, isServerTargetBlocked } from "../../lib/runtime-target"
import { desktopViewAtom, selectedProjectAtom } from "../agents/atoms"
import { AgentsAppearanceTab } from "../../components/dialogs/settings-tabs/agents-appearance-tab"
import { AgentsBetaTab } from "../../components/dialogs/settings-tabs/agents-beta-tab"
import { AgentsCustomAgentsTab } from "../../components/dialogs/settings-tabs/agents-custom-agents-tab"
import { AgentsDebugTab } from "../../components/dialogs/settings-tabs/agents-debug-tab"
import { AgentsKeyboardTab } from "../../components/dialogs/settings-tabs/agents-keyboard-tab"
import { AgentsPreferencesTab } from "../../components/dialogs/settings-tabs/agents-preferences-tab"
import { AgentsProfileTab } from "../../components/dialogs/settings-tabs/agents-profile-tab"
import { AgentsProjectsTab } from "../../components/dialogs/settings-tabs/agents-project-worktree-tab"
import { AgentsSkillsTab } from "../../components/dialogs/settings-tabs/agents-skills-tab"
import { AgentsPluginsTab } from "../../components/dialogs/settings-tabs/agents-plugins-tab"
import { AgentToolsetsTab } from "./agent-toolsets/agent-toolsets-tab"
import { ModulesSettingsPane } from "../modules/modules-settings-pane"
import { ServersPane } from "../servers/servers-pane"
import { SecretsPane } from "../secrets/secrets-pane"
import { TelegramSettings } from "./telegram-settings"
import { GithubCard } from "../github/github-card"
import { FigmaSettings } from "./figma-settings"
import { MacExecutorSettings } from "../mac-executor"
import { TeamSettings } from "./team-settings"
import { MacAccessTab } from "../mac-executor/mac-access-tab"
import { AgentsServerRuntimeTab } from "../../components/dialogs/settings-tabs/agents-server-runtime-tab"
import { DiskCards, LoginItemRow } from "../finder/disk-cards"
import { ProvidersPage } from "../providers/provider-list"
import { LocalModelsPage } from "./local-models/local-models-page"
import { PhoneEmulatorPage } from "./phone-emulator/phone-emulator-page"
import { AgentsModelsTab } from "../../components/dialogs/settings-tabs/agents-models-tab"
import { EgressProxySettings } from "./egress-proxy-settings"
import { AgentsVoiceTab } from "../../components/dialogs/settings-tabs/agents-voice-tab"
import { ChatViewSettings } from "./chat-view-settings"
import { StorageSettings } from "./storage-settings"
import { ModelApiPage } from "./model-api-page"
import { SETTINGS_SECTIONS, SETTINGS_TABS, showsMacOnlySettings, isCollectionPane, searchSettings, settingsKeyboardIntent, settingsSelectionForRoute, settingsTabForRoute, type SettingsRoute } from "./settings-model"
import { clearSettingsDrafts, hasSettingsDrafts, reportSettingsDirty } from "./settings-editing"
import { settingsRouteAtom, settingsSidebarWidthAtom, settingsMobileNavigationOpenAtom } from "./settings-state"
import { ResizableSidebar } from "../../components/ui/resizable-sidebar"
import { SettingsGroupNavigation, SettingsSidebar } from "./settings-sidebar"
import { SettingsDisclosure, SettingsSection } from "./settings-layout"
import { Button } from "../../components/ui/button"
import { usePhoneShell } from "../mobile-shell/viewport"
import { PhoneSettingsRoot } from "../mobile-shell/phone/areas/spaces-services-settings/settings-root"
import "./settings.css"

/** One pane per page; pages cache their state while settings stay open. */
export function settingsPaneKey(route: SettingsRoute) {
  return `${route.group}:${route.section}`
}

/** The section to scroll to; projects focus theirs inside the project detail. */
function findAnchor(pane: HTMLElement | null | undefined, anchor: string) {
  if (!pane || !/^[a-z][a-z0-9-]*$/.test(anchor)) return null
  return pane.querySelector<HTMLElement>(`[data-settings-section="${anchor}"]`)
}

/** On a phone Настройки are a list of pages and each page is its own screen (phone/areas/spaces-services-settings); elsewhere the two-column view. */
export function SettingsContent() {
  return usePhoneShell() ? <PhoneSettingsRoot /> : <DesktopSettingsContent />
}

function DesktopSettingsContent() {
  const t = useT()
  const [route, setRoute] = useAtom(settingsRouteAtom)
  const setDesktopView = useSetAtom(desktopViewAtom)
  const selectedProject = useAtomValue(selectedProjectAtom)
  const unlocked = useAtomValue(devToolsUnlockedAtom)
  const showDebug = import.meta.env.DEV || unlocked
  const runtime = useRuntimeTarget()
  const blocked = isProfileFenced(runtime.target) || isServerTargetBlocked(runtime.target)
  const [query, setQuery] = useState("")
  const [menuOpen, setMenuOpen] = useAtom(settingsMobileNavigationOpenAtom)
  const highlightSearchResult = useRef(false)
  const [visited, setVisited] = useState<Map<string, SettingsRoute>>(() => new Map())
  const searchRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const key = settingsPaneKey(route)
  const section = SETTINGS_SECTIONS.find(section => section.group === route.group && section.section === route.section) ?? SETTINGS_SECTIONS[0]!
  const results = searchSettings(query, { showDebug })
  const panes = new Map(visited)
  // The server pages stay reachable while the profile is fenced or the server is down.
  // So does "AI access to Mac": it is this Mac's own state (Stop, pause, mode), not profile state.
  const reachableWhileBlocked = route.group === "server" || key === "ai:mac"
  const canMount = !blocked || reachableWhileBlocked
  if (canMount && (!section.debug || showDebug)) panes.set(key, route)

  useEffect(() => {
    if (section.debug && !showDebug) { setRoute({ group: "about", section: "version" }); return }
    if (!canMount) return
    setVisited(previous => {
      const next = new Map(previous)
      next.set(key, route)
      return next
    })
    setMenuOpen(false)
    const highlight = highlightSearchResult.current
    highlightSearchResult.current = false
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let tries = 0
    // Sections mount as their data arrives: retry briefly before settling on the page top.
    const land = () => {
      if (cancelled) return
      const pane = rootRef.current?.querySelector<HTMLElement>(".settings-pane:not([hidden])")
      const target = route.anchor ? findAnchor(pane, route.anchor) : null
      if (route.anchor && !target && tries++ < 30) { timer = setTimeout(land, 80); return }
      const destination = target ?? pane?.querySelector<HTMLElement>(".settings-page-title h1") ?? pane
      if (!destination) return
      if (target) target.scrollIntoView({ block: "start" })
      else if (!isCollectionPane(section, route.anchor)) pane?.scrollTo({ top: 0 })
      if (!destination.hasAttribute("tabindex")) destination.setAttribute("tabindex", "-1")
      destination.focus({ preventScroll: true })
      if (highlight) {
        destination.classList.add("settings-focus-highlight")
        setTimeout(() => destination.classList.remove("settings-focus-highlight"), 1600)
      }
    }
    const frame = requestAnimationFrame(land)
    return () => { cancelled = true; cancelAnimationFrame(frame); if (timer) clearTimeout(timer) }
  }, [route, key, section, showDebug, setRoute, canMount])

  useEffect(() => {
    const onDirty = (event: Event) => {
      const detail = (event as CustomEvent<{id?: string; dirty?: boolean}>).detail
      if (detail?.id) reportSettingsDirty(detail.id, !!detail.dirty)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const overlayOpen = !!document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')
      const intent = settingsKeyboardIntent(event, overlayOpen)
      if (intent === "search") { event.preventDefault(); event.stopPropagation(); searchRef.current?.focus(); return }
      if (intent !== "escape") return
      // Dialogs/popovers own Escape before the settings view. A document
      // listener can run before Radix's window listener, so inspect open layers.
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')) return
      if (query) { event.preventDefault(); setQuery(""); return }
      if (menuOpen) { event.preventDefault(); setMenuOpen(false); return }
      event.preventDefault(); setDesktopView(null)
    }
    const onBeforeUnload = (event: BeforeUnloadEvent) => { if (hasSettingsDrafts()) { event.preventDefault(); event.returnValue = "" } }
    window.addEventListener("gora:settings-dirty", onDirty)
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => {
      window.removeEventListener("gora:settings-dirty", onDirty)
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("beforeunload", onBeforeUnload)
    }
  }, [query, menuOpen, setDesktopView])
  useEffect(() => () => { clearSettingsDrafts(); setMenuOpen(false) }, [setMenuOpen])

  const openResult = (index: number) => {
    const item = results[index]
    if (!item) return
    highlightSearchResult.current = true
    setRoute({ group: item.group, section: item.section, ...(item.anchor ? { anchor: item.anchor } : {}) })
    setQuery("")
  }

  return <div className="gora-settings-workspace" ref={rootRef}>
    <ResizableSidebar isOpen onClose={() => {}} widthAtom={settingsSidebarWidthAtom} minWidth={184} maxWidth={300} side="left" className="settings-shell-sidebar" disableClickToClose>
      <SettingsSidebar />
    </ResizableSidebar>
    <div className="gora-settings">
    <header className="settings-header gora-drag-region">
      <UnfoldSidebarButton />
      <button type="button" className="settings-header-menu" aria-label={t("settings.sidebar.navLabel")} aria-expanded={menuOpen} onClick={() => setMenuOpen(value => !value)}><PanelLeft /></button>
      <label className="settings-search"><Search aria-hidden="true" /><input ref={searchRef} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); openResult(0) } }} aria-label={t("settings.content.searchLabel")} placeholder={t("settings.content.searchPlaceholder")} />{query ? <button type="button" aria-label={t("settings.content.clearSearch")} onClick={() => {setQuery(""); searchRef.current?.focus()}}><X /></button> : <kbd>{shortcutLabel("⌘K")}</kbd>}</label>
    </header>
    {menuOpen && <div className="settings-mobile-navigation"><SettingsGroupNavigation onNavigate={() => setMenuOpen(false)} /></div>}
    {query && <div className="settings-search-results" aria-live="polite"><div className="settings-search-heading"><h1>{t("settings.content.searchHeading")}</h1></div><p>{results.length ? t("settings.content.results") : t("settings.content.noMatches")}</p>{results.map((item, index) => <button type="button" key={item.id} data-settings-result={item.id} onClick={() => openResult(index)}><span>{item.label}</span><small>{item.trail}</small></button>)}</div>}
    <div className="settings-panes" hidden={!!query}>
      {blocked && !reachableWhileBlocked && <div className="settings-runtime-unavailable"><h2>{t("settings.content.unavailable.title")}</h2><p>{isProfileFenced(runtime.target) ? t("settings.content.unavailable.fenced") : t("settings.content.unavailable.down")}</p>{!isWebBuild() && <Button type="button" variant="outline" onClick={() => setRoute({group:"server",section:"connection"})}>{t("settings.content.unavailable.openConnection")}</Button>}</div>}
      {[...panes].map(([paneKey, savedRoute]) => {
        const active = paneKey === key
        const liveRoute = active ? route : savedRoute
        const paneSection = SETTINGS_SECTIONS.find(item => item.group === liveRoute.group && item.section === liveRoute.section) ?? SETTINGS_SECTIONS[0]!
        const collection = isCollectionPane(paneSection, liveRoute.anchor)
        const tabs = SETTINGS_TABS[paneSection.id]
        const activeTab = settingsTabForRoute(paneSection.id, liveRoute.anchor)
        return <div className={`settings-pane${collection ? " settings-pane-collection" : ""}`} hidden={!active || (blocked && !reachableWhileBlocked)} key={paneKey} aria-label={active ? section.label : undefined} data-settings-page={paneKey}>
          <div className="settings-page-heading"><div className="settings-page-title"><h1>{paneSection.label}</h1></div>
            {tabs && <div className="settings-tabs" role="tablist" aria-label={paneSection.label}>
              {tabs.map(tab => <button type="button" role="tab" key={tab.id} aria-selected={tab.id === activeTab} data-settings-section={tab.id} onClick={() => { if (tab.id !== activeTab) setRoute({ group: liveRoute.group, section: liveRoute.section, anchor: tab.id }) }}>{tab.label}</button>)}
            </div>}
          </div>
          <div className={collection ? "settings-collection-host" : "settings-form-body settings-page-body"}>{<SettingsPaneBody route={liveRoute} tab={activeTab} selectedProjectId={selectedProject?.id} active={active && !query && !blocked} showDebug={showDebug} serverConnected={runtime.target?.kind === "server" && runtime.target.status === "connected"} />}</div>
        </div>
      })}
    </div>
    </div>
  </div>
}

export function SettingsPaneBody({ route: savedRoute, tab, selectedProjectId, active, showDebug, serverConnected }: { route: SettingsRoute; tab?: string; selectedProjectId?: string; active: boolean; showDebug: boolean; serverConnected: boolean }) {
    const t = useT()
    const initialSelection = useMemo(() => settingsSelectionForRoute(savedRoute, selectedProjectId), [savedRoute, selectedProjectId])
    switch (settingsPaneKey(savedRoute)) {
      case "general:general": return <>
        <AgentsPreferencesTab section="general" embedded />
        {!isWebBuild() && <LoginItemRow />}
        <SettingsSection id="profile" title={t("settingsGeneral.profileTab.title")}><AgentsProfileTab embedded /></SettingsSection>
      </>
      case "general:modules": return <ModulesSettingsPane />
      case "general:appearance": return <><AgentsAppearanceTab embedded /><ChatViewSettings /></>
      case "general:keyboard": return <AgentsKeyboardTab embedded active={active} initialSelection={initialSelection} />
      case "ai:providers": return <ProvidersPage anchor={savedRoute.anchor} />
      case "ai:models": return <>
        <SettingsSection id="defaults"><ModelsSettingsPane open={savedRoute.anchor === "exceptions"} /></SettingsSection>
        <SettingsDisclosure id="visibility" title={t("settings.content.panes.visibility.title")} info={t("settings.content.panes.visibility.description")} open={savedRoute.anchor === "visibility"}><AgentsModelsTab section="models" embedded /></SettingsDisclosure>
      </>
      case "ai:local-models": return <LocalModelsPage />
      case "ai:phone-emulator": return <PhoneEmulatorPage />
      case "ai:behavior": return <AgentsPreferencesTab section="behavior" embedded />
      case "ai:mac": return <MacAccessTab />
      case "ai:voice": return <AgentsVoiceTab embedded />
      case "tools:extensions":
        return tab === "agents" ? <AgentsCustomAgentsTab embedded initialSelection={initialSelection} />
          : tab === "agent-tools" ? <AgentToolsetsTab />
          : tab === "plugins" ? <AgentsPluginsTab embedded initialSelection={initialSelection} anchor={savedRoute.anchor} />
          : <AgentsSkillsTab embedded initialSelection={initialSelection} />
      case "tools:secrets": return <SecretsPane embedded />
      case "tools:integrations": return <><GithubCard /><FigmaSettings /></>
      case "tools:projects": return <AgentsProjectsTab embedded initialSelection={initialSelection} section={savedRoute.anchor} />
      case "server:connection":
        return tab === "files" ? <SettingsSection id="finder" title={t("settings.content.panes.finder.title")} description={t("settings.content.panes.finder.description")}>
            <DiskCards serverConnected={serverConnected} />
          </SettingsSection>
          : tab === "servers" ? <ServersPane />
          : <AgentsServerRuntimeTab embedded part="connection" />
      case "server:storage": return <StorageSettings />
      case "server:api": return <ModelApiPage serverConnected={serverConnected} />
      case "server:devices": return <>
        <AgentsServerRuntimeTab embedded part="devices" />
        {showsMacOnlySettings() && <SettingsSection id="mac-access" title={t("settings.content.panes.macAccess.title")} description={t("settings.content.panes.macAccess.description")}><MacExecutorSettings embedded /></SettingsSection>}
      </>
      case "server:team": return <TeamSettings serverConnected={serverConnected} />
      case "server:proxy": return <EgressProxySettings />
      case "server:telegram": return <TelegramSettings />
      case "about:version": return <AgentsBetaTab embedded />
      case "about:diagnostics": return showDebug ? <AgentsDebugTab embedded /> : null
      default: return null
    }
  }
