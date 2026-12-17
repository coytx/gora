/**
 * The catalog view of the «Плагины» tab: a searchable list of cards with
 * category chips and one-click install. An install is visible from the click
 * to its end: the card's button says «Устанавливается…», then «Установлен» or
 * the error with its reason, and a result panel says what was added, where it
 * works and how to turn it off. What is installed is the other view of the tab,
 * read from the same answer as the states here (plugins-state.ts).
 */
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { AlertCircle, Check, Download, Key, Loader2, RefreshCw, Search, Trash2, X } from "../../../icons/gora"
import { SettingsStatus, type SettingsStatusTone } from "../../../features/settings/settings-layout"
import { useLocale, useT } from "../../../lib/i18n"
import { intlLocale } from "../../../../shared/i18n"
import { trpc } from "../../../lib/trpc"
import { Button } from "../../ui/button"
import { IconAction } from "../../ui/icon-action"
import { confirmDialog } from "../../ui/confirm-dialog"
import { CATALOG_CATEGORIES, engineNotes, entryContents, entryDescription, installDisclosure, type CatalogEntry, type EntryContents } from "../../../../shared/plugin-catalog"
import { installedIdOfCatalog, type InstalledPlugin, type ServerHealth } from "../../../../shared/plugin-installed"
import { shownCatalogState, statusOfPlugin, toolsCount, type CatalogState, type TrackedInstall } from "./plugins-model"
import { useInstallTracker, usePluginsOverview, type StatusEntry } from "./plugins-state"

const PAGE = 48
const TONES: Record<CatalogState, SettingsStatusTone> = { absent: "neutral", installed: "ok", outdated: "warning", conflict: "warning", installing: "busy", removing: "busy", error: "error" }
const STATE_KEYS: Record<Exclude<CatalogState, "absent">, string> = {
  installed: "settingsAgents.plugins.catalog.state.installed",
  outdated: "settingsAgents.plugins.catalog.state.outdated",
  conflict: "settingsAgents.plugins.catalog.state.conflict",
  installing: "settingsAgents.plugins.catalog.state.installing",
  removing: "settingsAgents.plugins.catalog.state.removing",
  error: "settingsAgents.plugins.catalog.state.error",
}
const ERROR_KEYS: Record<string, string> = {
  "cli-missing": "settingsAgents.plugins.catalog.error.cliMissing",
  network: "settingsAgents.plugins.catalog.error.network",
  symlink: "settingsAgents.plugins.catalog.error.symlink",
  refused: "settingsAgents.plugins.catalog.error.refused",
  failed: "settingsAgents.plugins.catalog.error.failed",
}
const PART_KEYS: Array<[ "skills" | "commands" | "agents" | "mcp" | "hooks", string]> = [
  ["skills", "settingsAgents.plugins.catalog.parts.skills"],
  ["commands", "settingsAgents.plugins.catalog.parts.commands"],
  ["agents", "settingsAgents.plugins.catalog.parts.agents"],
  ["mcp", "settingsAgents.plugins.catalog.parts.mcp"],
  ["hooks", "settingsAgents.plugins.catalog.parts.hooks"],
]

