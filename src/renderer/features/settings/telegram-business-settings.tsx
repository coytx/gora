import { useEffect, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { Button } from "../../components/ui/button"
import { confirmDialog } from "../../components/ui/confirm-dialog"
import { IconAction } from "../../components/ui/icon-action"
import { Input } from "../../components/ui/input"
import { NumberInput } from "../../components/ui/number-input"
import { Select, SelectContent, SelectItem, SelectTrigger } from "../../components/ui/select"
import { Switch } from "../../components/ui/switch"
import { Textarea } from "../../components/ui/textarea"
import { Ban, Clock, Play, Trash2, Users } from "../../icons/gora"
import { currentIntlLocale, useT } from "../../lib/i18n"
import type { inferRouterOutputs } from "@trpc/server"
import type { ModelCatalogProvider } from "../../../shared/model-config"
import { trpc, type RendererRouter } from "../../lib/trpc"
import { SettingsActions, SettingsCaption, SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "./settings-layout"

const TIME_SLOTS = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`)

/** A time of day on the half hour, as the shared select (no native time input). */
function TimeSelect({ label, value, onChange }: { label: string; value: string; onChange: (next: string) => void }) {
  const slots = TIME_SLOTS.includes(value) ? TIME_SLOTS : [...TIME_SLOTS, value].sort()
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className="w-auto px-2"><span className="text-meta tabular-nums">{value}</span></SelectTrigger>
      <SelectContent>{slots.map((slot) => <SelectItem key={slot} value={slot}>{slot}</SelectItem>)}</SelectContent>
    </Select>
  )
}

const MODES = ["leads", "away", "always"] as const
const DEFAULT_HOURS = { days: [1, 2, 3, 4, 5], from: "09:00", to: "18:00" }

type Output = inferRouterOutputs<RendererRouter>["telegramBusiness"]
type Connection = Output["overview"][number]
export type Patch = Parameters<ReturnType<typeof trpc.telegramBusiness.updateSettings.useMutation>["mutate"]>[0]["patch"]

const handlerValue = (handler: Connection["settings"]["handler"]): string =>
  handler.kind === "hub" ? "hub" : handler.kind === "agent" ? `agent:${handler.slug}` : `model:${handler.provider}|${handler.model ?? ""}`

const idsText = (ids: string[]) => ids.join(", ")
const parseIdsBy = (value: string, pattern: RegExp): string[] => [...new Set(value.split(/[\s,;]+/).map((id) => id.trim()).filter((id) => pattern.test(id)))]
const browserZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" } catch { return "UTC" } }

/** Settings → Телеграм-бот → Чат-боты: Telegram Business connections, the agent that answers customers while the owner is away. */
export function TelegramBusinessSettings() {
  const t = useT()
  const overview = trpc.telegramBusiness.overview.useQuery(undefined, { refetchInterval: 6000 })
  const handlers = trpc.telegramBusiness.handlers.useQuery(undefined, { staleTime: 30_000 })
  const catalog = trpc.models.catalog.useQuery(undefined, { staleTime: 60_000 })
  const refresh = () => { void overview.refetch() }
  const models = (catalog.data?.providers ?? []).filter((provider) => provider.available && provider.purposes.includes("oneshot"))
  const connections = overview.data ?? []

  return <SettingsSection id="business" title={<span className="inline-flex items-center gap-2"><Users size={18} aria-hidden="true" />{t("tgBiz.ui.section")}</span>} description={t("tgBiz.ui.sectionHint")}>
    {connections.length === 0 && <>
      <SettingsCaption>{t("tgBiz.ui.empty")}</SettingsCaption>
      <SettingsCaption>{t("tgBiz.ui.setup")}</SettingsCaption>
    </>}
    {connections.map((connection) => <ConnectionCard key={connection.id} connection={connection} agents={handlers.data ?? []} models={models} onChanged={refresh} />)}
    {connections.length > 0 && <SettingsCaption>{t("tgBiz.ui.privacy")}</SettingsCaption>}
  </SettingsSection>
}

export interface AutomationProps {
  settings: Connection["settings"]
  save: (patch: Patch) => void
  agents: Array<{ slug: string; name: string }>
  models: ModelCatalogProvider[]
  /** The switch is unavailable (the connection is not usable). */
  disabled: boolean
  dataId: string
  /** Customer id fields: Telegram ids by default; WhatsApp brings its own words and id pattern. */
  ids?: { pattern: RegExp; denyLabel: string; denyHint: string; allowLabel: string; allowHint: string; placeholder: string; inputMode: "numeric" | "text" }
}

/** The automation settings shared by every business channel: who answers, mode, away rules, instruction, knowledge, drafts, delay, pause, retention, deny/allow lists. */
export function AutomationSettings({ settings, save, agents, models, disabled, dataId, ids }: AutomationProps) {
  const t = useT()
  const [instruction, setInstruction] = useState(settings.instruction)
  const [knowledge, setKnowledge] = useState(settings.knowledge)
  const [allow, setAllow] = useState(idsText(settings.allowIds))
  const [deny, setDeny] = useState(idsText(settings.denyIds))
  useEffect(() => { setInstruction(settings.instruction); setKnowledge(settings.knowledge); setAllow(idsText(settings.allowIds)); setDeny(idsText(settings.denyIds)) }, [settings.instruction, settings.knowledge, settings.allowIds, settings.denyIds])
  const pattern = ids?.pattern ?? /^\d{1,20}$/
  const dayName = (day: number) => new Intl.DateTimeFormat(currentIntlLocale(), { weekday: "short" }).format(new Date(2026, 0, 4 + day))
  const hours = settings.away.schedule
  const pickHandler = (value: string) => {
    if (value === "hub") return save({ handler: { kind: "hub" } })
    if (value.startsWith("agent:")) return save({ handler: { kind: "agent", slug: value.slice(6) } })
    const [provider = "", model = ""] = value.slice(6).split("|")
    save({ handler: { kind: "model", provider, model: model || null } })
  }
  const handlerLabel = (value: string) => {
    if (value === "hub") return t("tgBiz.ui.handler.hub")
    if (value.startsWith("agent:")) return t("tgBiz.ui.handler.agent", { name: agents.find((agent) => agent.slug === value.slice(6))?.name ?? value.slice(6) })
    const [provider = "", model = ""] = value.slice(6).split("|")
    return t("tgBiz.ui.handler.model", { name: [models.find((entry) => entry.id === provider)?.label ?? provider, model].filter(Boolean).join(" · ") })
  }
  const current = handlerValue(settings.handler)
  const field = (label: string, description: string | undefined, control: ReactNode) => <SettingsRow label={label} description={description}>{control}</SettingsRow>
  return <SettingsGroup data-connection={dataId}>
      {field(t("tgBiz.ui.enabled"), t("tgBiz.ui.enabledHint"), <Switch aria-label={t("tgBiz.ui.enabled")} checked={settings.enabled} disabled={disabled} onCheckedChange={(enabled) => save({ enabled })} />)}
      {field(t("tgBiz.ui.handler.label"), t("tgBiz.ui.handler.hint"), <Select value={current} onValueChange={pickHandler}>
        <SelectTrigger aria-label={t("tgBiz.ui.handler.label")} className="w-auto px-2"><span className="text-meta">{handlerLabel(current)}</span></SelectTrigger>
        <SelectContent>
          <SelectItem value="hub">{t("tgBiz.ui.handler.hub")}</SelectItem>
          {agents.map((agent) => <SelectItem key={agent.slug} value={`agent:${agent.slug}`}>{t("tgBiz.ui.handler.agent", { name: agent.name })}</SelectItem>)}
          {models.flatMap((provider) => provider.models.map((model) => <SelectItem key={`${provider.id}|${model.id}`} value={`model:${provider.id}|${model.id}`}>{t("tgBiz.ui.handler.model", { name: `${provider.label} · ${model.name}` })}</SelectItem>))}
        </SelectContent>
      </Select>)}
      {field(t("tgBiz.ui.mode.label"), t(`tgBiz.ui.mode.hint.${settings.mode}`), <Select value={settings.mode} onValueChange={(mode) => save({ mode: mode as (typeof MODES)[number] })}>
        <SelectTrigger aria-label={t("tgBiz.ui.mode.label")} className="w-auto px-2"><span className="text-meta">{t(`tgBiz.ui.mode.${settings.mode}`)}</span></SelectTrigger>
        <SelectContent>{MODES.map((mode) => <SelectItem key={mode} value={mode}>{t(`tgBiz.ui.mode.${mode}`)}</SelectItem>)}</SelectContent>
      </Select>)}
      {settings.mode === "away" && <>
        {field(t("tgBiz.ui.away.manual"), t("tgBiz.ui.away.manualHint"), <Switch aria-label={t("tgBiz.ui.away.manual")} checked={settings.away.manualOffline} onCheckedChange={(manualOffline) => save({ away: { ...settings.away, manualOffline } })} />)}
        {field(t("tgBiz.ui.away.idle"), t("tgBiz.ui.away.idleHint"), <div className="flex items-center gap-2">
          <Switch aria-label={t("tgBiz.ui.away.idle")} checked={settings.away.idleMinutes !== null} onCheckedChange={(on) => save({ away: { ...settings.away, idleMinutes: on ? 30 : null } })} />
          {settings.away.idleMinutes !== null && <NumberInput value={settings.away.idleMinutes} min={1} max={10080} step={5} size="sm" suffix={t("tgBiz.ui.minutes")} onChange={(value) => value !== null && save({ away: { ...settings.away, idleMinutes: value } })} />}
        </div>)}
        {field(t("tgBiz.ui.away.hours"), t("tgBiz.ui.away.hoursHint"), <Switch aria-label={t("tgBiz.ui.away.hours")} checked={hours !== null} onCheckedChange={(on) => save({ away: { ...settings.away, schedule: on ? { ...DEFAULT_HOURS, timezone: browserZone() } : null } })} />)}
        {hours && <SettingsRow label={t("tgBiz.ui.away.workdays")} stacked>
          <div className="flex flex-wrap items-center gap-2">
            {[1, 2, 3, 4, 5, 6, 0].map((day) => <Button key={day} size="sm" variant={hours.days.includes(day) ? "secondary" : "ghost"} aria-pressed={hours.days.includes(day)} onClick={() => save({ away: { ...settings.away, schedule: { ...hours, days: hours.days.includes(day) ? hours.days.filter((other: number) => other !== day) : [...hours.days, day] } } })}>{dayName(day)}</Button>)}
            <TimeSelect label={t("tgBiz.ui.away.from")} value={hours.from} onChange={(from) => save({ away: { ...settings.away, schedule: { ...hours, from } } })} />
            <span className="text-meta">–</span>
            <TimeSelect label={t("tgBiz.ui.away.to")} value={hours.to} onChange={(to) => save({ away: { ...settings.away, schedule: { ...hours, to } } })} />
            <span className="text-meta text-muted-foreground">{hours.timezone}</span>
          </div>
        </SettingsRow>}
        {settings.away.idleMinutes !== null && hours && field(t("tgBiz.ui.away.combineLabel"), undefined, <Select value={settings.away.combine} onValueChange={(combine) => save({ away: { ...settings.away, combine: combine as "any" | "all" } })}>
          <SelectTrigger aria-label={t("tgBiz.ui.away.combineLabel")} className="w-auto px-2"><span className="text-meta">{t(`tgBiz.ui.away.combine.${settings.away.combine}`)}</span></SelectTrigger>
          <SelectContent>{(["any", "all"] as const).map((value) => <SelectItem key={value} value={value}>{t(`tgBiz.ui.away.combine.${value}`)}</SelectItem>)}</SelectContent>
        </Select>)}
      </>}
      <SettingsRow label={t("tgBiz.ui.instruction")} description={t("tgBiz.ui.instructionHint")} stacked>
        <Textarea aria-label={t("tgBiz.ui.instruction")} rows={4} maxLength={2000} value={instruction} onChange={(event) => setInstruction(event.target.value)} onBlur={() => instruction !== settings.instruction && save({ instruction })} />
      </SettingsRow>
      <SettingsRow label={t("tgBiz.ui.knowledge")} description={t("tgBiz.ui.knowledgeHint")} stacked>
        <Textarea aria-label={t("tgBiz.ui.knowledge")} rows={6} maxLength={8000} value={knowledge} onChange={(event) => setKnowledge(event.target.value)} onBlur={() => knowledge !== settings.knowledge && save({ knowledge })} />
      </SettingsRow>
      {field(t("tgBiz.ui.draft"), t("tgBiz.ui.draftHint"), <Switch aria-label={t("tgBiz.ui.draft")} checked={settings.draftMode} onCheckedChange={(draftMode) => save({ draftMode })} />)}
      {field(t("tgBiz.ui.delay"), t("tgBiz.ui.delayHint"), <NumberInput value={settings.replyDelaySec} min={0} max={300} step={2} size="sm" suffix={t("tgBiz.ui.seconds")} onChange={(value) => value !== null && save({ replyDelaySec: value })} />)}
      {field(t("tgBiz.ui.takeover"), t("tgBiz.ui.takeoverHint"), <NumberInput value={settings.takeoverPauseMinutes} min={1} max={10080} step={30} size="sm" suffix={t("tgBiz.ui.minutes")} onChange={(value) => value !== null && save({ takeoverPauseMinutes: value })} />)}
      {field(t("tgBiz.ui.retention"), t("tgBiz.ui.retentionHint"), <NumberInput value={settings.retentionDays} min={1} max={365} step={1} size="sm" suffix={t("tgBiz.ui.days")} onChange={(value) => value !== null && save({ retentionDays: value })} />)}
      <SettingsRow label={(ids?.denyLabel ?? t("tgBiz.ui.deny"))} description={(ids?.denyHint ?? t("tgBiz.ui.denyHint"))} stacked>
        <Input aria-label={(ids?.denyLabel ?? t("tgBiz.ui.deny"))} inputMode={ids?.inputMode ?? "numeric"} placeholder={ids?.placeholder ?? "123456789, 987654321"} value={deny} onChange={(event) => setDeny(event.target.value)} onBlur={() => save({ denyIds: parseIdsBy(deny, pattern) })} />
      </SettingsRow>
      <SettingsRow label={(ids?.allowLabel ?? t("tgBiz.ui.allow"))} description={(ids?.allowHint ?? t("tgBiz.ui.allowHint"))} stacked>
        <Input aria-label={(ids?.allowLabel ?? t("tgBiz.ui.allow"))} inputMode={ids?.inputMode ?? "numeric"} placeholder={ids?.placeholder ?? "123456789"} value={allow} onChange={(event) => setAllow(event.target.value)} onBlur={() => save({ allowIds: parseIdsBy(allow, pattern) })} />
      </SettingsRow>
    </SettingsGroup>
}

function ConnectionCard({ connection, agents, models, onChanged }: {
  connection: Connection
  agents: Array<{ slug: string; name: string }>
  models: ModelCatalogProvider[]
  onChanged: () => void
}) {
  const t = useT()
  const { settings } = connection
  const chats = trpc.telegramBusiness.chats.useQuery({ connectionId: connection.id }, { refetchInterval: 8000 })
  const update = trpc.telegramBusiness.updateSettings.useMutation({ onSuccess: onChanged, onError: () => toast.error(t("tgBiz.ui.saveFailed")) })
  const save = (patch: Patch) => update.mutate({ connectionId: connection.id, patch })
  const blockChat = trpc.telegramBusiness.setChatBlocked.useMutation({ onSuccess: () => { void chats.refetch() } })
  const clearPause = trpc.telegramBusiness.clearPause.useMutation({ onSuccess: () => { void chats.refetch() } })
  const purge = trpc.telegramBusiness.purge.useMutation({ onSuccess: () => { toast.success(t("tgBiz.ui.purged")); onChanged(); void chats.refetch() } })
  const forget = trpc.telegramBusiness.forget.useMutation({ onSuccess: onChanged })

  const state = !connection.tgEnabled ? "off" : !settings.enabled ? "idle" : !connection.canReply ? "norights" : "on"
  const tone = state === "on" ? "ok" : state === "norights" ? "warning" : "neutral"

  return <>
    <SettingsStatus tone={tone}>{`${connection.ownerName} · ${t(`tgBiz.ui.state.${state}`)}`}</SettingsStatus>
    <AutomationSettings settings={settings} save={save} agents={agents} models={models} disabled={!connection.tgEnabled} dataId={connection.id} />
    {(chats.data ?? []).length > 0 && <SettingsGroup>
      {(chats.data ?? []).map((chat) => {
        const paused = chat.pausedUntil !== null && chat.pausedUntil > Date.now()
        return <SettingsRow key={chat.ref} label={`${chat.name || chat.customerId}${chat.username ? ` · @${chat.username}` : ""}`}
          description={[chat.blocked ? t("tgBiz.ui.chat.blocked") : paused ? t("tgBiz.ui.chat.paused") : t("tgBiz.ui.chat.active"), t("tgBiz.ui.chat.messages", { count: chat.messages })].join(" · ")}>
          {paused && <IconAction label={t("tgBiz.ui.chat.giveBack")} onClick={() => clearPause.mutate({ connectionId: connection.id, customerId: chat.customerId })}><Play size={16} /></IconAction>}
          {paused && <Clock size={16} aria-hidden="true" />}
          <IconAction label={chat.blocked ? t("tgBiz.ui.chat.unblock") : t("tgBiz.ui.chat.block")} onClick={() => blockChat.mutate({ connectionId: connection.id, customerId: chat.customerId, blocked: !chat.blocked })}><Ban size={16} /></IconAction>
        </SettingsRow>
      })}
    </SettingsGroup>}
    <SettingsActions>
      <Button size="sm" variant="secondary" disabled={purge.isPending} onClick={() => void confirmDialog({ title: t("tgBiz.ui.purgeAsk"), description: t("tgBiz.ui.purgeAskText"), confirmText: t("tgBiz.ui.purge"), destructive: true }).then((ok) => { if (ok) purge.mutate({ connectionId: connection.id }) })}>{t("tgBiz.ui.purge")}</Button>
      <IconAction label={t("tgBiz.ui.forget")} onClick={() => void confirmDialog({ title: t("tgBiz.ui.forgetAsk", { name: connection.ownerName }), description: t("tgBiz.ui.forgetAskText"), confirmText: t("tgBiz.ui.forget"), destructive: true }).then((ok) => { if (ok) forget.mutate({ connectionId: connection.id }) })}><Trash2 size={16} /></IconAction>
    </SettingsActions>
  </>
}
