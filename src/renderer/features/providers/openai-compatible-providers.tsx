import { useEffect, useId, useRef, useState } from "react"
import type { OpenAICompatibleModelFilter, OpenAICompatibleProviderInput, PublicOpenAICompatibleProvider } from "../../../shared/openai-compatible"
import { Bot, Plus, RefreshCw } from "../../icons/gora"
import { Button } from "../../components/ui/button"
import { Input } from "../../components/ui/input"
import { Textarea } from "../../components/ui/textarea"
import { Switch } from "../../components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select"
import { translate, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { ProviderCard } from "./provider-card"
import { useSettingsFormDirty } from "../settings/settings-editing"
import { Checkbox } from "../../components/ui/checkbox"
import { SkeletonRows } from "../../components/ui/skeleton-list"
import { LIST_QUERY_OPTIONS } from "../../lib/list-cache"

export type CompatibleDraft = {
  name: string; baseUrl: string; apiKey: string; clearKey: boolean
  modelsText: string; defaultModel: string; enabled: boolean
  /** The new providers page: which of the listed models to offer, and the preset the form started from. Left out, the stored values stay. */
  modelFilter?: OpenAICompatibleModelFilter | null
  presetId?: string | null
}

/** Public metadata and the current write-only draft are the only save inputs. */
export function buildOpenAICompatibleInput(provider: PublicOpenAICompatibleProvider | undefined, draft: CompatibleDraft): OpenAICompatibleProviderInput {
  const name = draft.name.trim()
  const baseUrl = draft.baseUrl.trim()
  const apiKey = draft.apiKey.trim()
  if (!name) throw new Error(translate("settingsGeneral.compatible.errors.nameRequired"))
  let url: URL
  try { url = new URL(baseUrl) } catch { throw new Error(translate("settingsGeneral.compatible.errors.urlInvalid")) }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(translate("settingsGeneral.compatible.errors.urlForbidden"))
  }
  if (provider?.hasApiKey && provider.baseUrl.replace(/\/+$/, "") !== baseUrl.replace(/\/+$/, "") && !apiKey && !draft.clearKey) {
    throw new Error(translate("settingsGeneral.compatible.keyOnUrlChange"))
  }
  const models = [...new Set(draft.modelsText.split(/\r?\n/).map(value => value.trim()).filter(Boolean))]
  if (draft.defaultModel && !models.includes(draft.defaultModel)) throw new Error(translate("settingsGeneral.compatible.errors.defaultModelMissing"))
  return { ...(provider ? { id: provider.id } : {}), name, baseUrl,
    ...(draft.clearKey ? { apiKey: "" } : apiKey ? { apiKey } : {}),
    models, defaultModel: draft.defaultModel || null, enabled: draft.enabled,
    ...(draft.modelFilter !== undefined ? { modelFilter: draft.modelFilter } : {}),
    ...(draft.presetId !== undefined ? { presetId: draft.presetId } : {}) }
}