/** The reason of a failed install in the owner's words; the server's own detail follows when it says more than the code. */
export function useErrorReason() {
  const t = useT()
  return (error: { code: string; detail: string } | undefined, refused?: string): string | null => {
    if (!error) return refused ?? null
    const text = t(ERROR_KEYS[error.code] ?? ERROR_KEYS.failed)
    // Paths of the server are nobody's business on this screen.
    const detail = (error.code === "refused" || error.code === "failed") ? error.detail.replace(/(^|\s)\/[^\s:"']+/g, "$1…").trim() : ""
    return detail ? `${text} (${detail})` : text
  }
}

/** Asks before an install that runs code: what it brings, or that this is not known. */
export function useConfirmInstall() {
  const t = useT()
  return async (entry: CatalogEntry): Promise<boolean> => {
    const disclosure = installDisclosure(entry)
    if (!disclosure.runsCode) return true
    const lines = [disclosure.unknown
      ? t("settingsAgents.plugins.catalog.installUnknown")
      : t("settingsAgents.plugins.catalog.installKnown", { hooks: disclosure.hooks, mcp: disclosure.mcp, commands: disclosure.commands, skills: disclosure.skills, agents: disclosure.agents })]
    if (disclosure.servers.length) lines.push(t("settingsAgents.plugins.catalog.installServers", { servers: disclosure.servers.join(", ") }))
    return confirmDialog({
      title: t("settingsAgents.plugins.catalog.installTitle", { name: entry.name }),
      description: lines.join(" "),
      confirmText: t("settingsAgents.plugins.catalog.install"),
    })
  }
}

export function useRemoveCatalogEntry(refetch: () => unknown) {
  const t = useT()
  const remove = trpc.plugins.catalogRemove.useMutation({ onSettled: () => refetch(), onError: (error) => toast.error(t("settingsAgents.plugins.catalog.removeFailed"), { description: error.message }) })
  return async (entry: CatalogEntry) => {
    const ok = await confirmDialog({
      title: t("settingsAgents.plugins.catalog.removeTitle", { name: entry.name }),
      description: t("settingsAgents.plugins.catalog.removeDescription"),
      confirmText: t("settingsAgents.plugins.catalog.remove"),
      destructive: true,
    })
    if (ok) remove.mutate({ id: entry.id })
  }
}

/**
 * What the plugin brings, in one line, and one line on where it works: «Работает во всех агентах», with «· есть ограничения»
 * when there are any (hooks before an ACP agent's tools, hook rules that read the transcript, hooks or servers Gora cannot run).
 * The limits themselves are in the plugin's detail panel, not on the card.
 */
function ContentsLine({ contents, missing }: { contents: EntryContents | undefined; missing?: string[] }) {
  const t = useT()
  if (!contents) return <span className="plugin-card-engines" data-plugin-contents="unknown">{t("settingsAgents.plugins.catalog.contentsUnknown")}</span>
  const parts = PART_KEYS.filter(([key]) => contents[key] > 0).map(([key, label]) => t(label, { count: contents[key] }))
  // Hook files that Gora does not run (prompt, agent or background hooks, other events) are said so, never counted.
  if (contents.hooksUnsupported) parts.push(t("settingsAgents.plugins.catalog.parts.hooksUnsupported"))
  if (contents.hooksSkipped) parts.push(t("settingsAgents.plugins.catalog.parts.hooksSkipped", { count: contents.hooksSkipped }))
  if (contents.mcpSkipped) parts.push(t("settingsAgents.plugins.catalog.parts.mcpSkipped", { count: contents.mcpSkipped }))
  const limited = engineNotes(contents).length > 0 || Boolean(contents.hooksSkipped || contents.mcpSkipped)
  return (
    <span className="plugin-card-engines" data-plugin-contents={parts.length ? "known" : "empty"}>
      {parts.join(" · ")}
      <span className="plugin-card-universal" data-plugin-universal="true" data-plugin-limits={limited} title={limited ? t("settingsAgents.plugins.catalog.limitsHint") : undefined}>{t(limited ? "settingsAgents.plugins.catalog.allAgentsLimits" : "settingsAgents.plugins.catalog.allAgents")}</span>
      {missing && missing.length > 0
        ? <span className="plugin-card-setup" data-plugin-missing={missing.join(",")}>{t("settingsAgents.plugins.catalog.missingVariables", { names: missing.join(", ") })}</span>
        : contents.variables?.length ? <span className="plugin-card-setup" data-plugin-variables={contents.variables.join(",")}>{t("settingsAgents.plugins.catalog.willNeedVariables", { names: contents.variables.join(", ") })}</span> : null}
    </span>
  )
}

/**
 * The one action of a card or a detail panel, as the state of the install: «Установить», «Устанавливается…» (from the
 * click), «Установлен» (opens it in «Установленные»), «Обновить», or «Повторить» next to the error.
 */
export function InstallAction({ state, onInstall, onOpenInstalled }: { state: CatalogState; onInstall: () => void; onOpenInstalled?: () => void }) {
  const t = useT()
  if (state === "installing" || state === "removing") {
    return <Button size="sm" variant="outline" className="gap-2 plugin-busy-button" disabled data-plugin-action={state}><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />{t(state === "installing" ? "settingsAgents.plugins.unified.button.installing" : "settingsAgents.plugins.unified.button.removing")}</Button>
  }
  if (state === "installed") {
    return <Button size="sm" variant="ghost" className="gap-2 plugin-installed-button" data-plugin-action="installed" disabled={!onOpenInstalled} title={onOpenInstalled ? t("settingsAgents.plugins.catalog.detail.openInstalled") : undefined} onClick={onOpenInstalled}><Check aria-hidden="true" className="h-4 w-4" />{t("settingsAgents.plugins.unified.button.installed")}</Button>
  }
  if (state === "outdated" || state === "error") {
    return <Button size="sm" variant="outline" className="gap-2" data-plugin-action={state} onClick={onInstall}><RefreshCw aria-hidden="true" className="h-4 w-4" />{t(state === "outdated" ? "settingsAgents.plugins.unified.button.update" : "settingsAgents.plugins.unified.button.retry")}</Button>
  }
  return <Button size="sm" className="gap-2" data-plugin-action={state} disabled={state === "conflict"} onClick={onInstall}><Download aria-hidden="true" className="h-4 w-4" />{t("settingsAgents.plugins.unified.button.install")}</Button>
}

function PluginCard({ entry, status, tracked, onInstall, onRemove, onOpen, onOpenInstalled }: {
  entry: CatalogEntry
  status: StatusEntry
  tracked?: TrackedInstall
  onInstall: () => void
  onRemove: () => void
  /** Opens the plugin's detail panel: a click anywhere on the card outside its own buttons, or Enter on the focused card. */
  onOpen: () => void
  onOpenInstalled?: () => void
}) {
  const t = useT()
  const locale = useLocale()
  const reason = useErrorReason()
  const state = shownCatalogState(status.state, tracked)
  const busy = state === "installing" || state === "removing"
  const disclosure = installDisclosure(entry)
  const errorText = state === "error" ? reason(status.error, tracked?.refused) : null
  return (
    <article
      className="settings-card plugin-card" data-plugin-id={entry.id} data-plugin-state={state} tabIndex={0} role="group" aria-label={entry.name}
      onClick={(event) => { if (!(event.target as HTMLElement).closest("button, a, input, [role=button]")) onOpen() }}
      onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) onOpen() }}
    >
      <header className="plugin-card-head">
        <h3 className="plugin-card-name" title={entry.name}>{entry.name}</h3>
      </header>
      {(disclosure.runsCode || entry.needsKey || (status.missingVariables?.length ?? 0) > 0) && (
        <div className="plugin-card-badges">
          {disclosure.runsCode && <span className="plugin-card-key" data-plugin-runs-code title={t("settingsAgents.plugins.catalog.runsCodeHint")}>{t("settingsAgents.plugins.catalog.runsCode")}</span>}
          {entry.needsKey && <span className="plugin-card-key" title={t("settingsAgents.plugins.catalog.needsKeyHint")}><Key aria-hidden="true" className="h-3.5 w-3.5" />{t("settingsAgents.plugins.catalog.needsKey")}</span>}
          {(status.missingVariables?.length ?? 0) > 0 && <span className="plugin-card-key plugin-card-needs-setup" data-plugin-needs-setup>{t("settingsAgents.plugins.catalog.needsSetup")}</span>}
        </div>
      )}
      <p className="plugin-card-description">{entryDescription(entry, locale)}</p>
      <ContentsLine contents={status.contents ?? entryContents(entry)} missing={status.missingVariables} />
      {errorText && <p className="plugin-card-error" role="alert" data-plugin-error><AlertCircle aria-hidden="true" className="h-3.5 w-3.5" /><span>{t("settingsAgents.plugins.unified.button.error", { reason: errorText })}</span></p>}
      {state === "conflict" && <p className="settings-group-note">{t("settingsAgents.plugins.catalog.conflictHint")}</p>}
      <footer className="plugin-card-foot">
        {(state === "outdated" || state === "conflict") && <SettingsStatus tone={TONES[state]}>{t(STATE_KEYS[state])}</SettingsStatus>}
        <span className="plugin-card-actions">
          {(state === "installed" || state === "outdated" || state === "error") && status.state !== "absent" && (
            <IconAction label={t("settingsAgents.plugins.catalog.remove")} danger disabled={busy} onClick={onRemove}><Trash2 aria-hidden="true" className="h-4 w-4" /></IconAction>
          )}
          <InstallAction state={state} onInstall={onInstall} onOpenInstalled={onOpenInstalled} />
        </span>
      </footer>
    </article>
  )
}

