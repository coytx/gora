"use client"

import { isWebBuild } from "../../../lib/utils/platform"
import { SettingsCollectionFrame, CollectionDetail, CollectionEmpty, CollectionListEmpty, CollectionGroup, CollectionItem, CollectionList, findCollectionItem, isCollectionSelectionReady, useCollectionGuard, useGuardedCollectionSelection, useSettingsDraft, collectionRuntimeAccess, SettingsRuntimeBoundary, type CollectionSelection } from "../../../features/settings/settings-collection"
import { SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "../../../features/settings/settings-layout"
import { useRuntimeTarget } from "../../../lib/runtime-target"

import { useAtomValue } from "jotai"
import { ChevronRight, LogOut, Plus, RefreshCw, Trash2 } from "../../../icons/gora"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import {
  lastSelectedAgentIdAtom,
  selectedProjectAtom,
  settingsMcpSidebarWidthAtom,
} from "../../../features/agents/atoms"
import { trpc } from "../../../lib/trpc"
import { cn } from "../../../lib/utils"
import { Button, buttonVariants } from "../../ui/button"
import { IconAction } from "../../ui/icon-action"
import { LoadingDot } from "../../ui/icons"
import { Input } from "../../ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select"
import { Switch } from "../../ui/switch"
import {
  getStatusText,
  type McpServer,
  type ScopeType,
} from "./mcp"
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogFooter, AlertDialogTitle, AlertDialogDescription, AlertDialogCancel, AlertDialogAction } from "../../ui/alert-dialog"
import { useListKeyboardNav } from "./use-list-keyboard-nav"
import { useT, translate } from "../../../lib/i18n"
import { GORA_TURN_MCP_SERVERS } from "../../../../shared/gora-mcp-servers"
import { mcpScopeKind, mcpScopeLabel, partitionMcpByProject, projectDisplayName, projectNameMap } from "./mcp/mcp-scope"
import { McpPolicySections } from "./mcp/mcp-policy-sections"
import { MCP_GLOBAL_ORIGIN } from "../../../../shared/mcp-policy"
import { POLICY_GATED_BUILTINS } from "../../../../shared/builtin-mcp"

/** What a built-in server is for: Blender, the browser pair, decisions. */
const builtinSubtitleKey = (name: string) =>
  name === "blender" ? "settingsAgents.mcp.builtinGatedSubtitle" : name === "decisions" ? "settingsAgents.mcp.builtinDecisionsSubtitle" : "settingsAgents.mcp.builtinSubtitle"
const builtinDescriptionKey = (name: string) =>
  name === "blender" ? "settingsAgents.mcp.builtinBlenderDescription" : name === "decisions" ? "settingsAgents.mcp.builtinDecisionsDescription" : "settingsAgents.mcp.builtinBrowserDescription"

const mcpStatusLabel = (status: string) => getStatusText(status)
function toolsCountLabel(count: number): string {
  return translate("settingsAgents.mcpRow.tools", { count })
}

type McpProvider = "claude-code" | "codex"
type ProviderSection = {
  provider: McpProvider
  title: "Codex" | "Claude Code"
}

type ListedServer = {
  key: string
  provider: McpProvider
  groupName: string
  projectPath: string | null
  server: McpServer
}

// Status indicator dot - exported for reuse in other components
export function McpStatusDot({
  status,
  disabled,
}: {
  status: string
  disabled?: boolean
}) {
  if (disabled) {
    return <span className="w-2 h-2 rounded-full bg-muted-foreground/30 shrink-0" />
  }

  switch (status) {
    case "connected":
      return <span className="w-2 h-2 rounded-full bg-positive shrink-0" />
    case "failed":
      return <span className="w-2 h-2 rounded-full bg-negative shrink-0" />
    case "needs-auth":
    case "mac-path-missing":
      return <span className="w-2 h-2 rounded-full bg-warning shrink-0" />
    case "pending":
      return <LoadingDot isLoading={true} className="w-3 h-3 text-muted-foreground shrink-0" />
    default:
      return <span className="w-2 h-2 rounded-full bg-muted-foreground/50 shrink-0" />
  }
}


// Extract connection info from server config
function getConnectionInfo(config: Record<string, unknown>) {
  const url = config.url as string | undefined
  const command = config.command as string | undefined
  const args = config.args as string[] | undefined
  const env = config.env as Record<string, string> | undefined

  if (url) {
    return { type: "HTTP (SSE)" as const, url, command: undefined, args: undefined, env: undefined }
  }
  if (command) {
    return { type: "stdio" as const, url: undefined, command, args, env }
  }
  return { type: "unknown" as const, url: undefined, command: undefined, args: undefined, env: undefined }
}

function isCodexHttpServer(provider: McpProvider, server: McpServer): boolean {
  if (provider !== "codex") return false
  const transportType = String((server.config as Record<string, unknown>).transportType || "").toLowerCase()
  if (transportType === "http" || transportType === "sse" || transportType === "streamable_http") {
    return true
  }
  return typeof (server.config as Record<string, unknown>).url === "string"
}

function isServerDisabled(server: McpServer): boolean {
  const config = server.config as Record<string, unknown>
  return config.disabled === true || config.enabled === false
}

// --- Detail Panel ---
/** A Gora built-in server the MCP policy gates (Blender): where it works, on by default everywhere. */
function BuiltinGatedDetail({ name, projects }: { name: string; projects: Array<{ name: string; path: string | null }> }) {
  const t = useT()
  const server = useMemo(() => ({ name, config: {}, status: "connected", tools: [], needsAuth: false }) as unknown as McpServer, [name])
  return (
    <CollectionDetail title={name} badge={t("settingsAgents.mcp.builtinBadge")} description={t(builtinDescriptionKey(name))}>
      <McpPolicySections engine="claude" origin={MCP_GLOBAL_ORIGIN} server={server} projects={projects} />
    </CollectionDetail>
  )
}

