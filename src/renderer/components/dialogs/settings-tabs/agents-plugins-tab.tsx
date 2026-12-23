/**
 * Settings → Расширения → Плагины: the one place for everything agents are given from outside. A plugin is a bundle of MCP
 * servers, skills and settings; a bare MCP server added by hand is a plugin with one server, so the former «MCP-серверы» tab
 * is this page's «Установленные» list. Three views: «Установленные» (one list with a status per row and the same actions for
 * every kind: on/off, settings, remove), «Каталог» (one-click install with visible progress and result) and «Добавить свой»
 * (an MCP server, or a plugin from a link or an archive).
 */
import { isWebBuild } from "../../../lib/utils/platform"
import { CollectionDetail, CollectionGroup, CollectionItem, collectionRuntimeAccess, SettingsRuntimeBoundary, type CollectionSelection } from "../../../features/settings/settings-collection"
import { SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "../../../features/settings/settings-layout"
import { useRuntimeTarget } from "../../../lib/runtime-target"
import { useEffect, useMemo, useState, useCallback, type ReactNode } from "react"
import { useAtomValue, useSetAtom } from "jotai"
import { lastSelectedAgentIdAtom, selectedProjectAtom } from "../../../features/agents/atoms"
import type { SettingsTab } from "../../../lib/atoms"
import { openSettingsRouteAtom } from "../../../features/settings/settings-state"
import { trpc } from "../../../lib/trpc"
import { Terminal, ChevronRight, Loader2, Plus, RefreshCw } from "../../../icons/gora"
import { SkillIconFilled, CustomAgentIconFilled, OriginalMCPIcon } from "../../ui/icons"
import { Button } from "../../ui/button"
import { Switch } from "../../ui/switch"
import { toast } from "sonner"
import { useT } from "../../../lib/i18n"
import { getStatusText } from "./mcp/mcp-server-row"
import { SegmentedControl } from "../../ui/segmented-control"
import { IconAction } from "../../ui/icon-action"
import { Trash2 } from "../../../icons/gora"
import { PluginCatalogView, useConfirmInstall, useRemoveCatalogEntry } from "./plugin-catalog-view"
import { entryDescription, type CatalogEntry } from "../../../../shared/plugin-catalog"
import { ExtPluginCard, ExtPluginsView, type ExtPluginView } from "./plugin-ext/ext-plugins-view"
import { AgentsMcpTabContent, CreateMcpServerForm, McpStatusDot, type CollectionExtra } from "./agents-mcp-tab"
import { McpPolicySections } from "./mcp/mcp-policy-sections"
import type { McpServer } from "./mcp"
import type { InstalledPlugin, PluginStatus, ServerHealth } from "../../../../shared/plugin-installed"
import { extHealth, matchesPlugin, STATUS_DOT, STATUS_TONE, statusOfPlugin, toolsCount } from "./plugins-model"
import { usePluginsOverview, type StatusEntry } from "./plugins-state"
import { useLocale } from "../../../lib/i18n"

/** Format plugin name: "pyright-lsp" → "Pyright Lsp" (a name that is already written for people is left alone) */
function formatPluginName(name: string): string {
  if (/[A-Z ]/.test(name)) return name
  return name
    .replace(/-/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
}

interface PluginComponent {
  name: string
  description?: string
}

interface PluginData {
  name: string
  version: string
  description?: string
  path: string
  source: string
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
    hooks?: number
    hooksSkipped?: number
  }
  variables?: Array<{ name: string; set: boolean }>
}

interface McpServerStatus {
  status: string
  needsAuth: boolean
}

/** One setting of the plugin: a write-only field (the value is never shown again) and whether it is set. */
function VariableRow({ plugin, name, set, onChanged }: { plugin: string; name: string; set: boolean; onChanged: () => void }) {
  const t = useT()
  const [value, setValue] = useState("")
  const save = trpc.plugins.setVariable.useMutation({ onSuccess: () => { setValue(""); onChanged() }, onError: (error) => toast.error(t("settingsAgents.plugins.variableFailed"), { description: error.message }) })
  const clear = trpc.plugins.clearVariable.useMutation({ onSuccess: onChanged })
  return (
    <SettingsRow label={<span className="settings-collection-mono text-caption">{name}</span>} description={set ? t("settingsAgents.plugins.variableSet") : t("settingsAgents.plugins.variableMissing")} data-plugin-variable={name} data-plugin-variable-set={set}>
      <input type="password" autoComplete="off" spellCheck={false} aria-label={name} placeholder={t("settingsAgents.plugins.variablePlaceholder")} value={value} onChange={(event) => setValue(event.target.value)} />
      <Button size="sm" variant="outline" disabled={!value || save.isPending} onClick={() => save.mutate({ source: plugin, name, value })}>{t("settingsAgents.plugins.variableSave")}</Button>
      {set && <Button size="sm" variant="ghost" disabled={clear.isPending} onClick={() => clear.mutate({ source: plugin, name })}>{t("settingsAgents.plugins.variableClear")}</Button>}
    </SettingsRow>
  )
}

function ComponentLink({ icon, name, description, onClick }: { icon: ReactNode; name: string; description?: string; onClick: () => void }) {
  return (
    <button type="button" className="settings-row" onClick={onClick}>
      <span className="settings-row-copy">
        <span className="settings-row-label flex items-center gap-2"><span className="text-muted-foreground [&>svg]:h-4 [&>svg]:w-4">{icon}</span><span className="settings-collection-mono text-caption">{name}</span></span>
        {description && <span className="settings-row-description">{description}</span>}
      </span>
      <span className="settings-row-control"><ChevronRight aria-hidden="true" className="settings-row-chevron" /></span>
    </button>
  )
}

/** One server of a plugin: its name, where it answers, what Gora's check of it says, and a way to check again. */
export function ServerHealthRow({ name, target, health, onRecheck }: { name: string; target?: string; health: ServerHealth | undefined; onRecheck?: () => void }) {
  const t = useT()
  const state = health?.status ?? "checking"
  const tools = health?.tools?.length ?? 0
  const label = state === "connected" && tools > 0 ? `${t("settingsAgents.plugins.unified.status.connected")} · ${t("settingsAgents.plugins.unified.parts.tools", { count: tools })}` : t(`settingsAgents.plugins.unified.status.${state}`)
  const hint = state === "error" ? (health?.error ? t("settingsAgents.plugins.unified.errorHint", { reason: health.error }) : t("settingsAgents.plugins.unified.errorHintPlain")) : state === "needs-auth" ? t("settingsAgents.plugins.unified.needsAuthHint") : undefined
  return (
    <SettingsRow data-plugin-server={name} data-plugin-server-status={state}
      label={<span className="flex items-center gap-2"><OriginalMCPIcon className="h-4 w-4 text-muted-foreground" /><span className="settings-collection-mono text-caption">{name}</span></span>}
      description={hint ?? target}>
      <SettingsStatus tone={STATUS_TONE[state]}>{label}</SettingsStatus>
      {onRecheck && state !== "disabled" && <IconAction size="sm" label={t("settingsAgents.plugins.unified.recheck")} disabled={state === "checking"} onClick={onRecheck}><RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${state === "checking" ? "animate-spin" : ""}`} /></IconAction>}
    </SettingsRow>
  )
}

// --- Detail Panel ---
export function PluginDetail({
  plugin,
  onToggleEnabled,
  isTogglingEnabled,
  onNavigateToTab,
  mcpServerStatuses,
  onMcpAuth,
  isAuthenticating,
  onRemove,
  onVariablesChanged,
  status,
  health,
  onRecheck,
}: {
  plugin: PluginData
  onToggleEnabled: (enabled: boolean) => void
  isTogglingEnabled: boolean
  onNavigateToTab: (tab: SettingsTab, itemId: string) => void
  mcpServerStatuses: Record<string, McpServerStatus>
  onMcpAuth: (serverName: string) => void
  isAuthenticating: boolean
  /** Set when the plugin came from the catalog: removes it for the engines it was installed for. */
  onRemove?: () => void
  onVariablesChanged?: () => void
  /** The row's one status (the worst of its servers); without it the header says on or off. */
  status?: PluginStatus
  /** What Gora's own check of the plugin's servers says, by server name. */
  health?: Readonly<Record<string, ServerHealth | undefined>>
  onRecheck?: (server: string) => void
}) {
  const t = useT()
  const components = plugin.components
  const componentCount = components.commands.length + components.skills.length + components.agents.length + components.mcpServers.length + (components.hooks ?? 0)
  return (
    <CollectionDetail
      title={formatPluginName(plugin.name)}
      badge={plugin.category || undefined}
      description={plugin.description || t("settingsAgents.plugins.fromMarketplace", { marketplace: plugin.marketplace })}
      actions={<>
        {onRemove && <IconAction label={t("settingsAgents.plugins.catalog.remove")} danger onClick={onRemove}><Trash2 aria-hidden="true" className="h-4 w-4" /></IconAction>}
        {status
          ? <SettingsStatus tone={STATUS_TONE[status]} data-plugin-status={status}>{t(`settingsAgents.plugins.unified.status.${status}`)}</SettingsStatus>
          : <SettingsStatus tone={plugin.isDisabled ? "neutral" : "ok"}>{plugin.isDisabled ? t("settingsAgents.plugins.disabled") : t("settingsAgents.plugins.active")}</SettingsStatus>}
        <Switch aria-label={t("settingsAgents.plugins.enabledLabel")} checked={!plugin.isDisabled} onCheckedChange={onToggleEnabled} disabled={isTogglingEnabled} />
      </>}
    >
      <SettingsSection title={t("settingsAgents.plugins.details")}>
        <SettingsGroup>
          <SettingsRow label={t("settingsAgents.plugins.version")}><span className="settings-collection-mono">{plugin.version}</span></SettingsRow>
          <SettingsRow label={t("settingsAgents.plugins.source")}><span className="settings-collection-mono">{plugin.source}</span></SettingsRow>
          <SettingsRow label={t("settingsAgents.plugins.marketplace")}><span className="settings-collection-mono">{plugin.marketplace}</span></SettingsRow>
          {plugin.homepage && <SettingsRow label={t("settingsAgents.plugins.website")}><a href={plugin.homepage} target="_blank" rel="noopener noreferrer" className="settings-collection-mono text-foreground underline underline-offset-4 decoration-muted-foreground/50 hover:decoration-foreground">{plugin.homepage}</a></SettingsRow>}
          {plugin.tags && plugin.tags.length > 0 && <SettingsRow label={t("settingsAgents.plugins.tags")}><span className="settings-collection-chips">{plugin.tags.map((tag) => <span key={tag}>{tag}</span>)}</span></SettingsRow>}
        </SettingsGroup>
      </SettingsSection>

      {(plugin.variables?.length ?? 0) > 0 && (
        <SettingsSection title={t("settingsAgents.plugins.variablesTitle")} description={t("settingsAgents.plugins.variablesHint")}>
          <SettingsGroup data-plugin-variables-group>
            {plugin.variables!.map((variable) => <VariableRow key={variable.name} plugin={plugin.source} name={variable.name} set={variable.set} onChanged={() => onVariablesChanged?.()} />)}
          </SettingsGroup>
        </SettingsSection>
      )}

      {componentCount > 0 && (
        <SettingsSection title={t("settingsAgents.plugins.components")} description={t("settingsAgents.plugins.componentsHint")}>
          {components.commands.length > 0 && <SettingsGroup aria-label={t("settingsAgents.plugins.commands")}>
            <p className="settings-group-note">{t("settingsAgents.plugins.groupCount", { label: t("settingsAgents.plugins.commands"), count: components.commands.length })}</p>
            {components.commands.map((cmd) => <ComponentLink key={cmd.name} icon={<Terminal />} name={`/${cmd.name}`} description={cmd.description} onClick={() => onNavigateToTab("skills", `cmd:plugin:${plugin.source}:${cmd.name}`)} />)}
          </SettingsGroup>}
          {components.skills.length > 0 && <SettingsGroup aria-label={t("settingsAgents.plugins.skills")}>
            <p className="settings-group-note">{t("settingsAgents.plugins.groupCount", { label: t("settingsAgents.plugins.skills"), count: components.skills.length })}</p>
            {components.skills.map((skill) => <ComponentLink key={skill.name} icon={<SkillIconFilled />} name={skill.name} description={skill.description} onClick={() => onNavigateToTab("skills", `skill:plugin:${plugin.source}:${skill.name}`)} />)}
          </SettingsGroup>}
          {components.agents.length > 0 && <SettingsGroup aria-label={t("settingsAgents.plugins.agents")}>
            <p className="settings-group-note">{t("settingsAgents.plugins.groupCount", { label: t("settingsAgents.plugins.agents"), count: components.agents.length })}</p>
            {components.agents.map((agent) => <ComponentLink key={agent.name} icon={<CustomAgentIconFilled />} name={agent.name} description={agent.description} onClick={() => onNavigateToTab("agents", `plugin:${plugin.source}:${agent.name}`)} />)}
          </SettingsGroup>}
          {(components.hooks ?? 0) > 0 && <SettingsGroup aria-label={t("settingsAgents.plugins.hooks")} data-plugin-hooks>
            <p className="settings-group-note">{t("settingsAgents.plugins.groupCount", { label: t("settingsAgents.plugins.hooks"), count: components.hooks ?? 0 })}</p>
            <SettingsRow label={t("settingsAgents.plugins.catalog.allAgentsHooks")} description={`${t("settingsAgents.plugins.catalog.hooksAcpNote")}. ${t("settingsAgents.plugins.catalog.hooksTranscriptNote")}`} />
            {(components.hooksSkipped ?? 0) > 0 && <SettingsRow label={t("settingsAgents.plugins.hooksSkipped", { count: components.hooksSkipped ?? 0 })} />}
          </SettingsGroup>}
          {components.mcpServers.length > 0 && <SettingsGroup aria-label={t("settingsAgents.plugins.mcpServers")}>
            <p className="settings-group-note">{t("settingsAgents.plugins.groupCount", { label: t("settingsAgents.plugins.mcpServers"), count: components.mcpServers.length })}</p>
            {components.mcpServers.map((serverName) => {
              const serverStatus = mcpServerStatuses[`Plugin: ${plugin.source}:${serverName}`]
              const needsAuth = serverStatus?.needsAuth
              const isConnected = serverStatus?.status === "connected"
              // Gora gives a managed plugin's servers to every engine itself: its own check of them is the status.
              const checked = health?.[serverName]
              if (checked) return <ServerHealthRow key={serverName} name={serverName} health={checked} onRecheck={onRecheck ? () => onRecheck(serverName) : undefined} />
              return (
                <SettingsRow key={serverName} label={<button type="button" className="flex items-center gap-2 text-left hover:underline underline-offset-4" onClick={() => onNavigateToTab("mcp", `claude-code:Plugin: ${plugin.source}:${serverName}`)}><OriginalMCPIcon className="h-4 w-4 text-muted-foreground" /><span className="settings-collection-mono text-caption">{serverName}</span></button>}>
                  {needsAuth && isWebBuild() ? (
                    <span className="text-meta text-muted-foreground">{t("settingsAgents.mcp.signInDesktop")}</span>
                  ) : needsAuth ? (
                    <Button variant="outline" size="sm" disabled={isAuthenticating} onClick={() => onMcpAuth(serverName)}>{isAuthenticating ? <Loader2 className="h-4 w-4 animate-spin" /> : t("settingsAgents.plugins.signIn")}</Button>
                  ) : serverStatus ? (
                    <SettingsStatus tone={isConnected ? "ok" : "neutral"}>{getStatusText(serverStatus.status)}</SettingsStatus>
                  ) : null}
                </SettingsRow>
              )
            })}
          </SettingsGroup>}
        </SettingsSection>
      )}
    </CollectionDetail>
  )
}


/** «2 сервера · 3 навыка»: what a plugin brings, in one line. */
function usePartsLine() {
  const t = useT()
  return (plugin: InstalledPlugin): string => [
    plugin.servers.length ? t("settingsAgents.plugins.unified.parts.servers", { count: plugin.servers.length }) : "",
    plugin.skills.length ? t("settingsAgents.plugins.unified.parts.skills", { count: plugin.skills.length }) : "",
    plugin.counts.commands ? t("settingsAgents.plugins.unified.parts.commands", { count: plugin.counts.commands }) : "",
    plugin.counts.agents ? t("settingsAgents.plugins.unified.parts.agents", { count: plugin.counts.agents }) : "",
    plugin.counts.hooks ? t("settingsAgents.plugins.unified.parts.hooks", { count: plugin.counts.hooks }) : "",
  ].filter(Boolean).join(" · ")
}

/** The registry server as the policy sections need it: enough to say which keys it takes, never a value. */
function policyServer(server: InstalledPlugin["servers"][number], needsAuth: boolean): McpServer {
  // A server that answered «sign in» takes a key even when its definition does not say so: the «Авторизация» section is where it is given.
  const config: Record<string, unknown> = server.transport === "http"
    ? { url: `https://${server.target}`, ...(server.bearer || needsAuth ? { authType: "bearer" } : {}) }
    : { command: server.target, env: Object.fromEntries((server.envNames ?? []).map((name) => [name, ""])) }
  return { name: server.name, status: "connected", tools: [], needsAuth: false, config }
}

/**
 * The detail of an installed entry that is not a Claude plugin folder (a catalog MCP server or skill), and of a plugin
 * whose folder is not read yet: status, switch and removal in the header; then its servers with what Gora's check says,
 * where it works and its keys (the same policy sections as any MCP server), its skills and its tools.
 */
export function InstalledPluginDetail({ plugin, description, status, health, projects, toggling, onToggle, onRemove, onUpdate, onRecheck }: {
  plugin: InstalledPlugin
  description?: string
  status: PluginStatus
  health: Readonly<Record<string, ServerHealth | undefined>>
  projects: Array<{ name: string; path: string | null }>
  toggling: boolean
  onToggle: (enabled: boolean) => void
  onRemove?: () => void
  onUpdate?: () => void
  onRecheck: (server: string) => void
}) {
  const t = useT()
  const partsLine = usePartsLine()
  const owner = plugin.kind === "catalog" ? `catalog:${plugin.catalogId}` : plugin.source ?? ""
  const tools = plugin.servers.flatMap((server) => health[server.name]?.tools ?? [])
  const policyServers = owner ? plugin.servers.filter((server) => !server.hub) : []
  const kind = plugin.kind === "ext" ? "ext" : plugin.kind === "plugin" ? "plugin" : plugin.servers.length ? "mcp" : "skill"
  return (
    <CollectionDetail data-plugin-installed={plugin.id}
      title={plugin.kind === "plugin" ? formatPluginName(plugin.name) : plugin.name}
      badge={t(`settingsAgents.plugins.unified.kind.${kind}`)}
      description={description ?? plugin.description}
      actions={<>
        {plugin.outdated && onUpdate && <Button size="sm" variant="outline" className="gap-2" title={t("settingsAgents.plugins.unified.updateHint")} onClick={onUpdate}><RefreshCw aria-hidden="true" className="h-4 w-4" />{t("settingsAgents.plugins.unified.update")}</Button>}
        {plugin.canRemove && onRemove && <IconAction label={t("settingsAgents.plugins.unified.remove")} danger onClick={onRemove}><Trash2 aria-hidden="true" className="h-4 w-4" /></IconAction>}
        <SettingsStatus tone={STATUS_TONE[status]} data-plugin-status={status}>{t(`settingsAgents.plugins.unified.status.${status}`)}</SettingsStatus>
        {plugin.canToggle && <Switch aria-label={t("settingsAgents.plugins.unified.enabledLabel")} title={t("settingsAgents.plugins.unified.enabledHint")} checked={plugin.enabled} disabled={toggling} onCheckedChange={onToggle} />}
      </>}
    >
      <SettingsSection title={t("settingsAgents.plugins.unified.sectionState")}>
        <SettingsGroup>
          {plugin.servers.map((server) => <ServerHealthRow key={server.name} name={server.name} target={server.target} health={plugin.enabled ? health[server.name] : { status: "disabled" }} onRecheck={() => onRecheck(server.name)} />)}
          {plugin.missingVariables.length > 0 && <SettingsStatus tone="warning">{t("settingsAgents.plugins.unified.needsSetupHint", { names: plugin.missingVariables.join(", ") })}</SettingsStatus>}
          {/* A server's «Где работает» is its policy section below; an entry without servers (a skill) is simply everywhere. */}
          {policyServers.length === 0 && <SettingsRow label={t("settingsAgents.plugins.unified.sectionWhere")} description={plugin.enabled ? t("settingsAgents.plugins.unified.whereAllHint") : undefined}>
            <span className="text-caption text-muted-foreground">{plugin.enabled ? t("settingsAgents.plugins.unified.whereAll") : t("settingsAgents.plugins.unified.whereOff")}</span>
          </SettingsRow>}
          {plugin.servers.length === 0 && plugin.skills.length === 0 && <SettingsRow label={t("settingsAgents.plugins.components")}><span className="text-caption text-muted-foreground">{partsLine(plugin) || t("settingsAgents.plugins.unified.noParts")}</span></SettingsRow>}
        </SettingsGroup>
      </SettingsSection>

      {/* Which projects get the server and with whose key: Gora's MCP policy, under the key every engine's launch reads. */}
      {policyServers.map((server) => (
        <McpPolicySections key={server.name} engine="claude" origin={`plugin:${owner}`} server={policyServer(server, health[server.name]?.status === "needs-auth")} projects={projects} />
      ))}

      {plugin.skills.length > 0 && (
        <SettingsSection title={t("settingsAgents.plugins.unified.sectionSkills")}>
          <SettingsGroup>
            {plugin.skills.map((skill) => <SettingsRow key={skill} label={<span className="flex items-center gap-2"><span className="text-muted-foreground [&>svg]:h-4 [&>svg]:w-4"><SkillIconFilled /></span><span className="settings-collection-mono text-caption">{skill}</span></span>} />)}
          </SettingsGroup>
        </SettingsSection>
      )}

      {tools.length > 0 && (
        <SettingsSection title={t("settingsAgents.plugins.unified.sectionTools", { count: tools.length })}>
          <SettingsGroup>
            {tools.map((tool) => <SettingsRow key={tool.name} label={<span className="settings-collection-mono text-caption">{tool.name}</span>} description={tool.description ? <span className="settings-collection-clamp" title={tool.description}>{tool.description}</span> : undefined} />)}
          </SettingsGroup>
        </SettingsSection>
      )}
    </CollectionDetail>
  )
}

type PluginsView = "installed" | "catalog" | "add"

// --- Main Component ---
export function AgentsPluginsTab(props: { embedded?: boolean; initialSelection?: CollectionSelection; /** The route's anchor: `mcp` is an old link to the MCP servers, which are this page's installed list. */ anchor?: string } = {}) {
  const { target } = useRuntimeTarget()
  const access = collectionRuntimeAccess(target)
  return <SettingsRuntimeBoundary access={access}><AgentsPluginsTabContent {...props} /></SettingsRuntimeBoundary>
}

function AgentsPluginsTabContent({ initialSelection }: { embedded?: boolean; initialSelection?: CollectionSelection; anchor?: string }) {
  const t = useT()
  const { target } = useRuntimeTarget()
  const runtimeReady = collectionRuntimeAccess(target) === "ready"
  const [view, setView] = useState<PluginsView>("installed")
  // A row opened from the catalog or just added: the installed view opens on it.
  const [opened, setOpened] = useState<CollectionSelection | null>(null)
  const overview = usePluginsOverview(runtimeReady)
  // A routed item (a server from the status bar, a plugin from a skill) is in the installed list.
  useEffect(() => { if (initialSelection?.itemId) { setOpened(null); setView("installed") } }, [initialSelection])
  const openInstalled = useCallback((selection: CollectionSelection) => { setOpened(selection); setView("installed") }, [])
  return (
    <div className="plugin-tab" data-settings-section="mcp" data-plugin-view={view}>
      <div className="plugin-tab-views">
        <SegmentedControl<PluginsView> size="sm" aria-label={t("settingsAgents.plugins.unified.views")} value={view} onChange={setView}
          options={[
            { value: "installed", label: t("settingsAgents.plugins.unified.viewInstalled") },
            { value: "catalog", label: t("settingsAgents.plugins.unified.viewCatalog") },
            { value: "add", label: t("settingsAgents.plugins.unified.viewAdd"), icon: <Plus aria-hidden="true" className="h-3.5 w-3.5" /> },
          ]} />
      </div>
      <div className="plugin-tab-body">
        {view === "add" ? <AddOwnView runtimeReady={runtimeReady} onAdded={openInstalled} />
          : view === "catalog" ? <PluginCatalogView runtimeReady={runtimeReady} onOpenInstalled={(id) => openInstalled({ itemId: id })} />
          : <InstalledView runtimeReady={runtimeReady} selection={opened ?? initialSelection} overview={overview} onAdd={() => setView("add")} onOpenCatalog={() => setView("catalog")} />}
      </div>
    </div>
  )
}

/**
 * «Добавить свой»: an MCP server by its command or address (it becomes a row of «Установленные» like any plugin), or a
 * plugin from a link or an archive.
 */
function AddOwnView({ runtimeReady, onAdded }: { runtimeReady: boolean; onAdded: (selection: CollectionSelection) => void }) {
  const t = useT()
  const utils = trpc.useUtils()
  const project = useAtomValue(selectedProjectAtom)
  const lastAgent = useAtomValue(lastSelectedAgentIdAtom)
  const [formKey, setFormKey] = useState(0)
  return (
    <div className="plugin-add" data-plugin-add>
      <section className="plugin-add-block" aria-label={t("settingsAgents.plugins.unified.add.mcpTitle")}>
        <CreateMcpServerForm
          key={formKey}
          title={t("settingsAgents.plugins.unified.add.mcpTitle")}
          description={t("settingsAgents.plugins.unified.add.mcpHint")}
          hasProject={!!project?.path}
          defaultProvider={lastAgent === "codex" ? "codex" : "claude-code"}
          projectPath={project?.path}
          projectName={project?.name}
          onCreated={(created) => {
            void utils.claude.getAllMcpConfig.invalidate()
            void utils.codex.getAllMcpConfig.invalidate()
            setFormKey((key) => key + 1)
            if (created) onAdded({ itemId: created.name, provider: created.provider })
          }}
        />
      </section>
      <section className="plugin-add-block" aria-label={t("settingsAgents.plugins.unified.add.linkTitle")}>
        <header className="plugin-add-head">
          <h2>{t("settingsAgents.plugins.unified.add.linkTitle")}</h2>
          <p>{t("settingsAgents.plugins.unified.add.linkHint")}</p>
        </header>
        <ExtPluginsView runtimeReady={runtimeReady} mode="add" onInstalled={(id) => onAdded({ itemId: `ext:${id}` })} />
      </section>
    </div>
  )
}

function InstalledView({ runtimeReady, selection, overview, onAdd, onOpenCatalog }: {
  runtimeReady: boolean
  selection?: CollectionSelection
  overview: ReturnType<typeof usePluginsOverview>
  onAdd: () => void
  onOpenCatalog: () => void
}) {
  const t = useT()
  const locale = useLocale()
  const utils = trpc.useUtils()
  const openRoute = useSetAtom(openSettingsRouteAtom)
  const partsLine = usePartsLine()
  const { installed, status } = overview
  const catalog = trpc.plugins.catalog.useQuery(undefined, { enabled: runtimeReady, staleTime: 10 * 60 * 1000 })
  const entries = useMemo(() => new Map<string, CatalogEntry>(((catalog.data?.items ?? []) as Array<{ entry: CatalogEntry }>).map(({ entry }) => [entry.id, entry])), [catalog.data])
  const hasServers = installed.some((plugin) => plugin.kind !== "ext" && plugin.servers.length > 0)
  // A check starts the server, so the page asks while an answer is pending and not on a timer after that.
  const healthQuery = trpc.plugins.installedHealth.useQuery(undefined, {
    enabled: runtimeReady && hasServers, staleTime: 30_000,
    refetchInterval: (query: { state: { data: unknown } }) => (Object.values((query.state.data ?? {}) as Record<string, ServerHealth>).some((item) => item.status === "checking") ? 1500 : false),
  })
  const health = (healthQuery.data ?? {}) as Record<string, ServerHealth>
  // «Проверить ещё раз»: the server forgets what it knew about this one server, then the list is read again.
  const recheckServer = useCallback((server: string) => { void utils.plugins.installedHealth.fetch({ recheck: [server] }).then(() => healthQuery.refetch(), () => undefined) }, [utils, healthQuery])
  const folders = trpc.plugins.list.useQuery(undefined, { enabled: runtimeReady && installed.some((plugin) => plugin.kind === "plugin"), staleTime: 60_000 })
  const extList = trpc.plugins.extList.useQuery(undefined, { enabled: runtimeReady && installed.some((plugin) => plugin.kind === "ext"), staleTime: 10_000 })
  const extPlugins = (extList.data ?? []) as unknown as ExtPluginView[]
  const extReports = useMemo(() => Object.fromEntries(extPlugins.map((plugin) => [plugin.id, extHealth(plugin.servers)])), [extPlugins])
  const projects = trpc.projects.list.useQuery(undefined, { enabled: runtimeReady, staleTime: 60_000 })
  const { data: allMcpConfig, refetch: refetchMcp } = trpc.claude.getAllMcpConfig.useQuery(undefined, { staleTime: 10 * 60 * 1000, enabled: runtimeReady })
  const mcpServerStatuses = useMemo(() => {
    const map: Record<string, McpServerStatus> = {}
    for (const group of allMcpConfig?.groups ?? []) for (const server of group.mcpServers) map[`${group.groupName}:${server.name}`] = { status: server.status, needsAuth: server.needsAuth }
    return map
  }, [allMcpConfig])

  const refresh = useCallback(() => { void overview.refetch(); void utils.plugins.list.invalidate(); void utils.plugins.installedHealth.invalidate(); void utils.plugins.extList.invalidate() }, [overview, utils])
  const askRemove = useRemoveCatalogEntry(refresh)
  const confirmInstall = useConfirmInstall()
  const update = trpc.plugins.catalogInstall.useMutation({ onSettled: refresh, onError: (error) => toast.error(t("settingsAgents.plugins.catalog.installFailed"), { description: error.message }) })
  const setPluginEnabled = trpc.claudeSettings.setPluginEnabled.useMutation()
  const approveAll = trpc.claudeSettings.approveAllPluginMcpServers.useMutation()
  const revokeAll = trpc.claudeSettings.revokeAllPluginMcpServers.useMutation()
  const setEntryEnabled = trpc.plugins.setCatalogEntryEnabled.useMutation()
  const startOAuth = trpc.claude.startMcpOAuth.useMutation()
  const toggling = setPluginEnabled.isPending || setEntryEnabled.isPending

  const toggle = useCallback(async (plugin: InstalledPlugin, enabled: boolean) => {
    try {
      if (plugin.kind === "catalog" && plugin.catalogId) await setEntryEnabled.mutateAsync({ id: plugin.catalogId, enabled })
      else if (plugin.source) {
        await setPluginEnabled.mutateAsync({ pluginSource: plugin.source, enabled })
        // A plugin's own servers go on and off with it.
        const names = plugin.servers.map((server) => server.name)
        if (names.length) await (enabled ? approveAll.mutateAsync({ pluginSource: plugin.source, serverNames: names }) : revokeAll.mutateAsync({ pluginSource: plugin.source }))
      }
      toast.success(t(enabled ? "settingsAgents.plugins.unified.toggled.on" : "settingsAgents.plugins.unified.toggled.off", { name: plugin.name }))
    } catch (error) {
      toast.error(t("settingsAgents.plugins.unified.toggleFailed"), { description: error instanceof Error ? error.message : undefined })
    }
    refresh()
  }, [setEntryEnabled, setPluginEnabled, approveAll, revokeAll, refresh, t])

  const handleMcpAuth = useCallback(async (serverName: string) => {
    try {
      const result = await startOAuth.mutateAsync({ serverName, projectPath: "__global__" })
      if (result.success) { toast.success(t("settingsAgents.plugins.signedIn", { name: serverName })); await refetchMcp() } else toast.error(result.error || t("settingsAgents.plugins.authFailed"))
    } catch (error) { toast.error(error instanceof Error ? error.message : t("settingsAgents.plugins.authFailed")) }
  }, [startOAuth, refetchMcp, t])

  const statusOf = useCallback((plugin: InstalledPlugin) => statusOfPlugin(plugin, health, extReports), [health, extReports])
  const descriptionOf = (plugin: InstalledPlugin) => (plugin.catalogId && entries.get(plugin.catalogId) ? entryDescription(entries.get(plugin.catalogId)!, locale) : plugin.description)
  // Entries that are being installed have no row yet: they are shown as coming, so the list answers the click at once.
  const coming = Object.entries(status as Record<string, StatusEntry>).filter(([id, item]) => item.state === "installing" && !installed.some((plugin) => plugin.catalogId === id)).map(([id]) => entries.get(id)).filter((entry): entry is CatalogEntry => !!entry)

  const extra = useMemo<CollectionExtra>(() => ({
    loading: overview.isLoading,
    count: installed.length,
    onAdd, onOpenCatalog,
    keys: (query) => installed.filter((plugin) => matchesPlugin(plugin, query)).map((plugin) => plugin.id),
    ownsPluginGroup: (groupName) => installed.some((plugin) => plugin.source && groupName.trim().toLowerCase() === `plugin: ${plugin.source}`.toLowerCase()),
    renderGroups: ({ query, selectedKey, onSelect }) => {
      const rows = installed.filter((plugin) => matchesPlugin(plugin, query))
      return <>
        {coming.length > 0 && !query.trim() && (
          <CollectionGroup title={t("settingsAgents.plugins.unified.groupInstalling")} data-plugin-coming>
            {coming.map((entry) => <CollectionItem key={entry.id} id={`installing:${entry.id}`} interactive={false} title={entry.name} subtitle={t("settingsAgents.plugins.unified.installingRow")} trailing={<Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin text-muted-foreground" />} />)}
          </CollectionGroup>
        )}
        {rows.length > 0 && (
          <CollectionGroup title={t("settingsAgents.plugins.unified.groupPlugins")} data-plugin-rows>
            {rows.map((plugin) => {
              const state = status[plugin.catalogId ?? ""]?.state === "removing" ? null : statusOf(plugin)
              // One short line: the status, then the one fact that matters most (its tools when it answers, else what it brings).
              const tools = toolsCount(plugin, plugin.kind === "ext" ? extReports[plugin.extId ?? ""] ?? {} : health)
              const parts = state === "connected" && tools > 0 ? t("settingsAgents.plugins.unified.parts.tools", { count: tools }) : partsLine(plugin).split(" · ")[0] ?? ""
              return <CollectionItem key={plugin.id} id={plugin.id} selected={selectedKey === plugin.id} onSelect={onSelect} muted={!plugin.enabled} data-plugin-row={plugin.id} data-plugin-row-status={state ?? "removing"}
                title={plugin.kind === "plugin" ? formatPluginName(plugin.name) : plugin.name}
                subtitle={state ? [t(`settingsAgents.plugins.unified.status.${state}`), parts].filter(Boolean).join(" · ") : t("settingsAgents.plugins.unified.removingRow")}
                trailing={state ? <McpStatusDot status={STATUS_DOT[state]} disabled={state === "disabled"} /> : <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin text-muted-foreground" />} />
            })}
          </CollectionGroup>
        )}
      </>
    },
    renderDetail: (key) => {
      const plugin = installed.find((item) => item.id === key)
      if (!plugin) return null
      const entry = plugin.catalogId ? entries.get(plugin.catalogId) : undefined
      const remove = plugin.canRemove && entry ? () => void askRemove(entry) : undefined
      if (plugin.kind === "ext") {
        const ext = extPlugins.find((item) => item.id === plugin.extId)
        return <CollectionDetail data-plugin-installed={plugin.id}>{ext ? <ExtPluginCard plugin={ext} onChanged={refresh} /> : <SettingsStatus tone="busy">{t("settingsAgents.shared.loading")}</SettingsStatus>}</CollectionDetail>
      }
      const folder = plugin.kind === "plugin" ? (folders.data ?? []).find((item) => item.source === plugin.source) : undefined
      if (folder) {
        // Servers Gora gives out itself are checked by Gora; a plugin it does not manage keeps Claude Code's own report.
        const managedHealth = Object.fromEntries(plugin.servers.filter((server) => health[server.name] || server.target).map((server) => [server.name, plugin.enabled ? health[server.name] ?? { status: "checking" as const } : { status: "disabled" as const }]))
        return <PluginDetail
          plugin={{ ...folder, name: plugin.name, description: descriptionOf(plugin) ?? folder.description }}
          status={statusOf(plugin)} health={managedHealth} onRecheck={recheckServer}
          onToggleEnabled={(enabled) => void toggle(plugin, enabled)} isTogglingEnabled={toggling}
          onNavigateToTab={(tab, itemId) => openRoute({ group: "tools", section: "extensions", anchor: tab === "agents" ? "agents" : tab === "mcp" ? "plugins" : "skills", itemId, provider: "claude-code", scope: "plugin" })}
          mcpServerStatuses={mcpServerStatuses} onMcpAuth={handleMcpAuth} isAuthenticating={startOAuth.isPending}
          onVariablesChanged={refresh} onRemove={remove}
        />
      }
      return <InstalledPluginDetail plugin={plugin} description={descriptionOf(plugin)} status={statusOf(plugin)} health={health} projects={projects.data ?? []} toggling={toggling}
        onToggle={(enabled) => void toggle(plugin, enabled)} onRemove={remove} onRecheck={recheckServer}
        onUpdate={entry ? () => void confirmInstall(entry).then((ok) => { if (ok) update.mutate({ id: entry.id }) }) : undefined} />
    },
  // The rows and panes are rebuilt when anything they show changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [installed, status, health, extReports, extPlugins, folders.data, entries, coming.length, overview.isLoading, toggling, locale, mcpServerStatuses, projects.data, startOAuth.isPending])

  return <AgentsMcpTabContent initialSelection={selection} extra={extra} />
}