/** One part of what an install added, in words: «MCP-сервер github», «навык frontend-design». */
function addedParts(t: ReturnType<typeof useT>, plugin: InstalledPlugin): string {
  const parts = [
    ...plugin.servers.map((server) => t("settingsAgents.plugins.unified.result.server", { name: server.name })),
    ...plugin.skills.slice(0, 4).map((skill) => t("settingsAgents.plugins.unified.result.skill", { name: skill })),
    ...(plugin.skills.length > 4 ? [`+${plugin.skills.length - 4}`] : []),
    ...(plugin.counts.commands ? [t("settingsAgents.plugins.unified.parts.commands", { count: plugin.counts.commands })] : []),
    ...(plugin.counts.agents ? [t("settingsAgents.plugins.unified.parts.agents", { count: plugin.counts.agents })] : []),
    ...(plugin.counts.hooks ? [t("settingsAgents.plugins.unified.parts.hooks", { count: plugin.counts.hooks })] : []),
  ]
  return parts.join(", ")
}

/**
 * What an install ended with, said once and in one place: the name, what was added (its servers, skills, commands), where
 * it works, how to turn it off, and what is left to do when a server wants a sign-in. A failure says its reason and offers
 * to try again.
 */
export function InstallResult({ entry, tracked, status, plugin, health, onOpen, onRetry, onDismiss }: {
  entry: CatalogEntry
  tracked: TrackedInstall
  status: StatusEntry | undefined
  /** The installed row of this entry, when the install is done. */
  plugin: InstalledPlugin | undefined
  health: Readonly<Record<string, ServerHealth | undefined>>
  onOpen?: () => void
  onRetry: () => void
  onDismiss: () => void
}) {
  const t = useT()
  const reason = useErrorReason()
  if (tracked.phase !== "done" && tracked.phase !== "failed") return null
  const failed = tracked.phase === "failed"
  const state = plugin ? statusOfPlugin(plugin, health) : null
  const added = plugin ? addedParts(t, plugin) : ""
  const tools = plugin ? toolsCount(plugin, health) : 0
  return (
    <section className="plugin-result" data-plugin-result={entry.id} data-plugin-result-state={failed ? "failed" : "done"} role="status" aria-live="polite">
      <span className="plugin-result-mark" data-tone={failed ? "error" : "ok"} aria-hidden="true">{failed ? <AlertCircle className="h-4 w-4" /> : <Check className="h-4 w-4" />}</span>
      <div className="plugin-result-copy">
        <p className="plugin-result-title">{t(failed ? "settingsAgents.plugins.unified.result.failed" : "settingsAgents.plugins.unified.result.installed", { name: entry.name })}</p>
        {failed
          ? <p className="plugin-result-line">{t("settingsAgents.plugins.unified.result.reason", { reason: reason(status?.error, tracked.refused) ?? t(ERROR_KEYS.failed) })}</p>
          : <>
              <p className="plugin-result-line">{added ? t("settingsAgents.plugins.unified.result.added", { parts: added }) : t("settingsAgents.plugins.unified.result.addedNothing")}{tools > 0 ? ` · ${t("settingsAgents.plugins.unified.parts.tools", { count: tools })}` : ""}</p>
              <p className="plugin-result-line plugin-result-quiet">{t("settingsAgents.plugins.unified.result.where")} · {t("settingsAgents.plugins.unified.result.how")}</p>
              {state === "needs-auth" && <p className="plugin-result-line plugin-result-warn">{t("settingsAgents.plugins.unified.result.needsAuth")}</p>}
              {state === "needs-setup" && plugin && <p className="plugin-result-line plugin-result-warn">{t("settingsAgents.plugins.unified.result.needsSetup", { names: plugin.missingVariables.join(", ") })}</p>}
            </>}
      </div>
      <div className="plugin-result-actions">
        {failed
          ? <Button size="sm" variant="outline" className="gap-2" onClick={onRetry}><RefreshCw aria-hidden="true" className="h-4 w-4" />{t("settingsAgents.plugins.unified.result.retry")}</Button>
          : onOpen && <Button size="sm" variant="outline" onClick={onOpen}>{t("settingsAgents.plugins.unified.result.open")}</Button>}
        <IconAction label={t("settingsAgents.plugins.unified.result.dismiss")} onClick={onDismiss}><X aria-hidden="true" className="h-4 w-4" /></IconAction>
      </div>
    </section>
  )
}

