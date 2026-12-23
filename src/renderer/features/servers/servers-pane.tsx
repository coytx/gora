import { useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { trpc, trpcClient } from "../../lib/trpc"
import { translate, useT } from "../../lib/i18n"
import { Button } from "../../components/ui/button"
import { IconAction } from "../../components/ui/icon-action"
import { Loader2, Pencil, PlugZap, Plus, Trash2 } from "../../icons/gora"
import type { ServerRecord } from "../../../main/lib/servers/types"
import { settingsServersSidebarWidthAtom } from "../agents/atoms"
import { useListKeyboardNav } from "../../components/dialogs/settings-tabs/use-list-keyboard-nav"
import { CollectionDetail, CollectionEmpty, CollectionListEmpty, CollectionGroup, CollectionItem, CollectionList, SettingsCollectionFrame } from "../settings/settings-collection"
import { SettingsGroup, SettingsRow, SettingsSection, SettingsStatus, type SettingsStatusTone } from "../settings/settings-layout"
import { ServerForm } from "./server-form"
import { ServerProjectsSection } from "./server-projects-section"
import { serverStatusLabel, StatusDot, useServersLive } from "./server-status"
import { confirmDialog } from "../../components/ui/confirm-dialog"
import { sweepOtherTranscriptCaches } from "../agents/lib/transcript-lifecycle"
import { getProfileKey } from "../../lib/runtime-target"

const msg = (e: unknown) => (e instanceof Error ? e.message : translate("settings.servers.operationFailed"))
const STATUS_TONE: Record<ServerRecord["status"], SettingsStatusTone> = {
  unknown: "neutral", reachable: "ok", unreachable: "error", "auth-failed": "error",
  "host-key-changed": "error", "host-key-unpinned": "warning", "secret-unavailable": "warning",
}

export function ServersPane() {
  const t = useT()
  useServersLive()
  const utils = trpc.useUtils()
  const list = trpc.servers.list.useQuery()
  const servers = list.data ?? []
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [mode, setMode] = useState<"view" | "new" | "edit">("view")
  const [testing, setTesting] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const searchInputRef = useRef<HTMLInputElement>(null)
  const selected: ServerRecord | undefined = servers.find(s => s.id === selectedId) ?? servers[0]

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return servers
    return servers.filter(s => s.name.toLowerCase().includes(q) || (s.host ?? "").toLowerCase().includes(q) || s.username.toLowerCase().includes(q))
  }, [servers, searchQuery])
  const { containerRef: listRef, onKeyDown: listKeyDown } = useListKeyboardNav({
    items: filtered.map(s => s.id),
    selectedItem: selected?.id ?? null,
    onSelect: (id) => { setSelectedId(id); setMode("view") },
  })

  const test = async (s: ServerRecord) => {
    setTesting(true)
    try {
      const r = await trpcClient.servers.test.mutate({ id: s.id })
      if (r.ok) toast.success(t("settings.servers.pane.available"))
      else toast.error(r.detail)
    } catch (e) { toast.error(msg(e)) } finally { setTesting(false); void utils.servers.list.invalidate() }
  }
  const remove = async (s: ServerRecord) => {
    if (!(await confirmDialog({ title: t("settings.servers.pane.deleteTitle", { name: s.name }), description: t("settings.servers.pane.deleteDescription"), confirmText: t("common.delete"), destructive: true }))) return
    try { await trpcClient.servers.remove.mutate({ id: s.id }); void sweepOtherTranscriptCaches(getProfileKey()).catch(() => {}); setSelectedId(null); void utils.servers.list.invalidate() }
    catch (e) { toast.error(msg(e)) }
  }

  const hasDetail = mode !== "view" || Boolean(selected)
  const selectionKey = mode === "new" ? "new" : selected ? `${selected.id}:${mode}` : null

  return (
    <SettingsCollectionFrame selected={hasDetail} selectionKey={selectionKey} list={
      <CollectionList
        widthAtom={settingsServersSidebarWidthAtom}
        search={{ inputRef: searchInputRef, value: searchQuery, onChange: setSearchQuery, placeholder: t("settings.servers.pane.searchPlaceholder"), label: t("settings.servers.pane.searchLabel"), onKeyDown: listKeyDown }}
        actions={servers.length > 0 ? <Button variant="ghost" size="icon" aria-label={t("settings.servers.pane.add")} title={t("settings.servers.pane.add")} onClick={() => setMode("new")}><Plus /></Button> : undefined}
        listRef={listRef}
        onKeyDown={listKeyDown}
      >
        {list.isLoading ? (
          <SettingsStatus tone="busy" className="px-2 py-1">{t("settings.servers.pane.loading")}</SettingsStatus>
        ) : servers.length === 0 ? (
          <CollectionListEmpty>{t("settingsAgents.shared.listEmpty")}</CollectionListEmpty>
        ) : filtered.length === 0 ? (
          <CollectionEmpty title={t("settings.servers.pane.noResults")} description={t("settings.servers.pane.noResultsHint")} />
        ) : (
          <CollectionGroup>
            {filtered.map(s => (
              <CollectionItem key={s.id} id={s.id} selected={selected?.id === s.id && mode !== "new"} onSelect={(id) => { setSelectedId(id); setMode("view") }}
                leading={<StatusDot status={s.status} />} title={s.name} subtitle={s.host ?? "—"} />
            ))}
          </CollectionGroup>
        )}
      </CollectionList>
    }>
      {mode === "new" && <ServerForm server={null} others={servers} onCancel={() => setMode("view")} onSaved={(id) => { setSelectedId(id); setMode("view") }} />}
      {mode === "edit" && selected && <ServerForm key={selected.id} server={selected} others={servers} onCancel={() => setMode("view")} onSaved={() => setMode("view")} />}
      {mode === "view" && selected && (
        <CollectionDetail
          title={selected.name}
          description={<span className="settings-collection-mono">{selected.username}@{selected.host ?? "—"}:{selected.sshPort}</span>}
          actions={<>
            <IconAction label={testing ? t("settings.servers.pane.testing") : t("settings.servers.pane.test")} disabled={testing} onClick={() => test(selected)}>{testing ? <Loader2 className="animate-spin" /> : <PlugZap />}</IconAction>
            <IconAction label={t("settings.servers.pane.edit")} onClick={() => setMode("edit")}><Pencil /></IconAction>
            <IconAction label={t("common.delete")} danger onClick={() => remove(selected)}><Trash2 /></IconAction>
          </>}
        >
          <SettingsSection title={t("settings.servers.pane.connection")}>
            <SettingsGroup>
              <SettingsRow label={t("settings.servers.pane.state")} description={selected.statusDetail || undefined}>
                <SettingsStatus tone={STATUS_TONE[selected.status] ?? "neutral"}>{serverStatusLabel(selected.status, t)}</SettingsStatus>
              </SettingsRow>
              <SettingsRow label={t("settings.servers.pane.sshKey")}>{selected.hasPrivateKey ? <span className="settings-collection-mono">{selected.keyFingerprint ?? t("settings.servers.pane.keySaved")}</span> : <span className="text-caption text-muted-foreground">{t("settings.servers.pane.notSet")}</span>}</SettingsRow>
              <SettingsRow label={t("settings.servers.pane.hostKey")}>{selected.hostKeyFingerprints.length ? <span className="settings-collection-mono">{selected.hostKeyFingerprints.join(", ")}</span> : <span className="text-caption text-muted-foreground">{t("settings.servers.pane.notVerified")}</span>}</SettingsRow>
              {selected.viaServerId && <SettingsRow label={t("settings.servers.pane.via")}><span>{servers.find(s => s.id === selected.viaServerId)?.name ?? selected.viaServerId}</span></SettingsRow>}
            </SettingsGroup>
          </SettingsSection>
          <ServerProjectsSection serverId={selected.id} />
        </CollectionDetail>
      )}
      {mode === "view" && !selected && (
        <CollectionDetail>
          <CollectionEmpty title={t("settings.servers.pane.emptyTitle")} description={t("settings.servers.pane.emptyDetail")}>
            <Button variant="outline" size="sm" onClick={() => setMode("new")}><Plus aria-hidden="true" className="h-4 w-4 mr-2" />{t("settings.servers.pane.add")}</Button>
          </CollectionEmpty>
        </CollectionDetail>
      )}
    </SettingsCollectionFrame>
  )
}