function ProviderForm({ provider, done, changed }: {
  provider?: PublicOpenAICompatibleProvider
  done?: () => void
  changed: () => Promise<void>
}) {
  const t = useT()
  const utils = trpc.useUtils()
  const save = trpc.openaiCompatible.save.useMutation()
  const remove = trpc.openaiCompatible.remove.useMutation()
  const [name, setName] = useState(provider?.name ?? "")
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "")
  const [apiKey, setApiKey] = useState("")
  const [clearKey, setClearKey] = useState(false)
  const [modelsText, setModelsText] = useState(provider?.models.join("\n") ?? "")
  const [defaultModel, setDefaultModel] = useState(provider?.defaultModel ?? "")
  const [enabled, setEnabled] = useState(provider?.enabled ?? true)
  const [baseline, setBaseline] = useState(() => JSON.stringify([provider?.name ?? "", provider?.baseUrl ?? "", provider?.models.join("\n") ?? "", provider?.defaultModel ?? "", provider?.enabled ?? true]))
  const publicDraft = JSON.stringify([name, baseUrl, modelsText, defaultModel, enabled])
  const dirty = publicDraft !== baseline || Boolean(apiKey.trim()) || clearKey
  const formId = useId()
  useSettingsFormDirty(`compatible-provider-${formId}`, dirty)
  useEffect(() => {
    if (!provider || dirty) return
    setName(provider.name); setBaseUrl(provider.baseUrl); setModelsText(provider.models.join("\n"))
    setDefaultModel(provider.defaultModel ?? ""); setEnabled(provider.enabled)
    setBaseline(JSON.stringify([provider.name, provider.baseUrl, provider.models.join("\n"), provider.defaultModel ?? "", provider.enabled]))
  }, [provider, dirty])
  const [pending, setPending] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const lock = useRef(false)
  const models = [...new Set(modelsText.split(/\r?\n/).map(value => value.trim()).filter(Boolean))]
  const endpointChanged = baseUrl.trim() !== provider?.baseUrl
  const connectionChanged = endpointChanged || Boolean(apiKey.trim()) || clearKey
  const act = async (operation: () => Promise<void>) => {
    if (lock.current) return
    lock.current = true; setPending(true); setError(null); setNotice(null)
    try { await operation() }
    catch (reason) {
      const message = reason instanceof Error ? reason.message : t("settingsGeneral.compatible.errors.requestFailed")
      setError(apiKey ? message.split(apiKey).join(t("settingsGeneral.compatible.hidden")) : message)
    } finally { lock.current = false; setPending(false) }
  }
  const submit = () => void act(async () => {
    await save.mutateAsync(buildOpenAICompatibleInput(provider, { name, baseUrl, apiKey, clearKey, modelsText, defaultModel, enabled }))
    await changed()
    setBaseline(publicDraft); setApiKey(""); setClearKey(false)
    setNotice(t("settingsGeneral.compatible.saved")); done?.()
  })
  const fetchModels = () => void act(async () => {
    if (!provider || connectionChanged) throw new Error(t("settingsGeneral.compatible.errors.saveBeforeFetch"))
    const result = await utils.openaiCompatible.models.fetch({ id: provider.id })
    const found = result.models.map(model => model.id)
    setModelsText([...new Set([...models, ...found])].join("\n"))
    setNotice(result.warning || (result.source === "saved" ? t("settingsGeneral.compatible.savedModelsShown") : t("settingsGeneral.compatible.modelsLoaded", { count: found.length })))
  })
  return <fieldset disabled={pending} className="space-y-3 min-w-0">
    <label className="block space-y-1 text-meta">{t("settingsGeneral.compatible.name")}<Input value={name} onChange={event => setName(event.target.value)} placeholder={t("settingsGeneral.compatible.namePlaceholder")} autoComplete="off" /></label>
    <label className="block space-y-1 text-meta">{t("settingsGeneral.compatible.baseUrl")}<Input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://example.com/v1" autoComplete="off" spellCheck={false} /></label>
    <label className="block space-y-1 text-meta">{t("settingsGeneral.compatible.apiKey")} <span className="text-muted-foreground">{t("settingsGeneral.compatible.apiKeyOptional")}</span>
      <Input type="password" value={apiKey} onChange={event => { setApiKey(event.target.value); setClearKey(false) }} placeholder={provider?.hasApiKey && !clearKey ? t("settingsGeneral.compatible.keySavedPlaceholder") : t("settingsGeneral.compatible.keyPlaceholder")} autoComplete="new-password" spellCheck={false} />
    </label>
    {provider && endpointChanged && <p className="text-meta text-muted-foreground">{t("settingsGeneral.compatible.keyOnUrlChange")}</p>}
    {provider?.hasApiKey && <label className="flex items-center gap-2 text-meta"><Checkbox checked={clearKey} onCheckedChange={checked => { const on = checked === true; setClearKey(on); if (on) setApiKey("") }} />{t("settingsGeneral.compatible.clearKey")}</label>}
    <label className="block space-y-1 text-meta">{t("settingsGeneral.compatible.modelIds")} <span className="text-muted-foreground">{t("settingsGeneral.compatible.modelIdsHint")}</span>
      <Textarea value={modelsText} onChange={event => setModelsText(event.target.value)} rows={4} placeholder="model-id" spellCheck={false} />
    </label>
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" variant="outline" disabled={pending || !provider || connectionChanged} onClick={fetchModels}><RefreshCw className="mr-2 size-4" />{t("settingsGeneral.compatible.fetchModels")}</Button>
      <span className="text-meta text-muted-foreground">{!provider || connectionChanged ? t("settingsGeneral.compatible.saveFirst") : t("settingsGeneral.compatible.manualIds")}</span>
    </div>
    <label className="block space-y-1 text-meta">{t("settingsGeneral.compatible.defaultModel")}
      <Select value={defaultModel ? `model:${defaultModel}` : "none"} onValueChange={value => setDefaultModel(value === "none" ? "" : value.slice(6))} disabled={pending}>
        <SelectTrigger><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="none">{t("settingsGeneral.compatible.pickInChat")}</SelectItem>{[...new Set([...models, ...(defaultModel ? [defaultModel] : [])])].map(id => <SelectItem key={id} value={`model:${id}`}>{id}</SelectItem>)}</SelectContent>
      </Select>
    </label>
    <label className="flex items-center justify-between text-meta">{t("settingsGeneral.compatible.enabled")}<Switch checked={enabled} onCheckedChange={setEnabled} disabled={pending} /></label>
    {error && <p role="alert" className="break-words text-meta text-negative">{error}</p>}
    {notice && <p role="status" className="text-meta text-muted-foreground">{notice}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" onClick={submit} disabled={pending}>{pending ? t("settingsGeneral.compatible.saving") : t("settingsGeneral.compatible.save")}</Button>
      {done && <Button type="button" variant="ghost" size="sm" onClick={done}>{t("common.cancel")}</Button>}
      {provider && <Button type="button" variant="ghost" size="sm" className="text-negative" onClick={() => setConfirmDelete(true)}>{t("settingsGeneral.compatible.remove")}</Button>}
    </div>
    {confirmDelete && provider && <div className="rounded-lg border border-hairline-strong p-3 text-meta">
      <p>{t("settingsGeneral.compatible.removeConfirm")}</p>
      <div className="mt-2 flex gap-2"><Button type="button" size="sm" variant="destructive" onClick={() => void act(async () => { await remove.mutateAsync({ id: provider.id }); await changed() })}>{t("common.delete")}</Button><Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>{t("common.cancel")}</Button></div>
    </div>}
  </fieldset>
}