/**
 * The detail panel of a catalog entry, opened from its card: the description, where it comes from, what it brings, the limits
 * that apply (the card keeps one line), the settings it will need, and the same install, update and remove actions as the card.
 */
export function CatalogDetail({ entry, status, tracked, onBack, onInstall, onRemove, onOpenInstalled }: {
  entry: CatalogEntry
  status: StatusEntry
  tracked?: TrackedInstall
  onBack: () => void
  onInstall: () => void
  onRemove: () => void
  onOpenInstalled?: (source: string) => void
}) {
  const t = useT()
  const locale = useLocale()
  const contents = status.contents ?? entryContents(entry)
  const notes = engineNotes(contents)
  const reason = useErrorReason()
  const state = shownCatalogState(status.state, tracked)
  const busy = state === "installing" || state === "removing"
  const installed = state === "installed" || state === "outdated"
  const errorText = state === "error" ? reason(status.error, tracked?.refused) : null
  return (
    <section className="plugin-detail" data-plugin-detail={entry.id}>
      <button type="button" className="settings-collection-back plugin-detail-back" onClick={onBack}>{t("settingsAgents.plugins.catalog.detail.back")}</button>
      <h2 className="plugin-detail-name">{entry.name}</h2>
      <p>{entryDescription(entry, locale)}</p>
      <ContentsLine contents={contents} missing={status.missingVariables} />
      {notes.includes("acp-pre-tool-hook") && <p className="settings-group-note" data-plugin-hook-note>{t("settingsAgents.plugins.catalog.hooksAcpNote")}</p>}
      {notes.includes("no-transcript") && <p className="settings-group-note" data-plugin-transcript-note>{t("settingsAgents.plugins.catalog.hooksTranscriptNote")}</p>}
      {(contents?.hooksSkipped ?? 0) > 0 && <p className="settings-group-note">{t("settingsAgents.plugins.hooksSkipped", { count: contents!.hooksSkipped! })}</p>}
      <dl className="settings-kv plugin-detail-facts">
        <dt>{t("settingsAgents.plugins.catalog.detail.source")}</dt><dd className="settings-collection-mono">{entry.repo}</dd>
        {entry.version && <><dt>{t("settingsAgents.plugins.catalog.detail.version")}</dt><dd className="settings-collection-mono">{entry.version}</dd></>}
        <dt>{t("settingsAgents.plugins.catalog.detail.commit")}</dt><dd className="settings-collection-mono">{entry.commit.slice(0, 12)}</dd>
        {entry.author && <><dt>{t("settingsAgents.plugins.catalog.detail.author")}</dt><dd>{entry.author}</dd></>}
        {entry.license && <><dt>{t("settingsAgents.plugins.catalog.detail.license")}</dt><dd>{entry.license}</dd></>}
        {entry.homepage && <><dt>{t("settingsAgents.plugins.catalog.detail.homepage")}</dt><dd><a href={entry.homepage} target="_blank" rel="noopener noreferrer" className="settings-collection-mono underline underline-offset-4">{entry.homepage}</a></dd></>}
      </dl>
      {errorText && <p className="plugin-card-error" role="alert" data-plugin-error><AlertCircle aria-hidden="true" className="h-3.5 w-3.5" /><span>{t("settingsAgents.plugins.unified.button.error", { reason: errorText })}</span></p>}
      <div className="plugin-card-actions plugin-detail-actions">
        <InstallAction state={state} onInstall={onInstall} onOpenInstalled={installed && onOpenInstalled ? () => onOpenInstalled(installedIdOfCatalog(entry)) : undefined} />
        {(installed || state === "error") && status.state !== "absent" && <IconAction label={t("settingsAgents.plugins.catalog.remove")} danger disabled={busy} onClick={onRemove}><Trash2 aria-hidden="true" className="h-4 w-4" /></IconAction>}
      </div>
    </section>
  )
}

