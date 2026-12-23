import { useEffect, useId, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import type { OpenAICompatibleTestResult, PublicOpenAICompatibleProvider } from "../../../shared/openai-compatible"
import { getProviderPreset, presetForBaseUrl } from "../../../shared/provider-presets"
import { Loader2, RefreshCw, Trash2 } from "../../icons/gora"
import { Button } from "../../components/ui/button"
import { Input } from "../../components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select"
import { Switch } from "../../components/ui/switch"
import { confirmDialog } from "../../components/ui/confirm-dialog"
import { translate, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { useSettingsFormDirty } from "../settings/settings-editing"
import { buildOpenAICompatibleInput } from "./openai-compatible-providers"
import { ModelChecklist, TestResultLine } from "./provider-parts"
import { useProvidersOverview } from "./providers-panel"

const norm = (url: string | null | undefined) => (url ?? "").replace(/\/+$/, "").toLowerCase()
const hostOf = (url: string) => { try { return new URL(url).host } catch { return url } }
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(id => b.includes(id))

function useInvalidateCompatible() {
  const utils = trpc.useUtils()
  return () => Promise.all([
    utils.openaiCompatible.list.invalidate(), utils.openaiCompatible.models.invalidate(), utils.providers.list.invalidate(),
    utils.providers.status.invalidate(), utils.providerConnect.overview.invalidate(), utils.models.catalog.invalidate(),
  ])
}

/** «Использовать для Claude Code»: writes the Claude Code endpoint slot from the preset's Anthropic URL and this provider's own key. */
function ClaudeCodeToggle({ provider, anthropicBaseUrl }: { provider: PublicOpenAICompatibleProvider; anthropicBaseUrl: string }) {
  const t = useT()
  const overview = useProvidersOverview()
  const invalidate = useInvalidateCompatible()
  const setClaudeCode = trpc.openaiCompatible.setClaudeCode.useMutation()
  const [model, setModel] = useState("")
  const slot = overview.data?.claude.endpointBaseUrl ?? null
  const active = norm(slot) === norm(anthropicBaseUrl)
  const otherEndpoint = !!slot && !active
  const replacesSubscription = !slot && overview.data?.claude.via === "subscription"
  const warning = otherEndpoint ? t("providersPage.drawer.claudeCodeWarnEndpoint", { host: hostOf(slot!) })
    : replacesSubscription ? t("providersPage.drawer.claudeCodeWarnSubscription") : null
  const toggle = async (enabled: boolean) => {
    if (enabled && warning && !(await confirmDialog({ title: t("providersPage.drawer.claudeCodeConfirmTitle", { name: provider.name }), description: warning, confirmText: t("providersPage.drawer.claudeCodeConfirm") }))) return
    try {
      await setClaudeCode.mutateAsync({ id: provider.id, enabled, ...(model.trim() ? { model: model.trim() } : {}) })
      await invalidate()
      toast.success(t(enabled ? "providersPage.drawer.claudeCodeSaved" : "providersPage.drawer.claudeCodeCleared", { name: provider.name }))
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : t("settingsGeneral.compatible.errors.requestFailed"))
    }
  }
  return <section className="space-y-2 rounded-lg border border-hairline p-3">
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0"><div className="text-caption font-medium">{t("providersPage.drawer.claudeCode")}</div>
        <p className="text-meta text-muted-foreground">{active ? t("providersPage.drawer.claudeCodeOn") : t("providersPage.drawer.claudeCodeHint", { url: hostOf(anthropicBaseUrl) })}</p></div>
      <Switch checked={active} disabled={setClaudeCode.isPending || !provider.hasApiKey || overview.isLoading} onCheckedChange={checked => void toggle(checked)} aria-label={t("providersPage.drawer.claudeCode")} />
    </div>
    {!active && <Input value={model} onChange={event => setModel(event.target.value)} placeholder={t("providersPage.drawer.claudeCodeModel")} aria-label={t("providersPage.drawer.claudeCodeModel")} className="h-7 font-mono text-meta" autoComplete="off" spellCheck={false} />}
    {!active && warning && <p className="text-meta text-warning">{warning}</p>}
  </section>
}

/** Opt-in: the model a turn goes on with when its own model hits a usage limit (agent-kit/fallback.ts). Saved at once. */
function FallbackModelSection({ provider }: { provider: PublicOpenAICompatibleProvider }) {
  const t = useT()
  const state = trpc.openaiCompatible.fallbackModel.useQuery({ id: provider.id }, { staleTime: 30_000 })
  const set = trpc.openaiCompatible.setFallbackModel.useMutation({ onSuccess: () => void state.refetch() })
  const current = state.data?.model ?? null
  const options = [...new Set([...(current ? [current] : []), ...provider.models])]
  return <section className="space-y-1 rounded-lg border border-hairline p-3">
    <label className="block space-y-1 text-meta"><span className="text-caption font-medium">{t("providersPage.drawer.fallbackModel")}</span>
      <Select value={current ? `model:${current}` : "none"} disabled={state.isLoading || set.isPending} onValueChange={value => set.mutate({ id: provider.id, model: value === "none" ? null : value.slice(6) }, { onError: reason => toast.error(reason instanceof Error ? reason.message : t("settingsGeneral.compatible.errors.requestFailed")) })}>
        <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="none">{t("providersPage.drawer.fallbackModelNone")}</SelectItem>{options.map(id => <SelectItem key={id} value={`model:${id}`}>{id}</SelectItem>)}</SelectContent>
      </Select>
    </label>
    <p className="text-meta text-muted-foreground">{t("providersPage.drawer.fallbackModelHint")}</p>
  </section>
}

const WINDOWS = [128_000, 200_000, 400_000, 1_000_000] as const
/** How much the models of the connection take (agent-kit/window.ts): most routers do not say, and a long turn is condensed by it. Saved at once. */
function ContextWindowSection({ provider }: { provider: PublicOpenAICompatibleProvider }) {
  const t = useT()
  const state = trpc.openaiCompatible.contextWindow.useQuery({ id: provider.id }, { staleTime: 30_000 })
  const set = trpc.openaiCompatible.setContextWindow.useMutation({ onSuccess: () => void state.refetch() })
  const current = state.data?.tokens ?? null
  const options = [...new Set([...WINDOWS, ...(current ? [current] : [])])].sort((a, b) => a - b)
  return <section className="space-y-1 rounded-lg border border-hairline p-3">
    <label className="block space-y-1 text-meta"><span className="text-caption font-medium">{t("providersPage.drawer.contextWindow")}</span>
      <Select value={current ? String(current) : "auto"} disabled={state.isLoading || set.isPending} onValueChange={value => set.mutate({ id: provider.id, tokens: value === "auto" ? null : Number(value) }, { onError: reason => toast.error(reason instanceof Error ? reason.message : t("settingsGeneral.compatible.errors.requestFailed")) })}>
        <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="auto">{t("providersPage.drawer.contextWindowAuto")}</SelectItem>{options.map(n => <SelectItem key={n} value={String(n)}>{t("providersPage.drawer.contextWindowTokens", { count: (n / 1000).toLocaleString() })}</SelectItem>)}</SelectContent>
      </Select>
    </label>
    <p className="text-meta text-muted-foreground">{t("providersPage.drawer.contextWindowHint")}</p>
  </section>
}

/** The drawer of an OpenAI-compatible provider: connection, key, which models to offer, default model, on/off, delete. */
export function CompatibleProviderDrawer({ provider, onClosed }: { provider: PublicOpenAICompatibleProvider; onClosed: () => void }) {
  const t = useT()
  const invalidate = useInvalidateCompatible()
  const test = trpc.openaiCompatible.test.useMutation()
  const save = trpc.openaiCompatible.save.useMutation()
  const remove = trpc.openaiCompatible.remove.useMutation()
  const formId = useId()
  const [name, setName] = useState(provider.name)
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl)
  const [apiKey, setApiKey] = useState("")
  const [replacingKey, setReplacingKey] = useState(false)
  const [clearKey, setClearKey] = useState(false)
  const [enabled, setEnabled] = useState(provider.enabled)
  const [defaultModel, setDefaultModel] = useState(provider.defaultModel ?? "")
  const [listed, setListed] = useState<string[]>([])
  const [listResult, setListResult] = useState<OpenAICompatibleTestResult | null>(null)
  const [selected, setSelected] = useState<string[]>(provider.modelFilter?.mode === "only" ? provider.modelFilter.ids : provider.models)
  const [selectedTouched, setSelectedTouched] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dirtyBaseline, setDirtyBaseline] = useState(() => JSON.stringify([provider.name, provider.baseUrl, provider.enabled, provider.defaultModel ?? "", provider.modelFilter?.mode === "only" ? provider.modelFilter.ids : provider.models]))
  const preset = getProviderPreset(provider.presetId) ?? presetForBaseUrl(provider.baseUrl)
  const published = useRef(provider)
  published.current = provider

  const refreshList = async () => {
    try {
      const outcome = await test.mutateAsync({ id: provider.id, baseUrl: baseUrl.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) })
      setListResult(outcome)
      if (outcome.ok) {
        const ids = outcome.models.map(model => model.id)
        setListed(ids)
        // A provider with no filter shows everything it lists.
        if (!selectedTouched && published.current.modelFilter?.mode !== "only" && ids.length) { setSelected(ids); setDirtyBaseline(JSON.stringify([provider.name, provider.baseUrl, provider.enabled, provider.defaultModel ?? "", ids])) }
      }
    } catch { setListResult(null) }
  }
  useEffect(() => { void refreshList() }, [provider.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const draftKey = JSON.stringify([name, baseUrl, enabled, defaultModel, selected])
  const dirty = draftKey !== dirtyBaseline || Boolean(apiKey.trim()) || clearKey
  useSettingsFormDirty(`compatible-drawer-${formId}`, dirty)
  const endpointChanged = baseUrl.trim().replace(/\/+$/, "") !== provider.baseUrl
  const pickable = useMemo(() => [...new Set(selected)], [selected])

  const submit = async () => {
    setError(null)
    try {
      const listOk = listResult?.ok === true && listed.length > 0
      const filter = listOk ? (sameSet(selected, listed) ? { mode: "all" as const, ids: [] } : { mode: "only" as const, ids: selected }) : undefined
      const keepDefault = defaultModel && selected.includes(defaultModel) ? defaultModel : ""
      await save.mutateAsync(buildOpenAICompatibleInput(provider, {
        name, baseUrl, apiKey, clearKey, modelsText: selected.slice(0, 1000).join("\n"), defaultModel: keepDefault, enabled,
        ...(filter ? { modelFilter: filter } : {}),
      }))
      await invalidate()
      setApiKey(""); setClearKey(false); setReplacingKey(false); setDefaultModel(keepDefault)
      setDirtyBaseline(JSON.stringify([name.trim(), baseUrl.trim().replace(/\/+$/, ""), enabled, keepDefault, selected]))
      toast.success(t("providersPage.drawer.saved"))
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : t("settingsGeneral.compatible.errors.requestFailed")
      setError(apiKey ? message.split(apiKey.trim()).join(t("settingsGeneral.compatible.hidden")) : message)
    }
  }
  const destroy = async () => {
    if (!(await confirmDialog({ title: translate("providersPage.deleteConfirm", { name: provider.name }), confirmText: translate("providersPage.actions.delete"), destructive: true }))) return
    try { await remove.mutateAsync({ id: provider.id }); await invalidate(); toast.success(t("providersPage.deleted")); onClosed() }
    catch (reason) { toast.error(reason instanceof Error ? reason.message : t("settingsGeneral.compatible.errors.requestFailed")) }
  }

  return <div className="space-y-5">
    <fieldset disabled={save.isPending} className="min-w-0 space-y-4">
      <section className="space-y-2">
        <h3 className="text-meta font-medium text-muted-foreground">{t("providersPage.drawer.connection")}</h3>
        <label className="block space-y-1 text-meta">{t("providersPage.drawer.name")}<Input value={name} onChange={event => setName(event.target.value)} autoComplete="off" /></label>
        <label className="block space-y-1 text-meta">{t("providersPage.drawer.baseUrl")}<Input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} className="font-mono" autoComplete="off" spellCheck={false} /></label>
        <div className="space-y-1 text-meta">
          <div className="text-meta">{t("providersPage.drawer.key")}</div>
          {replacingKey || (!provider.hasApiKey && !clearKey)
            ? <div className="flex gap-2"><Input type="password" value={apiKey} onChange={event => { setApiKey(event.target.value); setClearKey(false) }} placeholder={t("providersPage.drawer.keyPlaceholder")} className="font-mono" autoComplete="new-password" spellCheck={false} />
                {replacingKey && <Button type="button" variant="ghost" size="sm" onClick={() => { setReplacingKey(false); setApiKey("") }}>{t("providersPage.drawer.keyUndo")}</Button>}</div>
            : <div className="flex items-center justify-between gap-2 rounded-md border border-hairline px-2.5 py-1.5">
                <span className={clearKey ? "text-muted-foreground" : "text-foreground"}>{clearKey ? t("providersPage.drawer.keyNone") : t("providersPage.drawer.keySet")}</span>
                <span className="flex gap-1">
                  <Button type="button" size="sm" variant="ghost" className="h-6 px-2" onClick={() => { setReplacingKey(true); setClearKey(false) }}>{t("providersPage.drawer.keyReplace")}</Button>
                  {!clearKey && <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-negative" onClick={() => setClearKey(true)}>{t("providersPage.drawer.keyRemove")}</Button>}
                  {clearKey && <Button type="button" size="sm" variant="ghost" className="h-6 px-2" onClick={() => setClearKey(false)}>{t("providersPage.drawer.keyUndo")}</Button>}
                </span>
              </div>}
          {provider.hasApiKey && endpointChanged && !apiKey.trim() && !clearKey && <p className="text-meta text-warning">{t("providersPage.drawer.keyOnUrlChange")}</p>}
        </div>
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-meta font-medium text-muted-foreground">{t("providersPage.drawer.models")}</h3>
          <Button type="button" size="sm" variant="ghost" className="h-6 gap-1.5 px-2" onClick={() => void refreshList()} disabled={test.isPending}>
            {test.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}{t("providersPage.drawer.refreshList")}
          </Button>
        </div>
        <TestResultLine result={listResult} pending={test.isPending && !listResult} />
        <ModelChecklist models={listed.length ? listed : provider.models} selected={selected} onChange={ids => { setSelectedTouched(true); setSelected(ids) }} />
        <label className="block space-y-1 text-meta">{t("providersPage.drawer.defaultModel")}
          <Select value={defaultModel && pickable.includes(defaultModel) ? `model:${defaultModel}` : "none"} onValueChange={value => setDefaultModel(value === "none" ? "" : value.slice(6))}>
            <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="none">{t("providersPage.drawer.pickInChat")}</SelectItem>{pickable.map(id => <SelectItem key={id} value={`model:${id}`}>{id}</SelectItem>)}</SelectContent>
          </Select>
        </label>
      </section>

      <label className="flex items-center justify-between gap-3 text-caption">{t("providersPage.drawer.enabled")}<Switch checked={enabled} onCheckedChange={setEnabled} /></label>
      {error && <p role="alert" className="break-words text-meta text-negative">{error}</p>}
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" onClick={() => void submit()} disabled={save.isPending || !dirty}>{save.isPending ? t("providersPage.drawer.saving") : t("providersPage.drawer.save")}</Button>
      </div>
    </fieldset>

    {preset?.anthropicBaseUrl && <ClaudeCodeToggle provider={provider} anthropicBaseUrl={preset.anthropicBaseUrl} />}

    {provider.models.length > 1 && <FallbackModelSection provider={provider} />}
    <ContextWindowSection provider={provider} />

    <div className="border-t border-hairline pt-3">
      <Button type="button" size="sm" variant="ghost" className="gap-2 text-negative" onClick={() => void destroy()} disabled={remove.isPending}><Trash2 className="size-3.5" />{t("providersPage.drawer.deleteProvider")}</Button>
    </div>
  </div>
}