function McpServerDetail({
  provider,
  server,
  onAuth,
  onLogout,
  onDelete,
  onToggleEnabled,
  isEditable,
  isToggleable,
  isToggling,
  scopeLabel,
  otherProjectNote,
  policySlot,
  unified,
}: {
  /** In «Плагины → Установленные» a server's header is the same as a plugin's: remove, status, switch. */
  unified?: boolean
  provider: McpProvider
  server: McpServer
  onAuth?: () => void
  onLogout?: () => void
  onDelete?: () => void
  onToggleEnabled?: (enabled: boolean) => void
  isEditable?: boolean
  isToggleable?: boolean
  isToggling?: boolean
  scopeLabel?: string
  /** Set for another project's server: which chats it connects to. */
  otherProjectNote?: string
  /** «Где работает» / «Авторизация» (Gora's policy for this server). */
  policySlot?: ReactNode
}) {
  const t = useT()
  const { tools, needsAuth } = server
  const hasTools = tools.length > 0
  const isConnected = server.status === "connected"
  const isDisabled = isServerDisabled(server)
  const connection = getConnectionInfo(server.config)
  const hideToolsCount = isCodexHttpServer(provider, server)

  const statusText = isDisabled
    ? t("settingsAgents.shared.mcpStatus.disabled")
    : isConnected
      ? (hideToolsCount ? t("settingsAgents.shared.mcpStatus.connected") : (hasTools ? toolsCountLabel(tools.length) : t("settingsAgents.mcp.noTools")))
      : mcpStatusLabel(server.status)
  const statusTone = isDisabled ? "neutral" : isConnected ? "ok" : server.status === "pending" ? "busy" : server.status === "needs-auth" || server.status === "mac-path-missing" ? "warning" : server.status === "failed" ? "error" : "neutral"

  return (
    <CollectionDetail
      title={server.name}
      badge={!isEditable ? t("settingsAgents.mcp.readOnly") : undefined}
      description={<>{provider === "codex" ? "Codex" : "Claude Code"} · {scopeLabel}{server.serverInfo?.version ? t("settingsAgents.mcp.versionSuffix", { version: server.serverInfo.version }) : ""}</>}
      actions={<>
        {needsAuth && onAuth && (isWebBuild() && provider !== "codex"
          ? <span className="text-meta text-muted-foreground">{t("settingsAgents.mcp.signInDesktop")}</span>
          : <Button size="sm" onClick={onAuth}>{isConnected ? t("settingsAgents.mcp.reconnect") : t("settingsAgents.mcp.authorize")}</Button>)}
        {onLogout && <IconAction label={t("settingsAgents.mcp.signOut")} onClick={onLogout}><LogOut className="h-4 w-4" /></IconAction>}
        {isEditable && onDelete && (unified
          ? <IconAction label={t("settingsAgents.mcp.deleteServer")} danger onClick={onDelete}><Trash2 aria-hidden="true" className="h-4 w-4" /></IconAction>
          : <Button variant="ghost" size="icon" className="text-destructive hover:text-destructive hover:bg-destructive/10" onClick={onDelete} aria-label={t("settingsAgents.mcp.deleteServer")} title={t("settingsAgents.mcp.deleteServer")}><Trash2 className="h-4 w-4" /></Button>)}
        {unified && <SettingsStatus tone={statusTone}>{isDisabled ? statusText : isConnected ? t("settingsAgents.shared.mcpStatus.connected") : statusText}</SettingsStatus>}
        {unified && isToggleable && onToggleEnabled && <Switch aria-label={t("settingsAgents.mcp.enabled")} title={t("settingsAgents.mcp.enabledHint")} checked={!isDisabled} onCheckedChange={onToggleEnabled} disabled={isToggling} />}
      </>}
    >
      <SettingsSection title={t("settingsAgents.mcp.state")}>
        <SettingsGroup>
          <SettingsRow label={t("settingsAgents.mcp.connection")} description={server.status === "pending" ? t("settingsAgents.mcp.starting") : undefined}>
            <SettingsStatus tone={statusTone}>{statusText}</SettingsStatus>
          </SettingsRow>
          {isToggleable && onToggleEnabled && !unified && (
            <SettingsRow label={t("settingsAgents.mcp.enabled")} description={t("settingsAgents.mcp.enabledHint")} htmlFor="mcp-enabled">
              <Switch id="mcp-enabled" checked={!isDisabled} onCheckedChange={onToggleEnabled} disabled={isToggling} />
            </SettingsRow>
          )}
          {otherProjectNote && <SettingsStatus tone="neutral">{otherProjectNote}</SettingsStatus>}
          {server.error && <SettingsStatus tone={server.status === "mac-path-missing" ? "warning" : "error"} className={server.status === "mac-path-missing" ? undefined : "settings-collection-mono"}>{server.error}</SettingsStatus>}
        </SettingsGroup>
      </SettingsSection>

      {policySlot}

      <SettingsSection title={t("settingsAgents.mcp.connectionParams")}>
        <SettingsGroup>
          <SettingsRow label={t("settingsAgents.mcp.transport")}><span className="settings-collection-mono">{connection.type === "unknown" ? t("settingsAgents.mcp.transportUnknown") : connection.type}</span></SettingsRow>
          {connection.url && <SettingsRow label={t("settingsAgents.mcp.address")}><span className="settings-collection-mono">{connection.url}</span></SettingsRow>}
          {connection.command && <SettingsRow label={t("settingsAgents.mcp.command")}><span className="settings-collection-mono">{connection.command}</span></SettingsRow>}
          {connection.args && connection.args.length > 0 && <SettingsRow label={t("settingsAgents.mcp.args")}><span className="settings-collection-mono">{connection.args.join(" ")}</span></SettingsRow>}
          {connection.env && Object.keys(connection.env).length > 0 && (
            <SettingsRow label={t("settingsAgents.mcp.env")} description={t("settingsAgents.mcp.envHint")}>
              <span className="settings-collection-chips">{Object.keys(connection.env).map((key) => <span key={key}>{key}</span>)}</span>
            </SettingsRow>
          )}
        </SettingsGroup>
      </SettingsSection>

      {hasTools && (
        <SettingsSection title={hideToolsCount ? t("settingsAgents.mcp.tools") : t("settingsAgents.mcp.toolsCount", { count: tools.length })} description={t("settingsAgents.mcp.toolsHint")}>
          <SettingsGroup>
            {tools.map((tool, i) => {
              const toolName = typeof tool === "string" ? tool : tool.name
              const toolDesc = typeof tool === "string" ? undefined : tool.description
              return <SettingsRow key={toolName || i} label={<span className="settings-collection-mono text-caption">{toolName}</span>} description={toolDesc ? <span className="settings-collection-clamp" title={toolDesc}>{toolDesc}</span> : undefined} />
            })}
          </SettingsGroup>
        </SettingsSection>
      )}
    </CollectionDetail>
  )
}

