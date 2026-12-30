import { useEffect, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { Button } from "../../components/ui/button"
import { confirmDialog } from "../../components/ui/confirm-dialog"
import { IconAction } from "../../components/ui/icon-action"
import { Input } from "../../components/ui/input"
import { Ban, Check, Clock, MessageSquare, Play, Trash2, X } from "../../icons/gora"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { AutomationSettings, type Patch } from "./telegram-business-settings"
import "./settings-collection.css"
import { SettingsActions, SettingsCaption, SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "./settings-layout"

type SecretName = "access_token" | "app_secret" | "verify_token"
const WA_IDS = /^[A-Za-z0-9._-]{1,160}$/

/** Settings → Телеграм и WhatsApp → WhatsApp Business: the official WhatsApp Cloud API connection and the same automation settings as Telegram Business. */
export function WhatsAppBusinessSettings() {
  const t = useT()
  const overview = trpc.whatsappBusiness.overview.useQuery(undefined, { refetchInterval: 6000 })
  const handlers = trpc.telegramBusiness.handlers.useQuery(undefined, { staleTime: 30_000 })
  const catalog = trpc.models.catalog.useQuery(undefined, { staleTime: 60_000 })
  const chats = trpc.whatsappBusiness.chats.useQuery(undefined, { refetchInterval: 8000 })
  const drafts = trpc.whatsappBusiness.drafts.useQuery(undefined, { refetchInterval: 5000 })
  const refresh = () => { void overview.refetch(); void chats.refetch(); void drafts.refetch() }
  const models = (catalog.data?.providers ?? []).filter((provider) => provider.available && provider.purposes.includes("oneshot"))
  const data = overview.data
  const [fresh, setFresh] = useState<{ phoneNumberId: string; wabaId: string; publicBaseUrl: string; apiVersion: string; templateName: string; templateLanguage: string } | null>(null)
  useEffect(() => {
    if (data) setFresh({ phoneNumberId: data.config.phoneNumberId, wabaId: data.config.wabaId, publicBaseUrl: data.config.publicBaseUrl, apiVersion: data.config.apiVersion, templateName: data.config.template?.name ?? "", templateLanguage: data.config.template?.language ?? "" })
  }, [data?.config.phoneNumberId, data?.config.wabaId, data?.config.publicBaseUrl, data?.config.apiVersion, data?.config.template?.name, data?.config.template?.language])
  const saveConfig = trpc.whatsappBusiness.saveConfig.useMutation({ onSuccess: refresh, onError: () => toast.error(t("waBiz.ui.saveFailed")) })
  const updateSettings = trpc.whatsappBusiness.updateSettings.useMutation({ onSuccess: refresh, onError: () => toast.error(t("waBiz.ui.saveFailed")) })
  const setSecret = trpc.whatsappBusiness.setSecret.useMutation({ onSuccess: refresh, onError: () => toast.error(t("waBiz.ui.saveFailed")) })
  const clearSecret = trpc.whatsappBusiness.clearSecret.useMutation({ onSuccess: refresh })
  const generate = trpc.whatsappBusiness.generateVerifyToken.useMutation({ onSuccess: refresh })
  const check = trpc.whatsappBusiness.check.useMutation()
  const blockChat = trpc.whatsappBusiness.setChatBlocked.useMutation({ onSuccess: refresh })
  const clearPause = trpc.whatsappBusiness.clearPause.useMutation({ onSuccess: refresh })
  const purge = trpc.whatsappBusiness.purge.useMutation({ onSuccess: () => { toast.success(t("waBiz.ui.purged")); refresh() } })
  const approve = trpc.whatsappBusiness.approveDraft.useMutation({ onSuccess: refresh })
  const reject = trpc.whatsappBusiness.rejectDraft.useMutation({ onSuccess: refresh })
  const [secretInput, setSecretInput] = useState<Record<SecretName, string>>({ access_token: "", app_secret: "", verify_token: "" })
  const [newToken, setNewToken] = useState<string | null>(null)
  if (!data || !fresh) return null
  const save = (patch: Patch) => updateSettings.mutate({ patch })
  const field = (label: string, description: string | undefined, control: ReactNode) => <SettingsRow label={label} description={description}>{control}</SettingsRow>
  const state = !data.ready ? "setup" : data.settings.enabled ? "on" : "idle"
  const dirty = (key: keyof typeof fresh, value: string) => setFresh({ ...fresh, [key]: value })
  const commitConfig = () => saveConfig.mutate({
    phoneNumberId: fresh.phoneNumberId.trim(), wabaId: fresh.wabaId.trim(), publicBaseUrl: fresh.publicBaseUrl.trim(), apiVersion: fresh.apiVersion.trim() || "v27.0",
    template: fresh.templateName.trim() && fresh.templateLanguage.trim() ? { name: fresh.templateName.trim(), language: fresh.templateLanguage.trim() } : null,
  })
  const secretRow = (name: SecretName, label: string, hint: string) => {
    const info = data.secrets[name]
    return <SettingsRow label={label} description={`${hint} ${info.set ? t("waBiz.ui.secretSet", { fingerprint: info.fingerprint ?? "" }) : t("waBiz.ui.secretMissing")}`} stacked>
      <div className="flex flex-wrap items-center gap-2">
        {name === "verify_token"
          ? <Button size="sm" variant="secondary" disabled={generate.isPending} onClick={() => generate.mutate(undefined, { onSuccess: (result) => setNewToken(result.token) })}>{t("waBiz.ui.generate")}</Button>
          : <>
            <Input type="password" autoComplete="off" aria-label={label} className="w-72" value={secretInput[name]} onChange={(event) => setSecretInput({ ...secretInput, [name]: event.target.value })} />
            <Button size="sm" variant="secondary" disabled={!secretInput[name].trim() || setSecret.isPending} onClick={() => setSecret.mutate({ name, value: secretInput[name] }, { onSuccess: () => setSecretInput((current) => ({ ...current, [name]: "" })) })}>{info.set ? t("waBiz.ui.replace") : t("waBiz.ui.save")}</Button>
          </>}
        {info.set && <IconAction label={t("waBiz.ui.remove")} onClick={() => void confirmDialog({ title: t("waBiz.ui.removeAsk", { name: label }), description: t("waBiz.ui.removeAskText"), confirmText: t("waBiz.ui.remove"), destructive: true }).then((ok) => { if (ok) clearSecret.mutate({ name }) })}><Trash2 size={16} /></IconAction>}
      </div>
      {name === "verify_token" && newToken && <code className="mt-1 block break-all text-meta" data-testid="wa-verify-token">{t("waBiz.ui.generated", { token: newToken })}</code>}
    </SettingsRow>
  }
  const result = check.data
  const when = (at: number | null) => (at ? new Date(at).toLocaleString() : t("waBiz.ui.never"))

  return <SettingsSection id="whatsapp" title={<span className="inline-flex items-center gap-2"><MessageSquare size={18} aria-hidden="true" />{t("waBiz.ui.section")}<span className="settings-collection-badge" data-testid="wa-beta-badge">{t("waBiz.ui.beta")}</span></span>} description={t("waBiz.ui.sectionHint")}>
    <SettingsStatus tone={state === "on" ? "ok" : state === "setup" ? "warning" : "neutral"}>{t(`waBiz.ui.state.${state}`)}</SettingsStatus>
    <SettingsCaption>{t("waBiz.ui.setup")}</SettingsCaption>
    <SettingsGroup data-testid="wa-connection">
      {field(t("waBiz.ui.phoneNumberId"), t("waBiz.ui.phoneNumberIdHint"), <Input aria-label={t("waBiz.ui.phoneNumberId")} inputMode="numeric" className="w-56" value={fresh.phoneNumberId} onChange={(event) => dirty("phoneNumberId", event.target.value)} onBlur={commitConfig} />)}
      {field(t("waBiz.ui.wabaId"), t("waBiz.ui.wabaIdHint"), <Input aria-label={t("waBiz.ui.wabaId")} inputMode="numeric" className="w-56" value={fresh.wabaId} onChange={(event) => dirty("wabaId", event.target.value)} onBlur={commitConfig} />)}
      <SettingsRow label={t("waBiz.ui.publicBaseUrl")} description={t("waBiz.ui.publicBaseUrlHint")} stacked>
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label={t("waBiz.ui.publicBaseUrl")} className="w-96" placeholder="https://gora.example.com" value={fresh.publicBaseUrl} onChange={(event) => dirty("publicBaseUrl", event.target.value)} onBlur={commitConfig} />
          {!data.config.publicBaseUrl && data.publicUrlHint && <Button size="sm" variant="ghost" onClick={() => saveConfig.mutate({ publicBaseUrl: data.publicUrlHint ?? "" })}>{t("waBiz.ui.useHint", { url: data.publicUrlHint })}</Button>}
        </div>
      </SettingsRow>
      {field(t("waBiz.ui.apiVersion"), undefined, <Input aria-label={t("waBiz.ui.apiVersion")} className="w-24" value={fresh.apiVersion} onChange={(event) => dirty("apiVersion", event.target.value)} onBlur={commitConfig} />)}
      {secretRow("access_token", t("waBiz.ui.accessToken"), t("waBiz.ui.accessTokenHint"))}
      {secretRow("app_secret", t("waBiz.ui.appSecret"), t("waBiz.ui.appSecretHint"))}
      {secretRow("verify_token", t("waBiz.ui.verifyToken"), t("waBiz.ui.verifyTokenHint"))}
      <SettingsRow label={t("waBiz.ui.webhook")} description={t("waBiz.ui.webhookHint")} stacked>
        {data.webhookUrl ? <code className="break-all text-meta" data-testid="wa-webhook-url">{data.webhookUrl}</code> : <SettingsStatus tone="warning">{t("waBiz.ui.noPublicUrl")}</SettingsStatus>}
      </SettingsRow>
      <SettingsRow label={t("waBiz.ui.template")} description={t("waBiz.ui.templateHint")} stacked>
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label={t("waBiz.ui.templateName")} placeholder={t("waBiz.ui.templateName")} className="w-56" value={fresh.templateName} onChange={(event) => dirty("templateName", event.target.value)} onBlur={commitConfig} />
          <Input aria-label={t("waBiz.ui.templateLanguage")} placeholder={t("waBiz.ui.templateLanguage")} className="w-32" value={fresh.templateLanguage} onChange={(event) => dirty("templateLanguage", event.target.value)} onBlur={commitConfig} />
        </div>
      </SettingsRow>
    </SettingsGroup>
    <SettingsActions>
      <Button size="sm" variant="secondary" disabled={check.isPending} onClick={() => check.mutate()}>{check.isPending ? t("waBiz.ui.checking") : t("waBiz.ui.check")}</Button>
    </SettingsActions>
    {result && <SettingsGroup data-testid="wa-check">
      <SettingsRow label={result.phone.ok ? t("waBiz.ui.checkPhone", { name: [result.phone.verifiedName, result.phone.displayPhoneNumber].filter(Boolean).join(" · ") }) : t("waBiz.ui.checkPhoneFailed", { error: result.phone.error ?? "" })} />
      {result.template.configured && <SettingsRow label={result.template.status ? t("waBiz.ui.checkTemplate", { status: result.template.status, category: result.template.category ?? "" }) : t("waBiz.ui.checkTemplateFailed", { error: result.template.error ?? "" })} />}
      <SettingsRow label={t("waBiz.ui.checkWebhook", { verify: when(result.webhook.lastVerifyAt), post: when(result.webhook.lastPostAt), echo: when(result.webhook.lastEchoAt) })} />
      {result.webhook.signatureFailures > 0 && <SettingsRow label={t("waBiz.ui.checkSig", { count: result.webhook.signatureFailures })} />}
      <SettingsRow label={t("waBiz.ui.checkCards", { state: t(result.ownerCards ? "waBiz.ui.cardsOn" : "waBiz.ui.cardsOff") })} />
    </SettingsGroup>}
    <AutomationSettings settings={data.settings} save={save} agents={handlers.data ?? []} models={models} disabled={!data.ready} dataId="whatsapp"
      ids={{ pattern: WA_IDS, denyLabel: t("waBiz.ui.deny"), denyHint: t("waBiz.ui.denyHint"), allowLabel: t("waBiz.ui.allow"), allowHint: t("waBiz.ui.allowHint"), placeholder: "79001234567", inputMode: "text" }} />
    {(drafts.data ?? []).length > 0 && <SettingsGroup data-testid="wa-drafts">
      {(drafts.data ?? []).map((draft) => <SettingsRow key={draft.id} label={`${t("waBiz.ui.drafts")} · ${draft.customer}`} description={`"${draft.last}" → "${draft.text}"${draft.windowOpen ? "" : ` · ${t("waBiz.ui.windowClosed")}`}`}>
        <IconAction label={t("waBiz.ui.approve")} onClick={() => approve.mutate({ id: draft.id })}><Check size={16} /></IconAction>
        <IconAction label={t("waBiz.ui.reject")} onClick={() => reject.mutate({ id: draft.id })}><X size={16} /></IconAction>
      </SettingsRow>)}
    </SettingsGroup>}
    {(chats.data ?? []).length > 0 && <SettingsGroup>
      {(chats.data ?? []).map((chat) => {
        const paused = chat.pausedUntil !== null && chat.pausedUntil > Date.now()
        return <SettingsRow key={chat.ref} label={chat.name || chat.customerId}
          description={[chat.blocked ? t("waBiz.ui.chat.blocked") : paused ? t("waBiz.ui.chat.paused") : t("waBiz.ui.chat.active"), chat.windowOpen ? t("waBiz.ui.chat.window") : t("waBiz.ui.chat.windowClosed"), t("waBiz.ui.chat.messages", { count: chat.messages })].join(" · ")}>
          {paused && <IconAction label={t("tgBiz.ui.chat.giveBack")} onClick={() => clearPause.mutate({ customerId: chat.customerId })}><Play size={16} /></IconAction>}
          {paused && <Clock size={16} aria-hidden="true" />}
          <IconAction label={chat.blocked ? t("tgBiz.ui.chat.unblock") : t("tgBiz.ui.chat.block")} onClick={() => blockChat.mutate({ customerId: chat.customerId, blocked: !chat.blocked })}><Ban size={16} /></IconAction>
        </SettingsRow>
      })}
    </SettingsGroup>}
    <SettingsCaption>{t("waBiz.ui.privacy")}</SettingsCaption>
    <SettingsActions>
      <Button size="sm" variant="secondary" disabled={purge.isPending} onClick={() => void confirmDialog({ title: t("waBiz.ui.purgeAsk"), description: t("waBiz.ui.purgeAskText"), confirmText: t("waBiz.ui.purge"), destructive: true }).then((ok) => { if (ok) purge.mutate() })}>{t("waBiz.ui.purge")}</Button>
    </SettingsActions>
  </SettingsSection>
}