export function PluginCatalogView({ runtimeReady, onOpenInstalled }: { runtimeReady: boolean; /** Opens a row of «Установленные» by its id (`plugin:…`, `catalog:…`). */ onOpenInstalled?: (id: string) => void }) {
  const t = useT()
  const locale = useLocale()
  const catalog = trpc.plugins.catalog.useQuery(undefined, { enabled: runtimeReady, staleTime: 10 * 60 * 1000 })
  const { status, installed, refetch, updatedAt } = usePluginsOverview(runtimeReady)
  const { tracked, start, dismiss } = useInstallTracker(status, refetch, updatedAt)
  const utils = trpc.useUtils()
  // What an install ended with is told with the plugin's real state: do its servers answer, is a sign-in left to do.
  const results = Object.entries(tracked).filter(([, item]) => item.phase === "done" || item.phase === "failed").sort((a, b) => b[1].at - a[1].at).slice(0, 3)
  const resultPlugins = results.flatMap(([id]) => installed.filter((plugin) => plugin.catalogId === id))
  const health = trpc.plugins.installedHealth.useQuery(undefined, {
    enabled: runtimeReady && resultPlugins.some((plugin) => plugin.servers.some((server) => !server.hub)),
    refetchInterval: (query: { state: { data: unknown } }) => (Object.values((query.state.data ?? {}) as Record<string, ServerHealth>).some((item) => item.status === "checking") ? 1500 : false),
  })
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<string>("all")
  const [shown, setShown] = useState(PAGE)
  const [openId, setOpenId] = useState<string | null>(null)
  const refresh = trpc.plugins.catalogRefresh.useMutation({
    onSuccess: async (result) => { toast.success(t("settingsAgents.plugins.catalog.refreshed", { count: result.count })); await utils.plugins.catalog.invalidate(); await refetch() },
    onError: (error) => toast.error(t("settingsAgents.plugins.catalog.refreshFailed"), { description: error.message }),
  })
  const askRemove = useRemoveCatalogEntry(refetch)
  const confirmInstall = useConfirmInstall()
  useEffect(() => setShown(PAGE), [query, category])

  const items = catalog.data?.items ?? []
  const categories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const { entry } of items) counts.set(entry.category, (counts.get(entry.category) ?? 0) + 1)
    return CATALOG_CATEGORIES.filter((name) => counts.has(name)).map((name) => ({ name, count: counts.get(name)! }))
  }, [items])
  const installedCount = items.filter(({ entry }) => ["installed", "outdated"].includes(status[entry.id]?.state ?? "")).length

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const qDash = q.replace(/ /g, "-")
    return items.filter(({ entry }) => {
      const state = status[entry.id]?.state
      if (category === "installed" ? !(state === "installed" || state === "outdated") : category !== "all" && entry.category !== category) return false
      if (!q) return true
      return [entry.name, entry.descriptionEn, entry.descriptionRu ?? "", entry.author ?? ""].some((text) => text.toLowerCase().includes(q) || text.toLowerCase().includes(qDash))
    })
  }, [items, status, query, category])

  if (catalog.isLoading) return <SettingsStatus tone="busy" className="px-2 py-1">{t("settingsAgents.shared.loading")}</SettingsStatus>
  const open = openId ? items.find(({ entry }) => entry.id === openId)?.entry : undefined
  if (open) {
    return <CatalogDetail entry={open} status={status[open.id] ?? { state: "absent" }} tracked={tracked[open.id]} onBack={() => setOpenId(null)} onOpenInstalled={onOpenInstalled}
      onInstall={() => void confirmInstall(open).then((ok) => { if (ok) start(open.id) })} onRemove={() => void askRemove(open)} />
  }
  return (
    <div className="plugin-catalog" data-plugin-catalog>
      <div className="plugin-catalog-toolbar">
        <label className="plugin-catalog-search">
          <Search aria-hidden="true" className="h-4 w-4" />
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("settingsAgents.plugins.catalog.searchPlaceholder")} aria-label={t("settingsAgents.plugins.catalog.searchLabel")} />
        </label>
        <span className="plugin-catalog-meta">{t("settingsAgents.plugins.catalog.updatedAt", { date: new Date(catalog.data?.generatedAt ?? Date.now()).toLocaleDateString(intlLocale(locale)) })}</span>
        <Button size="sm" className="gap-2" variant="outline" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
          {refresh.isPending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <RefreshCw aria-hidden="true" className="h-4 w-4" />}
          {t("settingsAgents.plugins.catalog.refresh")}
        </Button>
      </div>
      <div className="plugin-catalog-chips" role="group" aria-label={t("settingsAgents.plugins.catalog.categories")}>
        <button type="button" className="plugin-chip" aria-pressed={category === "all"} onClick={() => setCategory("all")}>{t("settingsAgents.plugins.catalog.all")} <span>{items.length}</span></button>
        <button type="button" className="plugin-chip" aria-pressed={category === "installed"} onClick={() => setCategory("installed")}>{t("settingsAgents.plugins.catalog.installedChip")} <span>{installedCount}</span></button>
        {categories.map(({ name, count }) => (
          <button key={name} type="button" className="plugin-chip" aria-pressed={category === name} onClick={() => setCategory(name)}>{t(`settingsAgents.plugins.catalog.categoryNames.${name === "other" ? "misc" : name}`)} <span>{count}</span></button>
        ))}
      </div>
      {results.length > 0 && <div className="plugin-results" data-plugin-results>{results.map(([id, item]) => {
        const entry = items.find((candidate) => candidate.entry.id === id)?.entry
        if (!entry) return null
        const plugin = installed.find((candidate) => candidate.catalogId === id)
        return <InstallResult key={id} entry={entry} tracked={item} status={status[id]} plugin={plugin} health={(health.data ?? {}) as Record<string, ServerHealth>}
          onOpen={onOpenInstalled ? () => onOpenInstalled(installedIdOfCatalog(entry)) : undefined}
          onRetry={() => start(id)} onDismiss={() => dismiss(id)} />
      })}</div>}
      {filtered.length === 0 ? (
        <p className="settings-group-note">{t("settingsAgents.shared.nothingFound")}</p>
      ) : (
        <div className="plugin-catalog-grid">
          {filtered.slice(0, shown).map(({ entry }) => (
            <PluginCard key={entry.id} entry={entry} status={status[entry.id] ?? { state: "absent" }} tracked={tracked[entry.id]}
              onInstall={() => void confirmInstall(entry).then((ok) => { if (ok) start(entry.id) })} onRemove={() => void askRemove(entry)} onOpen={() => setOpenId(entry.id)}
              onOpenInstalled={onOpenInstalled ? () => onOpenInstalled(installedIdOfCatalog(entry)) : undefined} />
          ))}
        </div>
      )}
      {filtered.length > shown && <div className="plugin-catalog-more"><Button variant="outline" size="sm" onClick={() => setShown((count) => count + PAGE)}>{t("settingsAgents.plugins.catalog.showMore", { count: filtered.length - shown })}</Button></div>}
    </div>
  )
}
