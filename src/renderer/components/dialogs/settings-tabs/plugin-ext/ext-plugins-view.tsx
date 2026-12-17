/**
 * «Настройки → Плагины → Внешние»: plugins installed from a link or a .zip (the recommended ones in one click), their
 * connection (sign-in in the browser or an API key), tools, credits, updates and removal. Owner only: the server refuses
 * anyone else, this screen only keeps from offering what would be refused.
 */
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { AlertTriangle, Check, ChevronDown, ChevronRight, Download, Eye, Key, Link2, Loader2, Plug, RefreshCw, Trash2, Unplug, Upload } from "../../../../icons/gora"
import { SettingsStatus } from "../../../../features/settings/settings-layout"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { Button } from "../../../ui/button"
import { IconAction } from "../../../ui/icon-action"
import { Switch } from "../../../ui/switch"
import { confirmDialog } from "../../../ui/confirm-dialog"
import { authRedirect, canUploadZip, openExternalUrl, uploadPluginZip } from "./ext-open"
import { extReasonKey } from "./ext-reason"
import { authPollDone, hasDesign, pluginStatus, STATUS_TONE } from "./ext-model"
import { InspectDialog, PluginMark, type InspectResult } from "./ext-inspect"

type Source = { kind: "url"; url: string } | { kind: "upload"; uploadId: string } | { kind: "recommended"; id: string }

export interface ExtServerView {
  name: string
  host: string
  authModes: string[]
  auth: { mode: string; status: "connected" | "needs-auth" | "error"; last4: string | null; expiresAt: number | null; error: string | null }
  tools: Array<{ name: string; description: string; paid: boolean }> | null
}
export interface ExtPluginView {
  id: string
  meta: { id: string; name: string; description: string; version: string | null; iconDataUrl: string | null; homepage: string | null }
  enabled: boolean
  origin: { kind: string; url: string | null; sha256: string; installedAt: number }
  skills: string[]
  servers: ExtServerView[]
  unsupported: Array<{ kind: string; name: string; reason: string }>
  capabilities: string[]
}

/** «+a, −b, ~c» of a skills or servers diff; «—» when nothing changed. */
export function diffLine(added: string[], removed: string[], changed: string[]): string {
  const parts = [...added.map((name) => `+${name}`), ...removed.map((name) => `−${name}`), ...changed.map((name) => `~${name}`)]
  return parts.length ? parts.join(", ") : "—"
}

function useReasonToast() {
  const t = useT()
  return (title: string, error: unknown) => toast.error(title, { description: t(`settingsAgents.plugins.ext.reason.${extReasonKey(error)}`) })
}

/** Sign-in in the browser: begin, open the provider's page, poll the flow until it is done. */
function useOAuthConnect(pluginId: string, onDone: () => void) {
  const t = useT()
  const [flowId, setFlowId] = useState<string | null>(null)
  const begin = trpc.plugins.authBegin.useMutation()
  const reason = useReasonToast()
  const flow = trpc.plugins.authStatus.useQuery({ flowId: flowId ?? "-" }, {
    enabled: !!flowId,
    refetchInterval: (query: { state: { data?: { state?: string } } }) => (authPollDone(query.state.data?.state) ? false : 1500),
  })
  const state = flow.data?.state
  const handled = useRef<string | null>(null)
  useEffect(() => {
    if (!flowId || !authPollDone(state) || handled.current === flowId) return
    handled.current = flowId
    setFlowId(null)
    if (state === "done") { toast.success(t("settingsAgents.plugins.ext.toast.connected")); onDone() }
    else toast.error(t("settingsAgents.plugins.ext.toast.authFailed"), { description: flow.data?.error ?? undefined })
  }, [flowId, state, flow.data?.error, onDone, t])
  const start = async (server: string) => {
    try {
      const result = await begin.mutateAsync({ pluginId, server, ...authRedirect() })
      if (result.authUrl) { setFlowId(result.flowId); openExternalUrl(result.authUrl) } else onDone()
    } catch (error) { reason(t("settingsAgents.plugins.ext.toast.authFailed"), error) }
  }
  return { start, waiting: !!flowId, starting: begin.isPending }
}

