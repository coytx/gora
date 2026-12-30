import { useState } from "react"
import { toast } from "sonner"
import { Copy, Loader2, Pencil, Trash2 } from "../../../icons/gora"
import { useT } from "../../../lib/i18n"
import { trpc } from "../../../lib/trpc"
import { Button } from "../../ui/button"
import { Checkbox } from "../../ui/checkbox"
import { confirmDialog } from "../../ui/confirm-dialog"
import { IconAction } from "../../ui/icon-action"
import { Input } from "../../ui/input"

/**
 * Settings → «API для своих сервисов»: keys of the server's OpenAI-format address (`runtime.modelApi.*`).
 * A key names its models and a daily limit; it is shown once. Switching it off revokes the token behind it.
 */
const K = "settingsSystem.modelApi"
const DEFAULT_LIMIT = "500"
/** A connection can list hundreds of models: the picker shows the first matches and the chosen ones. */
const SHOWN = 40

interface ApiModel { id: string; name: string; available: boolean }
interface ApiKey { id: string; name: string; models: string[]; dailyLimit: number; usedToday: number }
interface Overview { urls: string[]; models: ApiModel[]; keys: ApiKey[] }
interface Draft { id: string | null; name: string; models: string[]; limit: string }

/** What the picker lists: the chosen models first, then the matches of the search. */
export function pickerModels(models: ApiModel[], chosen: string[], search: string): { shown: ApiModel[]; more: number } {
  const known = new Map(models.map((model) => [model.id, model]))
  const picked = chosen.map((id) => known.get(id) ?? { id, name: id, available: false })
  const query = search.trim().toLowerCase()
  const rest = models.filter((model) => !chosen.includes(model.id) && (!query || `${model.id} ${model.name}`.toLowerCase().includes(query)))
  return { shown: [...picked, ...rest.slice(0, SHOWN)], more: Math.max(0, rest.length - SHOWN) }
}