/** The switch of the full agent for API models (agent-kit): on by default; the environment can force it. */
function AgentKitToggle() {
  const t = useT()
  const utils = trpc.useUtils()
  const state = trpc.openaiCompatible.agentKit.useQuery(undefined, LIST_QUERY_OPTIONS)
  const set = trpc.openaiCompatible.setAgentKit.useMutation({ onSuccess: () => utils.openaiCompatible.agentKit.invalidate() })
  if (!state.data) return null
  const forced = state.data.forcedByEnvironment !== null
  return <div className="space-y-1 rounded-lg border border-hairline-strong p-3">
    <label className="flex items-center justify-between gap-3 text-meta"><span className="font-medium">{t("settingsGeneral.compatible.agentKit.title")}</span>
      <Switch checked={state.data.enabled} disabled={forced || set.isPending} onCheckedChange={enabled => set.mutate({ enabled })} aria-label={t("settingsGeneral.compatible.agentKit.title")} /></label>
    <p className="text-meta text-muted-foreground">{t("settingsGeneral.compatible.agentKit.hint")}</p>
    {state.data.enabled && state.data.searchConfigured && <p className="text-meta text-muted-foreground">{t("settingsGeneral.compatible.agentKit.searchOn")}</p>}
    {state.data.enabled && !state.data.searchConfigured && <p className="text-meta text-muted-foreground">{t("settingsGeneral.compatible.agentKit.searchOff")}</p>}
  </div>
}

export function OpenAICompatibleProviders() {
  const t = useT()
  const providers = trpc.openaiCompatible.list.useQuery(undefined, LIST_QUERY_OPTIONS)
  const utils = trpc.useUtils()
  const [adding, setAdding] = useState(false)
  const changed = async () => { await Promise.all([utils.openaiCompatible.list.invalidate(), utils.openaiCompatible.models.invalidate(), utils.providers.status.invalidate()]) }
  return <section className="space-y-3" aria-label={t("settingsGeneral.compatible.sectionAria")}>
    {providers.isLoading && <SkeletonRows rows={2} variant="chat" label={t("settingsGeneral.compatible.loading")} />}
    {providers.error && <div className="p-2 text-meta"><p role="alert">{t("settingsGeneral.compatible.loadFailed")}</p><Button size="sm" variant="ghost" onClick={() => void providers.refetch()}>{t("common.retry")}</Button></div>}
    <AgentKitToggle />
    {providers.data?.map(provider => <ProviderCard key={provider.id} icon={<Bot className="size-5" />} title={provider.name} subtitle={provider.baseUrl} tone={provider.enabled ? "ok" : "off"} statusText={provider.enabled ? t("settingsGeneral.compatible.connected") : t("settingsGeneral.compatible.disabled")} defaultOpen={false}>
      <ProviderForm key={provider.id} provider={provider} changed={changed} />
    </ProviderCard>)}
    {adding ? <ProviderCard icon={<Bot className="size-5" />} title={t("settingsGeneral.compatible.newTitle")} subtitle={t("settingsGeneral.compatible.newSubtitle")} tone="off" defaultOpen>
      <ProviderForm changed={changed} done={() => setAdding(false)} />
    </ProviderCard> : <Button type="button" variant="outline" size="sm" className="gap-2" onClick={() => setAdding(true)}><Plus className="size-4" />{t("settingsGeneral.compatible.add")}</Button>}
  </section>
}