function ServerConnect({ pluginId, server, many, onChanged }: { pluginId: string; server: ExtServerView; many: boolean; onChanged: () => void }) {
  const t = useT()
  const reason = useReasonToast()
  const [keyOpen, setKeyOpen] = useState(false)
  const [key, setKey] = useState("")
  const oauth = useOAuthConnect(pluginId, onChanged)
  const setKeyM = trpc.plugins.authSetKey.useMutation({
    onSuccess: () => { setKey(""); setKeyOpen(false); toast.success(t("settingsAgents.plugins.ext.toast.keySaved")); onChanged() },
    onError: (error) => reason(t("settingsAgents.plugins.ext.toast.failed"), error),
  })
  const disconnect = trpc.plugins.authDisconnect.useMutation({ onSuccess: () => { toast.success(t("settingsAgents.plugins.ext.toast.disconnected")); onChanged() }, onError: (error) => reason(t("settingsAgents.plugins.ext.toast.failed"), error) })
  const connected = server.auth.status === "connected"
  const tone = connected ? "ok" : server.auth.status === "error" ? "error" : "warning"
  return (
    <div className="ext-server" data-ext-server={server.name} data-ext-auth={server.auth.status}>
      <div className="ext-server-head">
        <span className="settings-collection-mono">{server.name}</span>
        <span className="ext-meta">{server.host}</span>
        {many && <SettingsStatus tone={tone}>{t(connected ? "settingsAgents.plugins.ext.status.connected" : server.auth.status === "error" ? "settingsAgents.plugins.ext.status.error" : "settingsAgents.plugins.ext.status.needsAuth")}</SettingsStatus>}
        {server.auth.last4 ? <span className="ext-meta settings-collection-mono" data-ext-last4>{t("settingsAgents.plugins.ext.keyEnding", { last4: server.auth.last4 })}</span>
          : connected && server.auth.mode === "oauth" ? <span className="ext-meta" data-ext-via-browser>{t("settingsAgents.plugins.ext.viaBrowser")}</span> : null}
      </div>
      {server.auth.error && !connected && <p className="ext-meta" role="alert">{server.auth.error}</p>}
      <div className="ext-actions">
        {!connected && (
          <Button size="sm" className="gap-2" disabled={oauth.starting || oauth.waiting} onClick={() => void oauth.start(server.name)} data-ext-signin>
            {oauth.starting || oauth.waiting ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Plug aria-hidden="true" className="h-4 w-4" />}
            {oauth.waiting ? t("settingsAgents.plugins.ext.waiting") : t("settingsAgents.plugins.ext.signIn")}
          </Button>
        )}
        <Button size="sm" variant="outline" className="gap-2" aria-expanded={keyOpen} onClick={() => setKeyOpen(!keyOpen)} data-ext-keytoggle>
          <Key aria-hidden="true" className="h-4 w-4" />{t("settingsAgents.plugins.ext.apiKey")}
        </Button>
        {connected && (
          <Button size="sm" variant="outline" className="gap-2" title={t("settingsAgents.plugins.ext.disconnect")} disabled={disconnect.isPending} onClick={() => disconnect.mutate({ pluginId, server: server.name })} data-ext-disconnect>
            <Unplug aria-hidden="true" className="h-4 w-4" /><span className="ext-label-wide">{t("settingsAgents.plugins.ext.disconnect")}</span>
          </Button>
        )}
      </div>
      {!connected && !oauth.waiting && !keyOpen && <p className="ext-meta">{t("settingsAgents.plugins.ext.signInHint")}</p>}
      {keyOpen && (
        <form className="ext-key" onSubmit={(event) => { event.preventDefault(); if (key.length >= 8) setKeyM.mutate({ pluginId, server: server.name, key }) }}>
          <input type="password" autoComplete="off" spellCheck={false} aria-label={t("settingsAgents.plugins.ext.keyLabel")} placeholder={t("settingsAgents.plugins.ext.keyPlaceholder")} value={key} onChange={(event) => setKey(event.target.value)} data-ext-keyinput />
          <Button size="sm" type="submit" className="gap-2" variant={key.length >= 8 ? "default" : "outline"} aria-label={t("settingsAgents.plugins.ext.keySave")} disabled={key.length < 8 || setKeyM.isPending} data-ext-keysave>
            {setKeyM.isPending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}
            <span className="ext-label-wide">{t("settingsAgents.plugins.ext.keySave")}</span>
          </Button>
        </form>
      )}
      {keyOpen && <p className="ext-meta">{t("settingsAgents.plugins.ext.keyHint")}</p>}
    </div>
  )
}