export function ModelApiSection({ titled = true }: { titled?: boolean } = {}) {
  const t = useT()
  const utils = trpc.useUtils()
  const overview = trpc.runtimeTarget.modelApi.overview.useQuery(undefined, { retry: false })
  const refresh = () => void utils.runtimeTarget.modelApi.overview.invalidate()
  const fail = (error: unknown) => toast.error(error instanceof Error ? error.message : t(`${K}.failed`))
  const [draft, setDraft] = useState<Draft | null>(null)
  const [search, setSearch] = useState("")
  const [token, setToken] = useState<string | null>(null)
  const saved = () => { setDraft(null); refresh() }
  const create = trpc.runtimeTarget.modelApi.create.useMutation({ onSuccess: (result) => { setToken((result as { token: string }).token); saved() }, onError: fail })
  const update = trpc.runtimeTarget.modelApi.update.useMutation({ onSuccess: saved, onError: fail })
  const revoke = trpc.runtimeTarget.agentTokens.revoke.useMutation({ onSuccess: refresh, onError: fail })

  const data = overview.data as Overview | undefined
  // Not the owner, or a server without this address.
  if (!data) return null
  const copy = async (text: string) => {
    await navigator.clipboard.writeText(text)
    toast.success(t(`${K}.copied`))
  }
  const open = (next: Draft) => { setDraft(next); setSearch(""); setToken(null) }
  const limit = Number(draft?.limit)
  const ready = draft !== null && draft.name.trim() !== "" && draft.models.length > 0 && Number.isInteger(limit) && limit > 0
  const busy = create.isPending || update.isPending
  const save = () => {
    if (!draft || !ready) return
    if (draft.id) update.mutate({ tokenId: draft.id, models: draft.models, dailyLimit: limit })
    else create.mutate({ name: draft.name.trim(), models: draft.models, dailyLimit: limit })
  }
  const picker = draft ? pickerModels(data.models, draft.models, search) : null

  return (
    <section className="space-y-3" data-section="model-api" data-settings-section="model-api">
      {titled && <h4 className="text-caption font-semibold text-foreground">{t(`${K}.title`)}</h4>}
      <div className="settings-card space-y-3">
        <p className="text-meta text-muted-foreground">{t(`${K}.description`)}</p>
        {data.urls.map((url) => (
          <div key={url} className="flex items-center gap-2">
            <span className="min-w-0 truncate font-mono text-meta text-foreground">{url}</span>
            <IconAction label={t(`${K}.copy`)} onClick={() => void copy(url)}><Copy /></IconAction>
          </div>
        ))}
        {token ? (
          <div className="space-y-1" data-testid="model-api-token" role="status">
            <p className="text-meta font-medium text-foreground">{t(`${K}.once`)}</p>
            <div className="flex items-center gap-2">
              <span className="min-w-0 truncate font-mono text-meta text-foreground">{token}</span>
              <IconAction label={t(`${K}.copy`)} onClick={() => void copy(token)}><Copy /></IconAction>
            </div>
          </div>
        ) : null}
        {data.keys.map((key) => (
          <div key={key.id} className="flex items-center gap-2" data-key-id={key.id}>
            <div className="min-w-0 flex-1">
              <div className="truncate text-caption font-medium text-foreground">{key.name}</div>
              <div className="truncate text-meta text-muted-foreground" title={key.models.join(", ")}>
                {t(`${K}.used`, { used: key.usedToday, limit: key.dailyLimit })} · {key.models.join(", ")}
              </div>
            </div>
            <IconAction label={t(`${K}.edit`)} onClick={() => open({ id: key.id, name: key.name, models: key.models, limit: String(key.dailyLimit) })}><Pencil /></IconAction>
            <IconAction
              label={t(`${K}.revoke`)} danger disabled={revoke.isPending}
              onClick={() => void confirmDialog({ title: t(`${K}.revokeTitle`, { name: key.name }), description: t(`${K}.revokeText`), confirmText: t(`${K}.revoke`), destructive: true })
                .then((yes) => { if (yes) revoke.mutate({ tokenId: key.id }) })}
            >
              <Trash2 />
            </IconAction>
          </div>
        ))}
        {draft && picker ? (
          <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); save() }}>
            <div className="flex flex-wrap items-center gap-2">
              <Input className="h-7 w-48" placeholder={t(`${K}.name`)} aria-label={t(`${K}.name`)} value={draft.name} maxLength={120} disabled={draft.id !== null} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
              <label className="flex items-center gap-2 text-meta text-muted-foreground">
                {t(`${K}.limit`)}
                <Input className="h-7 w-20" inputMode="numeric" value={draft.limit} onChange={(event) => setDraft({ ...draft, limit: event.target.value.replace(/\D/g, "").slice(0, 6) })} />
              </label>
            </div>
            <Input className="h-7 w-full" placeholder={t(`${K}.search`)} aria-label={t(`${K}.search`)} value={search} onChange={(event) => setSearch(event.target.value)} />
            <div className="max-h-56 space-y-1 overflow-y-auto" data-testid="model-api-models">
              {picker.shown.map((model) => (
                <label key={model.id} className="flex items-center gap-2 text-meta text-foreground">
                  <Checkbox
                    checked={draft.models.includes(model.id)}
                    onCheckedChange={(on) => setDraft({ ...draft, models: on === true ? [...draft.models, model.id] : draft.models.filter((id) => id !== model.id) })}
                  />
                  <span className="min-w-0 truncate">{model.name}</span>
                  {model.available ? null : <span className="shrink-0 text-muted-foreground">{t(`${K}.unavailable`)}</span>}
                </label>
              ))}
              {picker.more > 0 ? <p className="text-meta text-muted-foreground">{t(`${K}.more`, { count: picker.more })}</p> : null}
            </div>
            <p className="text-meta text-muted-foreground">{t(`${K}.terms`)}</p>
            <div className="flex gap-2">
              <Button size="sm" type="submit" disabled={!ready || busy}>
                {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
                {draft.id ? t(`${K}.save`) : t(`${K}.create`)}
              </Button>
              <Button size="sm" type="button" variant="ghost" onClick={() => setDraft(null)}>{t(`${K}.cancel`)}</Button>
            </div>
          </form>
        ) : (
          <Button size="sm" variant="outline" onClick={() => open({ id: null, name: "", models: [], limit: DEFAULT_LIMIT })}>{t(`${K}.create`)}</Button>
        )}
      </div>
    </section>
  )
}
