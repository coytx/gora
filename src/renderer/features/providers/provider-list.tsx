import { useAtomValue, useSetAtom } from "jotai"
import { SecretStorageNotice } from "./secret-storage-notice"
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import type { ProviderRow } from "../../../shared/provider-rows"
import { AlertCircle, ChevronRight, Loader2, MoreHorizontal, Plus, RefreshCw } from "../../icons/gora"
import { AgentsAcpAgentsTab } from "../../components/dialogs/settings-tabs/agents-acp-agents-tab"
import { AgentsModelsTab } from "../../components/dialogs/settings-tabs/agents-models-tab"
import { Button } from "../../components/ui/button"
import { confirmDialog } from "../../components/ui/confirm-dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../components/ui/dropdown-menu"
import { IconAction } from "../../components/ui/icon-action"
import { translate, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { cn } from "../../lib/utils"
import { settingsRouteAtom } from "../settings/settings-state"
import { SettingsDisclosure, SettingsSection } from "../settings/settings-layout"
import { LimitsPage } from "../limits/limits-page"
import { AgentSpendSection } from "../settings/agent-toolsets/agent-spend-section"
import { ClaudeCodeCard } from "./claude-code-card"
import { AcpAgentsCard } from "./acp-agents-card"
import { AddProviderDialog } from "./add-provider-dialog"
import { ProviderStatus } from "./provider-card"
import { LegacyOpenRouter, ProviderDrawer, STATUS_TONE } from "./provider-drawer"
import { providerTile, viaText } from "./provider-visuals"
import { CustomAgentCard, useInvalidateProviders } from "./providers-panel"
import "./providers-page.css"

const PURPOSES = ["hub", "tasks", "voice", "oneshot"] as const

function usedForText(row: ProviderRow): string {
  return PURPOSES.filter(purpose => row.usedFor.includes(purpose)).map(purpose => translate(`providersPage.usedFor.${purpose}`)).join(", ")
}

function ModelsCell({ row }: { row: ProviderRow }) {
  const t = useT()
  if (row.modelCount === null || row.status === "off") return null
  const text = row.modelTotal && row.modelTotal > row.modelCount
    ? t("providersPage.modelsShown", { count: row.modelCount, total: row.modelTotal })
    : t("providersPage.models", { count: row.modelCount })
  return <span className="provider-row-models" title={text}>{text}</span>
}

function ProviderRowItem({ row, onOpen, onOpenModels }: { row: ProviderRow; onOpen: () => void; onOpenModels: () => void }) {
  const t = useT()
  const utils = trpc.useUtils()
  const save = trpc.openaiCompatible.save.useMutation()
  const remove = trpc.openaiCompatible.remove.useMutation()
  const tile = providerTile(row)
  const off = row.status === "off"
  const used = usedForText(row)
  const refreshAll = () => Promise.all([utils.providers.list.invalidate(), utils.openaiCompatible.list.invalidate(), utils.openaiCompatible.models.invalidate(), utils.models.catalog.invalidate({ refresh: true } as never), utils.models.catalog.invalidate(), utils.providers.status.invalidate()])
  const setEnabled = async (enabled: boolean) => {
    try {
      const stored = (await utils.openaiCompatible.list.fetch()).find(item => item.id === row.id)
      if (!stored) return
      await save.mutateAsync({ id: stored.id, name: stored.name, baseUrl: stored.baseUrl, enabled })
      await refreshAll()
    } catch (reason) { toast.error(reason instanceof Error ? reason.message : String(reason)) }
  }
  const destroy = async () => {
    if (!(await confirmDialog({ title: translate("providersPage.deleteConfirm", { name: row.name }), confirmText: translate("providersPage.actions.delete"), destructive: true }))) return
    try { await remove.mutateAsync({ id: row.id }); await refreshAll(); toast.success(translate("providersPage.deleted")) }
    catch (reason) { toast.error(reason instanceof Error ? reason.message : String(reason)) }
  }
  const compatible = row.kind === "compatible"
  return <li className={cn("provider-row", off && "provider-row-off")} data-status={row.status} data-provider={row.id} {...(row.kind === "claude" ? { "data-settings-section": "accounts", tabIndex: -1 } : {})}>
    <button type="button" className="provider-row-main" onClick={onOpen}>
      <span className={cn("provider-row-tile", tile.className)}>{tile.icon}</span>
      <span className="provider-row-copy">
        <span className="provider-row-name">
          {row.name}
          {row.claudeCode && <span className="provider-row-badge">{t("providersPage.claudeCodeBadge")}</span>}
          {row.status !== "ok" && row.status !== "off" && <ProviderStatus tone={STATUS_TONE[row.status]}>{t(`providersPage.status.${row.status}`)}</ProviderStatus>}
        </span>
        <span className="provider-row-via">{row.status === "down" && row.reason ? `${viaText(row)} · ${row.reason}` : viaText(row)}</span>
      </span>
      {row.status === "ok" && <span className="provider-row-dot" role="img" aria-label={t("providersPage.status.ok")} title={t("providersPage.status.ok")} />}
      <ModelsCell row={row} />
    </button>
    {used ? <button type="button" className="provider-row-used" onClick={onOpenModels} title={`${t("providersPage.usedFor.label")}: ${used}. ${t("providersPage.usedFor.open")}`}>
      <span className="provider-row-used-label">{t("providersPage.usedFor.label")}</span><span className="provider-row-used-text">{used}</span><ChevronRight aria-hidden="true" className="size-3 shrink-0" />
    </button> : <span className="provider-row-used" aria-hidden="true" />}
    <span className="provider-row-actions">
      {off ? <Button type="button" size="sm" variant="secondary" className="h-7" onClick={onOpen}>{t("providersPage.actions.connect")}</Button>
        : <DropdownMenu>
          <DropdownMenuTrigger asChild><button type="button" className="provider-row-more" aria-label={`${t("providersPage.actions.more")}: ${row.name}`}><MoreHorizontal className="size-4" /></button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-40">
            <DropdownMenuItem onSelect={onOpen}>{t("providersPage.actions.configure")}</DropdownMenuItem>
            {compatible && <DropdownMenuItem onSelect={() => void refreshAll()}>{t("providersPage.actions.refreshModels")}</DropdownMenuItem>}
            {compatible && <DropdownMenuItem onSelect={() => void setEnabled(row.status === "disabled")}>{t(row.status === "disabled" ? "providersPage.actions.enable" : "providersPage.actions.disable")}</DropdownMenuItem>}
            {compatible && <DropdownMenuSeparator />}
            {compatible && <DropdownMenuItem className="text-negative" onSelect={() => void destroy()}>{t("providersPage.actions.delete")}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>}
    </span>
  </li>
}

/** Settings → Провайдеры: what is connected, whether it works, how many models, and what it is used for. */
export function ProvidersPage({ anchor }: { anchor?: string }) {
  const t = useT()
  const rowsQuery = trpc.providers.list.useQuery(undefined, { refetchOnWindowFocus: true, staleTime: 5_000 })
  const refresh = trpc.providerConnect.refresh.useMutation()
  const invalidate = useInvalidateProviders()
  const utils = trpc.useUtils()
  const route = useAtomValue(settingsRouteAtom)
  const setRoute = useSetAtom(settingsRouteAtom)
  const [drawerId, setDrawerId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const rows = rowsQuery.data ?? []
  const main = useMemo(() => rows.filter(row => row.kind !== "acp"), [rows])
  const acp = useMemo(() => rows.filter(row => row.kind === "acp"), [rows])
  const drawerRow = rows.find(row => row.id === drawerId) ?? null
  const openModels = () => { setDrawerId(null); setRoute({ group: "ai", section: "models" }) }
  // The old «Аккаунты Anthropic» link lands on the Claude drawer, which holds the accounts now.
  useEffect(() => { if (anchor === "accounts" && route.section === "providers") setDrawerId("claude-code") }, [anchor, route.section])
  const refreshAll = async () => { await refresh.mutateAsync().catch(() => undefined); await invalidate(); await utils.providers.list.invalidate() }

  return <>
    <SecretStorageNotice />
    <SettingsSection id="connections"
      description={<>{t("providersPage.introBefore")}<button type="button" className="provider-intro-link" onClick={openModels}>{t("providersPage.introLink")}</button></>}
      actions={<>
        <IconAction label={t("providersPage.refresh")} disabled={refresh.isPending} onClick={() => void refreshAll()}><RefreshCw className={refresh.isPending ? "animate-spin" : undefined} /></IconAction>
        <Button type="button" size="sm" className="gap-1.5" onClick={() => setAdding(true)}><Plus className="size-3.5" />{t("providersPage.add")}</Button>
      </>}>
      {rowsQuery.isLoading && !rowsQuery.data && <div className="flex items-center gap-2 py-6 text-meta text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t("providersPage.loading")}</div>}
      {rowsQuery.error && !rowsQuery.data && <div role="alert" className="flex items-center gap-2 text-meta text-negative"><AlertCircle className="size-4" />{t("providersPage.loadFailed")}<Button size="sm" variant="ghost" onClick={() => void rowsQuery.refetch()}>{t("common.retry")}</Button></div>}
      {main.length > 0 && <ul className="provider-list" aria-label={t("providersPage.listAria")}>
        {main.map(row => <ProviderRowItem key={row.id} row={row} onOpen={() => setDrawerId(row.id)} onOpenModels={openModels} />)}
      </ul>}
    </SettingsSection>

    <LimitsPage title={t("providersPage.limitsTitle")} />
    <AgentSpendSection />

    <ClaudeCodeCard />
    <AcpAgentsCard />

    <SettingsDisclosure id="advanced" title={t("providersPage.advancedTitle")} description={t("providersPage.advancedDescription")} open={anchor === "advanced" || anchor === "acp"}>
      <div className="space-y-6">
        <div data-settings-section="acp" tabIndex={-1} className="space-y-2">
          <h4 className="text-caption font-medium">{`${t("providersPage.acpTitle")}${acp.length ? ` · ${acp.length}` : ""}`}</h4>
          <p className="text-meta text-muted-foreground">{t("providersPage.acpDescription")}</p>
          <AcpAgents rows={acp} />
        </div>
        <div className="space-y-4"><AgentsModelsTab section="endpoint" embedded /><LegacyOpenRouter /></div>
      </div>
    </SettingsDisclosure>

    <ProviderDrawer row={drawerRow} onClose={() => setDrawerId(null)} onOpenModels={openModels} />
    <AddProviderDialog open={adding} onOpenChange={setAdding}
      onPickBuiltin={id => setDrawerId(id)}
      onCreated={(id, preset) => { toast.success(translate("providersPage.addDialog.added", { name: rows.find(row => row.id === id)?.name ?? preset?.name ?? "" })); if (preset?.anthropicBaseUrl) setDrawerId(id) }} />
  </>
}

function AcpAgents({ rows }: { rows: ProviderRow[] }) {
  const overview = trpc.providerConnect.overview.useQuery(undefined, { staleTime: 2_000 })
  const [open, setOpen] = useState<string | null>(null)
  const agents = overview.data?.customAgents ?? []
  return <div className="space-y-3">
    {rows.length > 0 && <ul className="provider-list">
      {rows.map(row => {
        const tile = providerTile(row)
        const agent = agents.find(item => item.providerId === row.id)
        return <li key={row.id} className="provider-row" data-status={row.status}>
          <button type="button" className="provider-row-main" onClick={() => setOpen(open === row.id ? null : row.id)} aria-expanded={open === row.id}>
            <span className={cn("provider-row-tile", tile.className)}>{tile.icon}</span>
            <span className="provider-row-copy"><span className="provider-row-name">{row.name}{row.status !== "ok" && <ProviderStatus tone={STATUS_TONE[row.status]}>{translate(`providersPage.status.${row.status}`)}</ProviderStatus>}</span><span className="provider-row-via">{viaText(row)}</span></span>
            {row.status === "ok" && <span className="provider-row-dot" />}
          </button>
          {open === row.id && agent && <div className="provider-row-panel"><CustomAgentCard agent={agent} bare /></div>}
        </li>
      })}
    </ul>}
    <AgentsAcpAgentsTab embedded />
  </div>
}
