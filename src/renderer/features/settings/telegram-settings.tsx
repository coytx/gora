import { useState } from "react"
import { toast } from "sonner"
import { Button } from "../../components/ui/button"
import { IconAction } from "../../components/ui/icon-action"
import { Input } from "../../components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger } from "../../components/ui/select"
import { Switch } from "../../components/ui/switch"
import { Telegram, Trash2 } from "../../icons/gora"
import { currentIntlLocale, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { TelegramBusinessSettings } from "./telegram-business-settings"
import { WhatsAppBusinessSettings } from "./whatsapp-business-settings"
import { SettingsActions, SettingsCaption, SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "./settings-layout"

type Role = "owner" | "member" | "viewer"
const ROLES: Role[] = ["owner", "member", "viewer"]
const NONE = "none"

const time = (ms: number) => new Date(ms).toLocaleTimeString(currentIntlLocale(), { hour: "2-digit", minute: "2-digit" })

/** Settings → Телеграм-бот: the token, start/stop, pairing codes, who is connected, groups and where they write. */
export function TelegramSettings() {
  const t = useT()
  const status = trpc.telegram.status.useQuery(undefined, { refetchInterval: 4000 })
  const users = trpc.telegram.users.useQuery(undefined, { refetchInterval: 8000 })
  const chats = trpc.telegram.chats.useQuery(undefined, { refetchInterval: 8000 })
  const targets = trpc.telegram.targets.useQuery(undefined, { staleTime: 30_000 })
  const audit = trpc.telegram.audit.useQuery({ limit: 50 }, { refetchInterval: 10_000 })
  const [token, setToken] = useState("")
  const [role, setRole] = useState<Role>("member")
  const [code, setCode] = useState<{ code: string; expiresAt: number; role: Role } | null>(null)
  const refresh = () => { void status.refetch(); void users.refetch(); void chats.refetch(); void audit.refetch() }
  const failed = (key: string) => () => toast.error(t(key))
  const saveToken = trpc.telegram.setToken.useMutation({ onSuccess: () => { setToken(""); toast.success(t("telegram.token.ok")); refresh() }, onError: failed("telegram.token.invalid") })
  const clearToken = trpc.telegram.clearToken.useMutation({ onSuccess: refresh })
  const start = trpc.telegram.start.useMutation({ onSuccess: refresh, onError: (error) => { toast.error(`${t("telegram.bot.startFailed")}: ${error.message}`); refresh() } })
  const stop = trpc.telegram.stop.useMutation({ onSuccess: refresh })
  const issue = trpc.telegram.issuePairing.useMutation({ onSuccess: (result) => setCode(result as typeof code) })
  const setUserRole = trpc.telegram.setUserRole.useMutation({ onSuccess: refresh })
  const removeUser = trpc.telegram.removeUser.useMutation({ onSuccess: refresh })
  const setAllowed = trpc.telegram.setChatAllowed.useMutation({ onSuccess: refresh })
  const setMode = trpc.telegram.setChatMode.useMutation({ onSuccess: refresh })
  const setBinding = trpc.telegram.setBinding.useMutation({ onSuccess: refresh, onError: failed("telegram.bindFailed") })

  const s = status.data
  const tone = s?.running ? "ok" : s?.hasToken ? "neutral" : "warning"
  const label = s?.running ? t("telegram.status.running") : s?.hasToken ? t("telegram.status.stopped") : t("telegram.status.noToken")
  const roleLabel = (value: string) => t(`telegram.access.roles.${value}`)
  const bindingValue = (chat: NonNullable<typeof chats.data>[number]) => (chat.binding ? (chat.binding.kind === "hub" ? "hub" : `${chat.binding.kind}:${chat.binding.targetId}`) : NONE)
  const bindingLabel = (value: string) => {
    if (value === NONE) return t("telegram.chats.unbound")
    if (value === "hub") return t("telegram.chats.bind.hub")
    const [kind = "", id = ""] = value.split(/:(.*)/s)
    if (kind === "project") return t("telegram.chats.bind.project", { name: targets.data?.projects.find((project) => project.id === id)?.name ?? id })
    return t("telegram.chats.bind.agent", { name: targets.data?.agents.find((agent) => agent.slug === id)?.name ?? id })
  }
  const pickBinding = (chatKey: string, value: string) => {
    if (value === NONE) return setBinding.mutate({ chatKey, kind: null, targetId: null })
    if (value === "hub") return setBinding.mutate({ chatKey, kind: "hub", targetId: "hub" })
    const [kind = "", id = ""] = value.split(/:(.*)/s)
    setBinding.mutate({ chatKey, kind: kind as "project" | "agent", targetId: id })
  }

  return <>
    <SettingsSection id="bot" title={<span className="inline-flex items-center gap-2"><Telegram size={18} aria-hidden="true" />{t("telegram.bot.section")}</span>} description={t("telegram.bot.sectionHint")}>
      <SettingsGroup>
        <SettingsRow label={t("telegram.token.label")} description={s?.fingerprint ? t("telegram.token.saved", { fingerprint: s.fingerprint }) : t("telegram.token.hint")} htmlFor="telegram-token" stacked>
          <div className="flex w-full items-center gap-2">
            <Input id="telegram-token" type="password" autoComplete="off" spellCheck={false} placeholder={t("telegram.token.placeholder")} value={token} onChange={(event) => setToken(event.target.value)} />
            <Button size="sm" disabled={token.trim().length < 10 || saveToken.isPending} onClick={() => saveToken.mutate({ token })}>{t("telegram.token.save")}</Button>
            {s?.hasToken && <IconAction label={t("telegram.token.clear")} onClick={() => clearToken.mutate()}><Trash2 size={16} /></IconAction>}
          </div>
        </SettingsRow>
      </SettingsGroup>
      <SettingsStatus tone={tone}>{s?.botUsername ? `@${s.botUsername} · ${label}` : label}{s?.lastError ? ` · ${t("telegram.bot.error", { error: s.lastError })}` : ""}</SettingsStatus>
      <SettingsActions>
        {s?.running
          ? <Button size="sm" variant="secondary" disabled={stop.isPending} onClick={() => stop.mutate()}>{t("telegram.bot.stop")}</Button>
          : <Button size="sm" disabled={!s?.hasToken || start.isPending} onClick={() => start.mutate()}>{t("telegram.bot.start")}</Button>}
      </SettingsActions>
      <SettingsCaption>{t("telegram.bot.pollingNote")}</SettingsCaption>
    </SettingsSection>

    <SettingsSection id="access" title={t("telegram.access.section")} description={t("telegram.access.sectionHint")}>
      <SettingsGroup>
        <SettingsRow label={t("telegram.access.role")} description={t("telegram.access.rolesHint")}>
          <Select value={role} onValueChange={(value) => setRole(value as Role)}>
            <SelectTrigger aria-label={t("telegram.access.role")} className="w-auto px-2"><span className="text-meta">{roleLabel(role)}</span></SelectTrigger>
            <SelectContent>{ROLES.map((value) => <SelectItem key={value} value={value}>{roleLabel(value)}</SelectItem>)}</SelectContent>
          </Select>
          <Button size="sm" variant="secondary" disabled={issue.isPending} onClick={() => issue.mutate({ role })}>{t("telegram.access.issue")}</Button>
        </SettingsRow>
        {code && code.expiresAt > Date.now() && <SettingsRow label={<code className="text-body font-mono tracking-wider" data-testid="telegram-code">{t("telegram.access.code", { code: code.code })}</code>} description={`${roleLabel(code.role)} · ${t("telegram.access.until", { time: time(code.expiresAt) })} · ${t("telegram.access.howTo")}`} />}
        {(users.data ?? []).map((user) => <SettingsRow key={user.userId} label={user.displayName} description={user.username ? `@${user.username}` : user.userId}>
          <Select value={user.role} onValueChange={(value) => setUserRole.mutate({ userId: user.userId, role: value as Role })}>
            <SelectTrigger aria-label={t("telegram.access.role")} className="w-auto px-2"><span className="text-meta">{roleLabel(user.role)}</span></SelectTrigger>
            <SelectContent>{ROLES.map((value) => <SelectItem key={value} value={value}>{roleLabel(value)}</SelectItem>)}</SelectContent>
          </Select>
          <IconAction label={t("telegram.access.remove")} onClick={() => removeUser.mutate({ userId: user.userId })}><Trash2 size={16} /></IconAction>
        </SettingsRow>)}
      </SettingsGroup>
      {users.data?.length === 0 && <SettingsCaption>{t("telegram.access.noUsers")}</SettingsCaption>}
    </SettingsSection>

    <SettingsSection id="chats" title={t("telegram.chats.section")} description={t("telegram.chats.sectionHint")}>
      <SettingsGroup>
        {(chats.data ?? []).map((chat) => {
          const priv = chat.kind === "private"
          const value = bindingValue(chat)
          return <SettingsRow key={chat.chatKey} label={chat.title || chat.chatKey} description={priv ? t("telegram.chats.private") : undefined} data-chat={chat.chatKey}>
            {!priv && <label className="inline-flex items-center gap-2 text-meta"><Switch aria-label={t("telegram.chats.allowed")} checked={chat.allowed} onCheckedChange={(allowed) => setAllowed.mutate({ chatKey: chat.chatKey, allowed })} />{t("telegram.chats.allowed")}</label>}
            {!priv && <Select value={chat.mode} onValueChange={(mode) => setMode.mutate({ chatKey: chat.chatKey, mode: mode as "mention" | "all" })}>
              <SelectTrigger aria-label={t("telegram.chats.modeLabel")} className="w-auto px-2"><span className="text-meta">{t(`telegram.chats.mode.${chat.mode}`)}</span></SelectTrigger>
              <SelectContent>{(["mention", "all"] as const).map((mode) => <SelectItem key={mode} value={mode}>{t(`telegram.chats.mode.${mode}`)}</SelectItem>)}</SelectContent>
            </Select>}
            <Select value={value} onValueChange={(next) => pickBinding(chat.chatKey, next)}>
              <SelectTrigger aria-label={t("telegram.chats.binding")} className="w-auto px-2"><span className="text-meta">{bindingLabel(value)}</span></SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>{t("telegram.chats.unbound")}</SelectItem>
                <SelectItem value="hub">{t("telegram.chats.hub")}</SelectItem>
                {(targets.data?.projects ?? []).map((project) => <SelectItem key={project.id} value={`project:${project.id}`}>{t("telegram.chats.bind.project", { name: project.name })}</SelectItem>)}
                {(targets.data?.agents ?? []).map((agent) => <SelectItem key={agent.slug} value={`agent:${agent.slug}`}>{t("telegram.chats.bind.agent", { name: agent.name })}</SelectItem>)}
              </SelectContent>
            </Select>
          </SettingsRow>
        })}
      </SettingsGroup>
      {chats.data?.length === 0 && <SettingsCaption>{t("telegram.chats.none")}</SettingsCaption>}
      {status.data?.canReadAllGroupMessages === false && <SettingsCaption>{t("telegram.chats.privacy")}</SettingsCaption>}
    </SettingsSection>

    <TelegramBusinessSettings />

    <WhatsAppBusinessSettings />

    <SettingsSection id="journal" title={t("telegram.audit.section")} description={t("telegram.audit.sectionHint")}>
      {audit.data?.length ? <SettingsGroup>
        {audit.data.map((row) => <SettingsRow key={row.id} label={`${row.action}${row.target ? ` · ${row.target}` : ""}`} description={`${new Date(row.ts).toLocaleString(currentIntlLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}${row.userId ? ` · ${row.userId}` : ""}${row.ok ? "" : ` · ${t("telegram.audit.failed")}`}`} />)}
      </SettingsGroup> : <SettingsCaption>{t("telegram.audit.none")}</SettingsCaption>}
    </SettingsSection>
  </>
}