function ToolsList({ servers }: { servers: ExtServerView[] }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const tools = servers.flatMap((server) => server.tools ?? [])
  if (!servers.some((server) => server.tools)) return <p className="ext-meta" data-ext-tools-none>{t("settingsAgents.plugins.ext.toolsNone")}</p>
  return (
    <div className="ext-tools" data-ext-tools>
      <button type="button" className="ext-tools-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" /> : <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />}
        {t("settingsAgents.plugins.ext.tools", { count: tools.length })}
      </button>
      {open && (
        <ul className="ext-list">
          {tools.map((tool) => (
            <li key={tool.name}>
              <span className="settings-collection-mono">{tool.name}</span>
              {tool.paid && <span className="plugin-card-key" title={t("settingsAgents.plugins.ext.paidHint")} data-ext-paid>{t("settingsAgents.plugins.ext.paid")}</span>}
              <span className="ext-meta ext-clip">{tool.description}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Credits({ pluginId }: { pluginId: string }) {
  const t = useT()
  const account = trpc.plugins.account.useQuery({ pluginId }, { staleTime: 60_000, retry: false })
  const credits = account.data?.credits
  if (credits === null || credits === undefined) return null
  return (
    <span className="ext-credits" data-ext-credits>
      {t("settingsAgents.plugins.ext.credits", { count: credits.toFixed(2) })}
      <IconAction size="sm" label={t("settingsAgents.plugins.ext.refreshCredits")} disabled={account.isFetching} onClick={() => void account.refetch()}><RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${account.isFetching ? "animate-spin" : ""}`} /></IconAction>
    </span>
  )
}

export function ExtPluginCard({ plugin, onChanged }: { plugin: ExtPluginView; onChanged: () => void }) {
  const t = useT()
  const reason = useReasonToast()
  const status = pluginStatus(plugin.enabled, plugin.servers)
  const setEnabled = trpc.plugins.extSetEnabled.useMutation({ onSuccess: onChanged, onError: (error) => reason(t("settingsAgents.plugins.ext.toast.failed"), error) })
  const remove = trpc.plugins.extRemove.useMutation({ onSuccess: () => { toast.success(t("settingsAgents.plugins.ext.toast.removed")); onChanged() }, onError: (error) => reason(t("settingsAgents.plugins.ext.toast.failed"), error) })
  const check = trpc.plugins.extCheckUpdate.useMutation({
    onSuccess: (result) => { if (result.changed && result.stageToken) void askUpdate(result); else toast.success(t("settingsAgents.plugins.ext.upToDate", { version: plugin.meta.version ?? "" })) },
    onError: (error) => reason(t("settingsAgents.plugins.ext.toast.failed"), error),
  })
  const install = trpc.plugins.extInstall.useMutation({ onSuccess: () => { toast.success(t("settingsAgents.plugins.ext.toast.updated")); onChanged() }, onError: (error) => reason(t("settingsAgents.plugins.ext.toast.failed"), error) })
  // An update is never automatic: the owner sees what changes (skills and servers) and confirms.
  const askUpdate = async (result: { stageToken: string | null; newVersion: string | null; skillsDiff: { added: string[]; removed: string[]; changed: string[] }; serversDiff: { added: string[]; removed: string[] } }) => {
    const ok = await confirmDialog({
      title: t("settingsAgents.plugins.ext.updateTitle", { name: plugin.meta.name, version: result.newVersion ?? "" }),
      description: t("settingsAgents.plugins.ext.updateDiff", { skills: diffLine(result.skillsDiff.added, result.skillsDiff.removed, result.skillsDiff.changed), servers: diffLine(result.serversDiff.added, result.serversDiff.removed, []) }),
      confirmText: t("settingsAgents.plugins.ext.update"),
    })
    if (ok && result.stageToken) install.mutate({ stageToken: result.stageToken })
  }
  const askRemove = async () => {
    const ok = await confirmDialog({ title: t("settingsAgents.plugins.ext.removeTitle", { name: plugin.meta.name }), description: t("settingsAgents.plugins.ext.removeDescription"), confirmText: t("settingsAgents.plugins.ext.remove"), destructive: true })
    if (ok) remove.mutate({ id: plugin.id })
  }
  const connected = plugin.servers.some((server) => server.auth.status === "connected")
  return (
    <article className="settings-card ext-card" data-ext-plugin={plugin.id} data-ext-status={status}>
      <header className="ext-card-head">
        <PluginMark iconDataUrl={plugin.meta.iconDataUrl} name={plugin.meta.name} />
        <div className="ext-card-title">
          <h3 className="plugin-card-name" title={plugin.meta.name}>{plugin.meta.name}</h3>
          <span className="ext-meta">{plugin.meta.version ? t("settingsAgents.plugins.ext.version", { version: plugin.meta.version }) : plugin.origin.sha256.slice(0, 8)}</span>
        </div>
        <SettingsStatus tone={STATUS_TONE[status]}>{t(`settingsAgents.plugins.ext.status.${status}`)}</SettingsStatus>
        <IconAction label={t("settingsAgents.plugins.ext.checkUpdate")} disabled={check.isPending} onClick={() => check.mutate({ id: plugin.id })}>{check.isPending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <RefreshCw aria-hidden="true" className="h-4 w-4" />}</IconAction>
        <IconAction label={t("settingsAgents.plugins.ext.remove")} danger disabled={remove.isPending} onClick={() => void askRemove()}><Trash2 aria-hidden="true" className="h-4 w-4" /></IconAction>
        <Switch aria-label={t("settingsAgents.plugins.ext.enabledLabel")} checked={plugin.enabled} disabled={setEnabled.isPending} onCheckedChange={(enabled) => setEnabled.mutate({ id: plugin.id, enabled })} />
      </header>
      <p className="plugin-card-description">{plugin.meta.description}</p>
      <div className="ext-chips">
        {hasDesign(plugin.capabilities) && <span className="plugin-card-key" data-ext-design>{t("settingsAgents.plugins.ext.design")}</span>}
        {plugin.skills.map((skill) => <span key={skill} className="plugin-card-key">{skill}</span>)}
        {plugin.unsupported.length > 0 && <span className="plugin-card-key" title={t("settingsAgents.plugins.ext.dialog.unsupportedNote")} data-ext-has-unsupported><AlertTriangle aria-hidden="true" className="h-3 w-3" />{t("settingsAgents.plugins.ext.dialog.unsupported")}: {plugin.unsupported.length}</span>}
        {connected && hasDesign(plugin.capabilities) && <Credits pluginId={plugin.id} />}
      </div>
      {plugin.servers.map((server) => <ServerConnect key={server.name} pluginId={plugin.id} server={server} many={plugin.servers.length > 1} onChanged={onChanged} />)}
      {plugin.servers.length > 0 && <ToolsList servers={plugin.servers} />}
    </article>
  )
}

function RecommendedCard({ item, busy, onInstall, onPreview }: {
  item: { id: string; name: string; description: string; iconDataUrl: string | null; installed: boolean; verified: boolean }
  busy: boolean
  onInstall: () => void
  onPreview: () => void
}) {
  const t = useT()
  return (
    <article className="settings-card ext-card ext-reco" data-ext-reco={item.id} data-ext-installed={item.installed}>
      <header className="ext-card-head">
        <PluginMark iconDataUrl={item.iconDataUrl} name={item.name} />
        <div className="ext-card-title">
          <h3 className="plugin-card-name" title={item.name}>{item.name}</h3>
          {!item.verified && <span className="plugin-card-key ext-unverified" title={t("settingsAgents.plugins.ext.unverifiedHint")} data-ext-unverified>{t("settingsAgents.plugins.ext.unverified")}</span>}
        </div>
        {item.installed
          ? <SettingsStatus tone="ok">{t("settingsAgents.plugins.ext.installed")}</SettingsStatus>
          : <>
              <IconAction label={t("settingsAgents.plugins.ext.dialog.skillPreview")} disabled={busy} onClick={onPreview}><Eye aria-hidden="true" className="h-4 w-4" /></IconAction>
              <Button size="sm" className="gap-2" disabled={busy} onClick={onInstall} data-ext-install-one>
                {busy ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Download aria-hidden="true" className="h-4 w-4" />}
                {t("settingsAgents.plugins.ext.install")}
              </Button>
            </>}
      </header>
      <p className="plugin-card-description">{item.description}</p>
    </article>
  )
}

export function AddByLink({ busy, onSource }: { busy: boolean; onSource: (source: Source) => void }) {
  const t = useT()
  const [url, setUrl] = useState("")
  const fileRef = useRef<HTMLInputElement>(null)
  const reason = useReasonToast()
  const valid = /^https:\/\/\S+$/i.test(url.trim())
  const pick = async (file: File | undefined) => {
    if (!file) return
    try { onSource({ kind: "upload", uploadId: await uploadPluginZip(file) }) } catch (error) { reason(t("settingsAgents.plugins.ext.toast.failed"), error) }
    if (fileRef.current) fileRef.current.value = ""
  }
  return (
    <form className="ext-add" onSubmit={(event) => { event.preventDefault(); if (valid && !busy) onSource({ kind: "url", url: url.trim() }) }} data-ext-add>
      <label className="plugin-catalog-search ext-add-field">
        <Link2 aria-hidden="true" className="h-4 w-4" />
        <input type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder={t("settingsAgents.plugins.ext.urlPlaceholder")} aria-label={t("settingsAgents.plugins.ext.urlLabel")} spellCheck={false} data-ext-url />
      </label>
      <Button size="sm" className="gap-2" type="submit" disabled={!valid || busy} data-ext-inspect-btn>
        {busy ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}
        {t("settingsAgents.plugins.ext.inspect")}
      </Button>
      {canUploadZip() && (
        <>
          <IconAction label={t("settingsAgents.plugins.ext.uploadZip")} disabled={busy} onClick={() => fileRef.current?.click()}><Upload aria-hidden="true" className="h-4 w-4" /></IconAction>
          <input ref={fileRef} type="file" accept=".zip,application/zip" className="hidden" onChange={(event) => void pick(event.target.files?.[0])} data-ext-zip />
        </>
      )}
    </form>
  )
}

export function ExtPluginsView({ runtimeReady, mode = "all", onInstalled }: {
  runtimeReady: boolean
  /** `add`: only the ways to add one (the recommended and the link field); the installed ones are rows of «Установленные». */
  mode?: "all" | "add"
  onInstalled?: (id: string) => void
}) {
  const t = useT()
  const reason = useReasonToast()
  const utils = trpc.useUtils()
  const recommended = trpc.plugins.extRecommended.useQuery(undefined, { enabled: runtimeReady, staleTime: 30_000 })
  const list = trpc.plugins.extList.useQuery(undefined, { enabled: runtimeReady && mode === "all", staleTime: 10_000, refetchOnWindowFocus: true })
  const [staged, setStaged] = useState<InspectResult | null>(null)
  const [instantId, setInstantId] = useState<string | null>(null)
  const refresh = () => { void utils.plugins.extList.invalidate(); void utils.plugins.extRecommended.invalidate(); void utils.plugins.list.invalidate(); void utils.plugins.overview.invalidate() }
  const inspect = trpc.plugins.extInspect.useMutation({ onError: (error) => reason(t("settingsAgents.plugins.ext.toast.failed"), error) })
  const install = trpc.plugins.extInstall.useMutation({ onError: (error) => reason(t("settingsAgents.plugins.ext.toast.failed"), error) })
  const doInstall = async (token: string, update: boolean) => {
    try {
      const result = await install.mutateAsync({ stageToken: token })
      toast.success(t(update ? "settingsAgents.plugins.ext.toast.updated" : "settingsAgents.plugins.ext.toast.installed")); setStaged(null); refresh()
      const id = (result as { id?: unknown } | undefined)?.id
      if (typeof id === "string") onInstalled?.(id)
    } catch { /* toasted */ }
  }
  const oneClick = async (id: string) => {
    setInstantId(id)
    try { const result = await inspect.mutateAsync({ source: { kind: "recommended", id } }); await doInstall(result.stageToken, false) } catch { /* toasted */ } finally { setInstantId(null) }
  }
  const preview = async (source: Source) => { try { setStaged((await inspect.mutateAsync({ source })) as InspectResult) } catch { /* toasted */ } }
  const plugins = (list.data ?? []) as unknown as ExtPluginView[]
  // A recommended plugin that is installed is the card above, not a second one.
  const items = (recommended.data ?? []).filter((item) => !item.installed)
  return (
    <div className="ext-view" data-ext-view>
      {mode === "all" && <section className="ext-section" aria-label={t("settingsAgents.plugins.ext.listTitle")}>
        <h3 className="ext-section-title">{t("settingsAgents.plugins.ext.listTitle")}</h3>
        {list.isLoading ? <SettingsStatus tone="busy">{t("settingsAgents.plugins.ext.loading")}</SettingsStatus>
          : plugins.length === 0 ? <p className="settings-group-note" data-ext-empty>{t("settingsAgents.plugins.ext.empty")}</p>
          : <div className="ext-grid">{plugins.map((plugin) => <ExtPluginCard key={plugin.id} plugin={plugin} onChanged={refresh} />)}</div>}
      </section>}
      {items.length > 0 && (
        <section className="ext-section" aria-label={t("settingsAgents.plugins.ext.recommended")}>
          <h3 className="ext-section-title">{t("settingsAgents.plugins.ext.recommended")}</h3>
          <div className="plugin-catalog-grid">
            {items.map((item) => <RecommendedCard key={item.id} item={item} busy={instantId === item.id || inspect.isPending || install.isPending} onInstall={() => void oneClick(item.id)} onPreview={() => void preview({ kind: "recommended", id: item.id })} />)}
          </div>
        </section>
      )}
      <section className="ext-section" aria-label={t("settingsAgents.plugins.ext.addTitle")}>
        {mode === "all" && <h3 className="ext-section-title">{t("settingsAgents.plugins.ext.addTitle")}</h3>}
        <AddByLink busy={inspect.isPending && !instantId} onSource={(source) => void preview(source)} />
      </section>
      <InspectDialog result={staged} busy={install.isPending} onInstall={() => staged && void doInstall(staged.stageToken, !!staged.existing)} onClose={() => setStaged(null)} />
    </div>
  )
}