// --- Create Form ---
export function CreateMcpServerForm({
  onCreated,
  onCancel,
  hasProject,
  defaultProvider,
  projectPath,
  projectName,
  title,
  description,
}: {
  /** What was added (the page that holds the form opens it in the list). */
  onCreated: (created?: { name: string; provider: McpProvider }) => void
  /** Without it there is nothing to go back to (the form is the page's own block): no «Отмена». */
  onCancel?: () => void
  /** The form's own heading, where it is not the «new server» pane of the list. */
  title?: string
  description?: string
  hasProject: boolean
  defaultProvider: McpProvider
  projectPath?: string
  projectName?: string
}) {
  const t = useT()
  const addClaudeServerMutation = trpc.claude.addMcpServer.useMutation()
  const addCodexServerMutation = trpc.codex.addMcpServer.useMutation()
  const [provider, setProvider] = useState<McpProvider>(defaultProvider)
  const isSaving =
    provider === "codex"
      ? addCodexServerMutation.isPending
      : addClaudeServerMutation.isPending
  const [name, setName] = useState("")
  const [type, setType] = useState<"stdio" | "http">("stdio")
  const [command, setCommand] = useState("")
  const [args, setArgs] = useState("")
  const [url, setUrl] = useState("")
  const [scope, setScope] = useState<"global" | "project">("global")
  const effectiveScope = provider === "codex" ? "global" : scope

  const dirty = Boolean(name || command || args || url)
  useSettingsDraft("mcp:create", dirty)

  const canSave = name.trim().length > 0 && (effectiveScope !== "project" || !!projectPath) && (
    (type === "stdio" && command.trim().length > 0) ||
    (type === "http" && url.trim().length > 0)
  )

  const handleSubmit = async () => {
    const parsedArgs = args.trim() ? args.split(/\s+/) : undefined
    try {
      if (provider === "codex") {
        await addCodexServerMutation.mutateAsync({
          name: name.trim(),
          transport: type,
          command: type === "stdio" ? command.trim() : undefined,
          args: type === "stdio" ? parsedArgs : undefined,
          url: type === "http" ? url.trim() : undefined,
          scope: "global",
        })
      } else {
        await addClaudeServerMutation.mutateAsync({
          name: name.trim(),
          transport: type,
          command: type === "stdio" ? command.trim() : undefined,
          args: type === "stdio" ? parsedArgs : undefined,
          url: type === "http" ? url.trim() : undefined,
          scope: effectiveScope,
          ...(effectiveScope === "project" && projectPath ? { projectPath } : {}),
        })
      }
      toast.success(t("settingsAgents.mcp.toast.added", { name: name.trim() }))
      onCreated({ name: name.trim(), provider })
    } catch (error) {
      const message = error instanceof Error ? error.message : t("settingsAgents.mcp.toast.addFailed")
      toast.error(t("settingsAgents.mcp.toast.addFailedTitle"), { description: message })
    }
  }

  return (
    <CollectionDetail
      dirty={dirty}
      title={title ?? t("settingsAgents.mcp.newServer")}
      description={description ?? t("settingsAgents.mcp.newServerHint")}
      actions={<>
        {onCancel && <Button variant="ghost" size="sm" onClick={onCancel}>{t("common.cancel")}</Button>}
        <Button size="sm" onClick={handleSubmit} disabled={!canSave || isSaving}>{isSaving ? t("settingsAgents.mcp.adding") : t("common.add")}</Button>
      </>}
    >
      <SettingsGroup>
        <SettingsRow label={t("settingsAgents.mcp.provider")}>
          <Select value={provider} onValueChange={(v) => { const nextProvider = v as McpProvider; setProvider(nextProvider); if (nextProvider === "codex") setScope("global") }}>
            <SelectTrigger aria-label={t("settingsAgents.mcp.provider")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="codex">OpenAI Codex</SelectItem>
              <SelectItem value="claude-code">Claude Code</SelectItem>
            </SelectContent>
          </Select>
        </SettingsRow>
        <SettingsRow label={t("settingsAgents.shared.name")} htmlFor="mcp-create-name">
          <Input id="mcp-create-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="my-server" autoFocus />
        </SettingsRow>
        <SettingsRow label={t("settingsAgents.mcp.transport")} description={type === "stdio" ? t("settingsAgents.mcp.transportStdio") : t("settingsAgents.mcp.transportHttp")}>
          <Select value={type} onValueChange={(v) => setType(v as "stdio" | "http")}>
            <SelectTrigger aria-label={t("settingsAgents.mcp.transport")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="stdio">stdio</SelectItem>
              <SelectItem value="http">HTTP (SSE)</SelectItem>
            </SelectContent>
          </Select>
        </SettingsRow>
        {type === "stdio" ? (<>
          <SettingsRow label={t("settingsAgents.mcp.command")} htmlFor="mcp-create-command">
            <Input id="mcp-create-command" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx, python, node…" className="font-mono" />
          </SettingsRow>
          <SettingsRow label={t("settingsAgents.mcp.args")} description={t("settingsAgents.mcp.argsHint")} htmlFor="mcp-create-args">
            <Input id="mcp-create-args" value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-m mcp_server --port 3000" className="font-mono" />
          </SettingsRow>
        </>) : (
          <SettingsRow label={t("settingsAgents.mcp.address")} htmlFor="mcp-create-url">
            <Input id="mcp-create-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://localhost:3000/sse" className="font-mono" />
          </SettingsRow>
        )}
        {provider === "codex" ? (
          <SettingsRow label={t("settingsAgents.mcp.scope")}>
            <Select value="global" disabled>
              <SelectTrigger disabled aria-label={t("settingsAgents.mcp.scope")}><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="global">{t("settingsAgents.mcp.allProjects")}</SelectItem></SelectContent>
            </Select>
          </SettingsRow>
        ) : hasProject && (
          <SettingsRow label={t("settingsAgents.mcp.scope")} description={scope === "global" ? undefined : t("settingsAgents.mcp.projectConfig")}>
            <Select value={scope} onValueChange={(v) => setScope(v as "global" | "project")}>
              <SelectTrigger aria-label={t("settingsAgents.mcp.scope")}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="global">{t("settingsAgents.mcp.allProjects")}</SelectItem>
                <SelectItem value="project">{projectName ? t("settingsAgents.mcp.projectNamed", { name: projectName }) : t("settingsAgents.shared.project")}</SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
        )}
      </SettingsGroup>
    </CollectionDetail>
  )
}

/**
 * Rows that are not MCP servers of an engine's own configuration but belong in the same list: the installed plugins
 * («Плагины → Установленные» is this collection with the plugins in front). The collection owns the selection, the
 * search and the keyboard; the extra rows bring their own list groups and detail panes.
 */
export interface CollectionExtra {
  /** Keys of the extra rows that match the search, in list order. */
  keys(query: string): string[]
  renderGroups(context: { query: string; selectedKey: string | null; onSelect: (key: string) => void }): ReactNode
  /** The detail pane of an extra row, or null when the key is not one. */
  renderDetail(key: string, context: { select: (key: string | null) => void }): ReactNode | null
  /** A plugin that has its own row: its servers are part of that row, not rows of their own. */
  ownsPluginGroup(groupName: string): boolean
  loading: boolean
  /** How many extra rows there are without a search. */
  count: number
  /** «Добавить свой» and «Каталог» of the page around the list. */
  onAdd(): void
  onOpenCatalog(): void
}

// --- Main Component ---
export function AgentsMcpTab(props: { embedded?: boolean; initialSelection?: CollectionSelection } = {}) {
  const { target } = useRuntimeTarget()
  const access = collectionRuntimeAccess(target)
  return <SettingsRuntimeBoundary access={access}><AgentsMcpTabContent {...props} /></SettingsRuntimeBoundary>
}

export function AgentsMcpTabContent({ initialSelection: requestedSelection, extra }: { embedded?: boolean; initialSelection?: CollectionSelection; extra?: CollectionExtra }) {
  const t = useT()
  const { rootRef, confirmDiscard } = useCollectionGuard()
  const initialSelection = useGuardedCollectionSelection(requestedSelection, confirmDiscard)
  const { target } = useRuntimeTarget()
  const runtimeReady = collectionRuntimeAccess(target) === "ready"
  const lastSelectedAgentId = useAtomValue(lastSelectedAgentIdAtom)
  const defaultAddProvider: McpProvider =
    initialSelection?.provider === "codex" || (!initialSelection?.provider && lastSelectedAgentId === "codex") ? "codex" : "claude-code"
  const [selectedServerKey, setSelectedServerKey] = useState<string | null>(null)
  const selectItem = useCallback(async (id: string) => {
    if (id === selectedServerKey || await confirmDiscard()) { setSelectedServerKey(id); setShowAddForm(false) }
  }, [selectedServerKey, confirmDiscard])
  const [searchQuery, setSearchQuery] = useState("")
  const [showAddForm, setShowAddForm] = useState(false)
  const [deletingServer, setDeletingServer] = useState<{
    provider: McpProvider
    server: McpServer
    scope: ScopeType
    projectPath?: string | null
  } | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const currentProject = useAtomValue(selectedProjectAtom)
  const routedProject = trpc.projects.get.useQuery(
    { id: initialSelection?.projectId ?? "" },
    { enabled: runtimeReady && Boolean(initialSelection?.projectId && initialSelection.projectId !== currentProject?.id) },
  )
  const selectedProject = initialSelection?.projectId && initialSelection.projectId !== currentProject?.id
    ? routedProject.data ?? undefined
    : currentProject
  const projectsQuery = trpc.projects.list.useQuery(undefined, { enabled: runtimeReady, staleTime: 60 * 1000 })
  const projectNames = useMemo(() => projectNameMap(projectsQuery.data), [projectsQuery.data])
  const selectedProjectPath = selectedProject?.path ?? null
  // null: the default (collapsed with a project selected, open without one).
  const [otherProjectsOpen, setOtherProjectsOpen] = useState<boolean | null>(null)
  const providerSections = useMemo<ProviderSection[]>(
    () => [
      { provider: "claude-code", title: "Claude Code" },
      { provider: "codex", title: "Codex" },
    ],
    [],
  )

  // Focus search on "/" hotkey
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const tag = (e.target as HTMLElement)?.tagName
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
        if (!searchInputRef.current?.getClientRects().length) return
        e.preventDefault()
        searchInputRef.current.focus()
      }
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [])

  const claudeMcpQuery = trpc.claude.getAllMcpConfig.useQuery(undefined, {
    staleTime: 10 * 60 * 1000,
    enabled: runtimeReady,
  })
  const codexMcpQuery = trpc.codex.getAllMcpConfig.useQuery(undefined, {
    staleTime: 10 * 60 * 1000,
    enabled: runtimeReady,
  })
  const builtinMcpQuery = trpc.acpEngine.builtinMcpServers.useQuery(undefined, {
    staleTime: 10 * 60 * 1000,
    enabled: runtimeReady,
  })
  const builtinServers = builtinMcpQuery.data ?? []
  const hasAnyData = Boolean(claudeMcpQuery.data || codexMcpQuery.data)
  const isLoadingConfig =
    !hasAnyData && (claudeMcpQuery.isLoading || codexMcpQuery.isLoading)
  const refreshClaudeMcpMutation = trpc.claude.refreshMcpConfig.useMutation()
  const refreshCodexMcpMutation = trpc.codex.refreshMcpConfig.useMutation()
  const isRefreshingConfig =
    claudeMcpQuery.isFetching ||
    codexMcpQuery.isFetching ||
    refreshClaudeMcpMutation.isPending ||
    refreshCodexMcpMutation.isPending

  const startClaudeOAuthMutation = trpc.claude.startMcpOAuth.useMutation()
  const startCodexOAuthMutation = trpc.codex.startMcpOAuth.useMutation()
  const logoutCodexMcpMutation = trpc.codex.logoutMcpServer.useMutation()
  const updateMutation = trpc.claude.updateMcpServer.useMutation()
  const removeClaudeMcpMutation = trpc.claude.removeMcpServer.useMutation()
  const removeCodexMcpMutation = trpc.codex.removeMcpServer.useMutation()

  const sortedGroupsByProvider = useMemo(() => {
    const statusOrder: Record<string, number> = {
      connected: 0,
      pending: 1,
      "needs-auth": 2,
      unavailable: 3,
      "runtime-check-required": 3,
      failed: 3,
    }

    const sortGroups = (
      groups: Array<{ groupName: string; projectPath: string | null; mcpServers: McpServer[] }>,
    ) =>
      groups.map((g) => ({
        ...g,
        mcpServers: [...g.mcpServers].sort(
          (a, b) => (statusOrder[a.status] ?? 3) - (statusOrder[b.status] ?? 3),
        ),
      }))

    return {
      codex: sortGroups(codexMcpQuery.data?.groups || []),
      claudeCode: sortGroups(claudeMcpQuery.data?.groups || []),
    }
  }, [codexMcpQuery.data?.groups, claudeMcpQuery.data?.groups])

  const allListedServers = useMemo<ListedServer[]>(() => {
    return providerSections.flatMap((section) => {
      const groups =
        section.provider === "codex"
          ? sortedGroupsByProvider.codex
          : sortedGroupsByProvider.claudeCode

      return groups.flatMap((group) =>
        group.mcpServers.map((server) => ({
          key: `${section.provider}:${group.projectPath ?? group.groupName}:${server.name}`,
          provider: section.provider,
          groupName: group.groupName,
          projectPath: group.projectPath,
          server,
        })),
      )
    })
  }, [providerSections, sortedGroupsByProvider])

  // A run gets the user-level servers plus its own project's: the list shows
  // exactly those, other projects' servers go to a separate list by project.
  const scopedServers = useMemo(
    () => partitionMcpByProject(extra ? allListedServers.filter((item) => !extra.ownsPluginGroup(item.groupName)) : allListedServers, selectedProjectPath),
    [allListedServers, selectedProjectPath, extra],
  )
  const extraKeys = useMemo(() => extra?.keys(searchQuery) ?? [], [extra, searchQuery])
  const orderedListedServers = useMemo(
    () => [...scopedServers.visible, ...scopedServers.otherProjects.flatMap((group) => group.items)],
    [scopedServers],
  )
  const isSearching = searchQuery.trim().length > 0
  const matchesSearch = useCallback((item: ListedServer) => {
    const q = searchQuery.trim().toLowerCase()
    return !q || item.server.name.toLowerCase().includes(q)
  }, [searchQuery])
  const filteredListedServers = useMemo(
    () => scopedServers.visible.filter(matchesSearch),
    [scopedServers, matchesSearch],
  )
  const filteredOtherProjects = useMemo(
    () => scopedServers.otherProjects
      .map((group) => ({ ...group, items: group.items.filter(matchesSearch) }))
      .filter((group) => group.items.length > 0),
    [scopedServers, matchesSearch],
  )
  const otherProjectsCount = filteredOtherProjects.reduce((sum, group) => sum + group.items.length, 0)
  const showOtherProjects = isSearching || (otherProjectsOpen ?? !selectedProjectPath)

  const filteredSections = useMemo(
    () =>
      providerSections
        .map((section) => ({
          ...section,
          servers: filteredListedServers.filter(
            (server) => server.provider === section.provider,
          ),
        }))
        .filter((section) => section.servers.length > 0),
    [providerSections, filteredListedServers],
  )

  const totalServers = scopedServers.visible.length + scopedServers.otherProjects.reduce((sum, group) => sum + group.items.length, 0)
  const totalRows = totalServers + (extra?.count ?? 0)

  // Flat list of all server keys for keyboard navigation
  const allServerKeys = useMemo(
    () => [
      ...extraKeys,
      ...filteredSections.flatMap((section) => section.servers.map((server) => server.key)),
      ...(showOtherProjects ? filteredOtherProjects.flatMap((group) => group.items.map((server) => server.key)) : []),
    ],
    [extraKeys, filteredSections, filteredOtherProjects, showOtherProjects],
  )

  const { containerRef: listRef, onKeyDown: listKeyDown } = useListKeyboardNav({
    items: allServerKeys,
    selectedItem: selectedServerKey,
    onSelect: selectItem,
  })

  const selectionRequest = JSON.stringify(initialSelection ?? {})
  const appliedSelection = useRef<string | null>(null)
  useEffect(() => {
    if ((initialSelection?.projectId && !selectedProject) || appliedSelection.current === selectionRequest) return
    const target = findCollectionItem(orderedListedServers.map((item) => ({ ...item, id: item.key, name: item.server.name, scope: mcpScopeKind(item), projectId: item.projectPath === selectedProject?.path ? selectedProject?.id : item.projectPath ?? undefined })), initialSelection)
    // A routed plugin row (`plugin:…`, `catalog:…`, `ext:…`) is the extra rows' own.
    const extraTarget = extra && initialSelection?.itemId ? extra.keys("").find((key) => key === initialSelection.itemId) : undefined
    if (extra?.loading && !target) return
    if (!extraTarget && !isCollectionSelectionReady(initialSelection, { "claude-code": claudeMcpQuery, codex: codexMcpQuery }, Boolean(target))) return
    if (appliedSelection.current !== null) setShowAddForm(false)
    if (target && !scopedServers.visible.some((item) => item.key === target.key)) setOtherProjectsOpen(true)
    // One pane at a time (a phone, a narrow window): the list comes first, nothing is opened for the owner.
    const narrow = !!extra && typeof window !== "undefined" && window.matchMedia?.("(max-width: 960px)").matches
    setSelectedServerKey(initialSelection?.itemId ? extraTarget ?? target?.key ?? null : narrow ? null : extra?.keys("")[0] ?? orderedListedServers[0]?.key ?? null)
    appliedSelection.current = selectionRequest
  }, [extra, orderedListedServers, scopedServers, selectionRequest, initialSelection, selectedProject, claudeMcpQuery.data, claudeMcpQuery.isLoading, claudeMcpQuery.isFetching, claudeMcpQuery.isError, codexMcpQuery.data, codexMcpQuery.isLoading, codexMcpQuery.isFetching, codexMcpQuery.isError])

  // Find selected server
  const selectedServer = useMemo<ListedServer | null>(() => {
    if (!selectedServerKey) return null
    return (
      allListedServers.find((server) => server.key === selectedServerKey) || null
    )
  }, [selectedServerKey, allListedServers])

  const handleRefresh = useCallback(
    async (silent = false, targetProvider?: McpProvider) => {
      try {
        if (targetProvider === "codex") {
          await refreshCodexMcpMutation.mutateAsync()
          await codexMcpQuery.refetch({ cancelRefetch: false })
        } else if (targetProvider === "claude-code") {
          await refreshClaudeMcpMutation.mutateAsync()
          await claudeMcpQuery.refetch({ cancelRefetch: false })
        } else {
          await Promise.all([
            refreshCodexMcpMutation.mutateAsync(),
            refreshClaudeMcpMutation.mutateAsync(),
          ])
          await Promise.all([
            codexMcpQuery.refetch({ cancelRefetch: false }),
            claudeMcpQuery.refetch({ cancelRefetch: false }),
          ])
        }
        if (!silent) {
          toast.success(t("settingsAgents.mcp.toast.refreshed"))
        }
      } catch {
        if (!silent) {
          toast.error(t("settingsAgents.mcp.toast.refreshFailed"))
        }
      }
    },
    [
      codexMcpQuery,
      claudeMcpQuery,
      refreshCodexMcpMutation,
      refreshClaudeMcpMutation,
      t,
    ],
  )


  const handleAuth = async (
    provider: McpProvider,
    serverName: string,
    projectPath: string | null,
  ) => {
    try {
      const result = provider === "codex"
        ? await startCodexOAuthMutation.mutateAsync({
            serverName,
            ...(projectPath ? { projectPath } : {}),
          })
        : await startClaudeOAuthMutation.mutateAsync({
            serverName,
            projectPath: projectPath ?? "__global__",
          })

      if (result.success) {
        toast.success(t("settingsAgents.mcp.toast.signedIn", { name: serverName }))
        // Plugin servers get promoted to Global after OAuth — update selection
          setSelectedServerKey(`${provider}:Global:${serverName}`)
        await handleRefresh(true, provider)
      } else {
        toast.error(result.error || t("settingsAgents.mcp.toast.authFailed"))
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : t("settingsAgents.mcp.toast.authFailed")
      toast.error(message)
    }
  }

  const handleCodexAuthLogout = async (
    serverName: string,
    projectPath?: string | null,
  ) => {
    try {
      const result = await logoutCodexMcpMutation.mutateAsync({
        serverName,
        ...(projectPath ? { projectPath } : {}),
      })
      if (result.success) {
        toast.success(t("settingsAgents.mcp.toast.signedOut", { name: serverName }))
        await handleRefresh(true, "codex")
      } else {
        toast.error(result.error || t("settingsAgents.mcp.toast.signOutFailed"))
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : t("settingsAgents.mcp.toast.signOutFailed")
      toast.error(message)
    }
  }

  const handleToggleEnabled = async (item: ListedServer, enabled: boolean) => {
    if (item.provider !== "claude-code") return
    try {
      await updateMutation.mutateAsync({
        name: item.server.name,
        scope: getScopeFromServer(item),
        projectPath: item.projectPath ?? undefined,
        disabled: !enabled,
      })
      toast.success(
        enabled
          ? t("settingsAgents.mcp.toast.enabled", { name: item.server.name })
          : t("settingsAgents.mcp.toast.disabled", { name: item.server.name }),
      )
      await handleRefresh(true, "claude-code")
    } catch (error) {
      const message = error instanceof Error ? error.message : t("settingsAgents.mcp.toast.toggleFailed")
      toast.error(message)
    }
  }

  const handleDelete = async () => {
    if (!deletingServer) return
    try {
      if (deletingServer.provider === "codex") {
        await removeCodexMcpMutation.mutateAsync({
          name: deletingServer.server.name,
          scope: "global",
        })
      } else {
        await removeClaudeMcpMutation.mutateAsync({
          name: deletingServer.server.name,
          scope: deletingServer.scope,
          projectPath: deletingServer.projectPath ?? undefined,
        })
      }
      toast.success(t("settingsAgents.mcp.toast.deleted", { name: deletingServer.server.name }))
      setDeletingServer(null)
      setSelectedServerKey(null)
      await handleRefresh(true)
    } catch (error) {
      const message = error instanceof Error ? error.message : t("settingsAgents.mcp.toast.deleteFailed")
      toast.error(message)
    }
  }

  const canCodexLogout = (server: McpServer) => {
    const authStatus = String(
      (server.config as Record<string, unknown>).authStatus || "",
    )
      .trim()
      .toLowerCase()
    return authStatus === "o_auth" || authStatus === "bearer_token"
  }

  const isEditableServer = (item: ListedServer): boolean => {
    if (item.provider === "codex") {
      // Codex edit/delete currently supports global scope only.
      return !item.projectPath
    }
    return mcpScopeKind(item) !== "plugin"
  }

  const getScopeFromServer = (item: ListedServer): ScopeType =>
    item.projectPath ? "project" : "global"

  const isToggleableServer = (item: ListedServer): boolean =>
    item.provider === "claude-code" &&
    mcpScopeKind(item) !== "plugin"

  const rowStatusText = (item: ListedServer): string => {
    const server = item.server
    if (server.status === "pending") return t("settingsAgents.shared.mcpStatus.pending")
    if (isServerDisabled(server)) return t("settingsAgents.shared.mcpStatus.disabled")
    if (server.status !== "connected") return mcpStatusLabel(server.status)
    return isCodexHttpServer(item.provider, server) ? t("settingsAgents.shared.mcpStatus.connected") : toolsCountLabel(server.tools.length)
  }
  const providerTitle = (provider: McpProvider) => providerSections.find((section) => section.provider === provider)?.title ?? provider
  const selectedIsOtherProject = !!selectedServer && !scopedServers.visible.some((item) => item.key === selectedServer.key)
  // Plugin servers are read-only here: they keep running wherever the plugin is enabled.
  const policyOriginOf = (item: ListedServer): string | null =>
    item.provider === "claude-code" && mcpScopeKind(item) === "plugin" ? null : item.projectPath ?? MCP_GLOBAL_ORIGIN
  const selectedPolicyOrigin = selectedServer ? policyOriginOf(selectedServer) : null

  const openCreate = async () => { if (!(await confirmDiscard())) return; if (extra) extra.onAdd(); else { setShowAddForm(true); setSelectedServerKey(null) } }
  const select = useCallback((key: string | null) => { setSelectedServerKey(key); setShowAddForm(false) }, [])
  // A row that went away (removed, or uninstalled from the catalog) leaves the first row selected, not an empty pane.
  const extraDetail = extra && selectedServerKey ? extra.renderDetail(selectedServerKey, { select }) : null
  const builtinGroups = <>
    {!isSearching && (
      <CollectionGroup title={extra ? t("settingsAgents.plugins.unified.groupBuiltin") : t("settingsAgents.mcp.goraGroup")}>
        {GORA_TURN_MCP_SERVERS.map((s) => (
          <CollectionItem key={s.name} id={`gora:${s.name}`} interactive={false} title={s.name} subtitle={extra ? t(s.scope === "every-turn" ? "settingsAgents.plugins.unified.builtin.everyTurn" : "settingsAgents.plugins.unified.builtin.projectChats") : s.scope === "every-turn" ? t("settingsAgents.mcp.goraEveryTurn") : t("settingsAgents.mcp.goraProjectChats")} trailing={<McpStatusDot status="connected" />} />
        ))}
        {/* The group's title already says «встроено в Gora»: the row says only what the server is for. */}
        {extra && builtinServers.map((s) => POLICY_GATED_BUILTINS.has(s.name) ? (
          <CollectionItem key={s.name} id={`builtin:${s.name}`} selected={selectedServerKey === `builtin:${s.name}`} onSelect={selectItem} title={s.name} subtitle={t(`settingsAgents.plugins.unified.builtin.${s.name === "blender" ? "blender" : s.name === "decisions" ? "decisions" : "browser"}`)} trailing={<McpStatusDot status="connected" />} />
        ) : (
          <CollectionItem key={s.name} id={`builtin:${s.name}`} interactive={false} title={s.name} subtitle={t(`settingsAgents.plugins.unified.builtin.${s.name === "decisions" ? "decisions" : "browser"}`)} trailing={<McpStatusDot status="connected" />} />
        ))}
      </CollectionGroup>
    )}
    {!extra && builtinServers.length > 0 && !isSearching && (
      <CollectionGroup title={t("settingsAgents.mcp.builtinGroup")}>
        {builtinServers.map((s) => POLICY_GATED_BUILTINS.has(s.name) ? (
          // Gated by Gora's MCP policy: selectable, with «Где работает» (everywhere / selected projects).
          <CollectionItem key={s.name} id={`builtin:${s.name}`} selected={selectedServerKey === `builtin:${s.name}`} onSelect={selectItem} title={s.name} subtitle={t(builtinSubtitleKey(s.name))} trailing={<McpStatusDot status="connected" />} />
        ) : (
          <CollectionItem key={s.name} id={`builtin:${s.name}`} interactive={false} title={s.name} subtitle={t("settingsAgents.mcp.builtinSubtitle")} trailing={<McpStatusDot status="connected" />} />
        ))}
      </CollectionGroup>
    )}
  </>

  return (
    <SettingsCollectionFrame rootRef={rootRef} selectionKey={selectedServerKey} selected={!!selectedServerKey || showAddForm} list={
      <CollectionList
        widthAtom={settingsMcpSidebarWidthAtom}
        search={{ inputRef: searchInputRef, value: searchQuery, onChange: setSearchQuery, placeholder: extra ? t("settingsAgents.plugins.unified.searchPlaceholder") : t("settingsAgents.mcp.searchPlaceholder"), label: extra ? t("settingsAgents.plugins.unified.searchLabel") : t("settingsAgents.mcp.searchLabel"), onKeyDown: listKeyDown }}
        actions={<>
          {totalServers > 0 && !extra && <Button variant="ghost" size="icon" onClick={openCreate} aria-label={t("settingsAgents.mcp.addLabel")} title={t("settingsAgents.mcp.addLabel")}><Plus /></Button>}
          <Button variant="ghost" size="icon" onClick={() => { void handleRefresh() }} aria-label={t("settingsAgents.mcp.refreshLabel")} title={t("settingsAgents.mcp.refreshLabel")}><RefreshCw className={cn("h-4 w-4", isRefreshingConfig && "animate-spin")} /></Button>
        </>}
        listRef={listRef}
        onKeyDown={listKeyDown}
      >
        {/* Alone, this is the MCP list (Gora's own servers first); with the plugins in front, what the owner installed comes first. */}
        {!extra && builtinGroups}
        {extra?.renderGroups({ query: searchQuery, selectedKey: selectedServerKey, onSelect: selectItem })}

        {isLoadingConfig ? (
          <SettingsStatus tone="busy" className="px-2 py-1">{t("settingsAgents.shared.loading")}</SettingsStatus>
        ) : totalRows === 0 ? (
          <CollectionListEmpty>{t("settingsAgents.shared.listEmpty")}</CollectionListEmpty>
        ) : filteredListedServers.length === 0 && otherProjectsCount === 0 ? (
          extraKeys.length > 0 || (!isSearching && totalServers === 0) ? null : <CollectionEmpty title={t("settingsAgents.shared.nothingFound")} description={t("settingsAgents.mcp.tryOther")} />
        ) : <>{filteredSections.map((section) => (
          <CollectionGroup key={section.provider} title={extra ? t("settingsAgents.plugins.unified.groupOwn", { engine: section.title }) : section.title}>
            {section.servers.map((item) => {
              const server = item.server
              const isDisabled = isServerDisabled(server)
              return (
                <CollectionItem
                  key={item.key}
                  id={item.key}
                  selected={selectedServerKey === item.key}
                  onSelect={selectItem}
                  muted={isDisabled}
                  title={server.name}
                  // With the plugins in the same list every row starts with its status; the scope is said only when it is not «everywhere».
                  subtitle={extra ? [server.status === "connected" && !isDisabled && !isCodexHttpServer(item.provider, server) ? t("settingsAgents.shared.mcpStatus.connected") : "", rowStatusText(item), mcpScopeKind(item) === "global" ? "" : mcpScopeLabel(item, t, projectNames)].filter(Boolean).join(" · ") : `${mcpScopeLabel(item, t, projectNames)} · ${rowStatusText(item)}`}
                  trailing={<McpStatusDot status={server.status} disabled={isDisabled} />}
                />
              )
            })}
          </CollectionGroup>
        ))}
        {filteredOtherProjects.length > 0 && (
          <CollectionGroup>
            <p className="settings-collection-group-title">
              <button type="button" className="inline-flex items-center gap-1 hover:text-foreground" aria-expanded={showOtherProjects} onClick={() => setOtherProjectsOpen(!showOtherProjects)}>
                <ChevronRight aria-hidden="true" className={cn("h-3 w-3 transition-transform", showOtherProjects && "rotate-90")} />
                {selectedProjectPath ? t("settingsAgents.mcp.otherProjects", { count: otherProjectsCount }) : t("settingsAgents.mcp.projectServers", { count: otherProjectsCount })}
              </button>
            </p>
            {showOtherProjects && filteredOtherProjects.map((group) => (
              <CollectionGroup key={group.projectPath} className="mt-1" title={t("settingsAgents.mcp.projectNamed", { name: projectDisplayName(group, projectNames) })}>
                {group.items.map((item) => (
                  <CollectionItem
                    key={item.key}
                    id={item.key}
                    selected={selectedServerKey === item.key}
                    onSelect={selectItem}
                    muted
                    title={item.server.name}
                    subtitle={`${providerTitle(item.provider)} · ${rowStatusText(item)}`}
                    trailing={<McpStatusDot status={item.server.status} disabled />}
                  />
                ))}
              </CollectionGroup>
            ))}
          </CollectionGroup>
        )}</>}
        {extra && builtinGroups}
      </CollectionList>
    }>
      {extraDetail ? extraDetail : showAddForm ? (
        <CreateMcpServerForm
          onCreated={() => { setShowAddForm(false); void handleRefresh(true) }}
          onCancel={async () => { if (await confirmDiscard()) setShowAddForm(false) }}
          hasProject={!!selectedProject?.path}
          defaultProvider={defaultAddProvider}
          projectPath={selectedProject?.path}
          projectName={selectedProject?.name}
        />
      ) : selectedServerKey?.startsWith("builtin:") && builtinServers.some((item) => `builtin:${item.name}` === selectedServerKey && POLICY_GATED_BUILTINS.has(item.name)) ? (
        <BuiltinGatedDetail key={selectedServerKey} name={selectedServerKey.slice("builtin:".length)} projects={projectsQuery.data ?? []} />
      ) : selectedServer ? (
        <McpServerDetail
          unified={!!extra}
          provider={selectedServer.provider}
          scopeLabel={mcpScopeLabel(selectedServer, t, projectNames)}
          otherProjectNote={selectedIsOtherProject ? t("settingsAgents.mcp.otherProjectNote", { name: projectDisplayName(selectedServer, projectNames) }) : undefined}
          server={selectedServer.server}
          onAuth={() => handleAuth(selectedServer.provider, selectedServer.server.name, selectedServer.projectPath)}
          onLogout={selectedServer.provider === "codex" && canCodexLogout(selectedServer.server) ? () => handleCodexAuthLogout(selectedServer.server.name, selectedServer.projectPath) : undefined}
          onDelete={isEditableServer(selectedServer) ? () => setDeletingServer({ provider: selectedServer.provider, server: selectedServer.server, scope: getScopeFromServer(selectedServer), projectPath: selectedServer.projectPath }) : undefined}
          onToggleEnabled={isToggleableServer(selectedServer) ? (enabled) => handleToggleEnabled(selectedServer, enabled) : undefined}
          isEditable={isEditableServer(selectedServer)}
          isToggleable={isToggleableServer(selectedServer)}
          isToggling={updateMutation.isPending}
          policySlot={selectedPolicyOrigin !== null ? (
            <McpPolicySections
              key={selectedServer.key}
              engine={selectedServer.provider === "codex" ? "codex" : "claude"}
              origin={selectedPolicyOrigin}
              server={selectedServer.server}
              projects={projectsQuery.data ?? []}
            />
          ) : undefined}
        />
      ) : isLoadingConfig || extra?.loading ? (
        <CollectionDetail><SettingsStatus tone="busy">{t("settingsAgents.mcp.loadingConfig")}</SettingsStatus></CollectionDetail>
      ) : extra ? (
        <CollectionDetail>
          <CollectionEmpty title={totalRows > 0 ? t("settingsAgents.plugins.unified.selectTitle") : t("settingsAgents.plugins.unified.emptyTitle")} description={totalRows > 0 ? t("settingsAgents.plugins.unified.selectDescription") : t("settingsAgents.plugins.unified.emptyDescription")}>
            {totalRows === 0 && <>
              <Button size="sm" onClick={extra.onOpenCatalog}>{t("settingsAgents.plugins.unified.openCatalog")}</Button>
              <Button variant="outline" size="sm" className="gap-2" onClick={extra.onAdd}><Plus aria-hidden="true" className="h-4 w-4" />{t("settingsAgents.plugins.unified.addOwn")}</Button>
            </>}
          </CollectionEmpty>
        </CollectionDetail>
      ) : (
        <CollectionDetail>
          <CollectionEmpty title={totalServers > 0 ? t("settingsAgents.mcp.selectTitle") : t("settingsAgents.mcp.noneTitle")} description={totalServers > 0 ? t("settingsAgents.mcp.selectDescription") : t("settingsAgents.mcp.noneDescription")}>
            {totalServers === 0 && <Button variant="outline" size="sm" onClick={openCreate}><Plus aria-hidden="true" className="h-4 w-4 mr-2" />{t("settingsAgents.mcp.addServer")}</Button>}
          </CollectionEmpty>
        </CollectionDetail>
      )}

      <AlertDialog open={!!deletingServer} onOpenChange={(open) => { if (!open) setDeletingServer(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settingsAgents.mcp.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("settingsAgents.mcp.deleteDescription", { name: deletingServer?.server.name })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removeClaudeMcpMutation.isPending || removeCodexMcpMutation.isPending}>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleDelete} disabled={removeClaudeMcpMutation.isPending || removeCodexMcpMutation.isPending} className={buttonVariants({ variant: "destructive" })}>{removeClaudeMcpMutation.isPending || removeCodexMcpMutation.isPending ? t("settingsAgents.shared.deleting") : t("common.delete")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCollectionFrame>
  )
}
