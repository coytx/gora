import { useEffect, useMemo, useRef, useState } from "react"
import { useSetAtom } from "jotai"
import { toast } from "sonner"
import { Button } from "../../components/ui/button"
import { IconAction } from "../../components/ui/icon-action"
import { Input } from "../../components/ui/input"
import { SegmentedControl } from "../../components/ui/segmented-control"
import { Select, SelectContent, SelectItem, SelectTrigger } from "../../components/ui/select"
import { Switch } from "../../components/ui/switch"
import { Check, Copy, Pencil, Trash2, UserPlus, Users, X } from "../../icons/gora"
import { currentIntlLocale, useT } from "../../lib/i18n"
import { qrCodeSvgDataUrl } from "../../lib/qr-code"
import { useRuntimeTarget } from "../../lib/runtime-target"
import { trpc } from "../../lib/trpc"
import type { MemberRole, TeamInviteResult, TeamInviteView, TeamMemberView, TeamOverview } from "../../../shared/members"
import { SettingsActions, SettingsCaption, SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "./settings-layout"
import { settingsRouteAtom } from "./settings-state"

const INVITE_DAYS = [1, 3, 7] as const
type InviteRole = Extract<MemberRole, "member" | "observer">

const date = (ms: number) => new Date(ms).toLocaleDateString(currentIntlLocale(), { day: "numeric", month: "short" })
const when = (ms: number) => new Date(ms).toLocaleString(currentIntlLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
const errorText = (error: { message: string }) => error.message

/**
 * Settings → Команда: who works on this server, invitations (a link and a QR, one use), disabling a person, which
 * projects members see, and the licence reminder. Owner only: every call is refused to a member on the server.
 */
export function TeamSettings({ serverConnected }: { serverConnected: boolean }) {
  const t = useT()
  const setRoute = useSetAtom(settingsRouteAtom)
  const runtime = useRuntimeTarget()
  if (!serverConnected) {
    // A server that is set up but does not answer right now is not «no server».
    const away = runtime.target?.kind === "server"
    return <SettingsSection id="members" title={t(away ? "team.serverAway.title" : "team.needServer.title")} description={t(away ? "team.serverAway.body" : "team.needServer.body")}>
      <SettingsActions><Button size="sm" onClick={() => setRoute({ group: "server", section: "connection" })}>{t(away ? "team.serverAway.open" : "team.needServer.connect")}</Button></SettingsActions>
    </SettingsSection>
  }
  return <TeamPage />
}

function TeamPage() {
  const t = useT()
  const overview = trpc.runtimeTarget.team.overview.useQuery(undefined, { refetchInterval: 8000, retry: false })
  const data = overview.data as TeamOverview | undefined
  const refresh = () => { void overview.refetch() }
  const [inviting, setInviting] = useState(false)
  const [result, setResult] = useState<TeamInviteResult | null>(null)
  const [disabling, setDisabling] = useState<string | null>(null)
  const accessAnchor = () => document.querySelector('[data-settings-section="access"]')?.scrollIntoView({ block: "start" })

  const dismissBanner = trpc.runtimeTarget.team.dismissTelegramBanner.useMutation({ onSuccess: refresh })
  const revokeInvite = trpc.runtimeTarget.team.revokeInvite.useMutation({ onSuccess: () => { toast.success(t("team.invites.revoked")); refresh() }, onError: (error) => toast.error(errorText(error)) })

  // The name typed in the first-run wizard lives in this computer's profile; the server's owner member gets it here.
  const nameSent = useRef(false)
  const renameOwner = trpc.runtimeTarget.team.updateMember.useMutation({ onSuccess: refresh })
  const ownerId = data?.members.find((member) => member.role === "owner")?.id
  const needsName = Boolean(data?.ownerNameMissing && ownerId)
  useEffect(() => {
    if (!needsName || !ownerId || nameSent.current) return
    nameSent.current = true
    void Promise.resolve(window.desktopApi?.getUser?.()).then((user) => {
      const name = user?.name?.trim()
      if (name) renameOwner.mutate({ memberId: ownerId, name: name.slice(0, 60) })
    }).catch(() => undefined)
  }, [needsName, ownerId, renameOwner])

  if (overview.isError) return <SettingsSection id="members" title={t("team.title")}><SettingsStatus tone="error">{overview.error.data?.code === "FORBIDDEN" ? t("team.ownerOnly") : t("team.loadFailed")}</SettingsStatus></SettingsSection>
  if (!data) return <SettingsSection id="members" title={t("team.title")}><SettingsStatus tone="busy">…</SettingsStatus></SettingsSection>

  const alone = data.members.filter((member) => member.status !== "disabled").length <= 1 && data.invites.length === 0
  return <>
    {data.telegram.count > 0 && !data.telegram.dismissed && <SettingsSection id="telegram-banner">
      <SettingsStatus tone="warning">{t("team.telegramBanner.text", { count: data.telegram.count })}</SettingsStatus>
      <SettingsActions>
        <Button size="sm" variant="secondary" onClick={() => dismissBanner.mutate()}>{t("team.telegramBanner.keep")}</Button>
        <Button size="sm" variant="ghost" onClick={accessAnchor}>{t("team.telegramBanner.choose")}</Button>
      </SettingsActions>
    </SettingsSection>}

    <SettingsSection id="members" title={t("team.members.section")} description={alone ? undefined : t("team.members.sectionHint")}
      actions={!inviting && !alone ? <Button size="sm" variant="secondary" onClick={() => { setResult(null); setInviting(true) }}><UserPlus size={14} aria-hidden="true" className="mr-1.5" />{t("team.invite.open")}</Button> : undefined}>
      {data.ownerNameMissing && <SettingsStatus tone="warning">{t("team.members.ownerNameMissing")}</SettingsStatus>}
      {alone && !inviting && !result
        ? <div className="flex flex-col items-start gap-2">
            <div className="flex items-center gap-2 text-sm font-medium"><Users size={16} aria-hidden="true" />{t("team.solo.title")}</div>
            <p className="text-meta text-muted-foreground">{t("team.solo.body")}</p>
            <Button size="sm" onClick={() => setInviting(true)}><UserPlus size={14} aria-hidden="true" className="mr-1.5" />{t("team.solo.invite")}</Button>
          </div>
        : <SettingsGroup>
            {data.members.map((member) => <MemberRow key={member.id} member={member} isMe={member.id === data.me?.id} onChanged={refresh}
              disabling={disabling === member.id} onAskDisable={() => setDisabling(member.id)} onCancelDisable={() => setDisabling(null)}
              onDisabled={() => { setDisabling(null); refresh() }} onReinvited={(created) => { setResult(created); setInviting(true); refresh() }} />)}
          </SettingsGroup>}
      <SettingsStatus tone={data.license.overLimit ? "warning" : "neutral"}>{t("team.license.line", { count: data.license.staff, free: data.license.free })}</SettingsStatus>
      {data.license.overLimit && <SettingsCaption><strong>{t("team.license.overTitle", { count: data.license.staff })}</strong> {t("team.license.overBody")}</SettingsCaption>}
      <SettingsCaption>{t("team.trust")}</SettingsCaption>
      {(inviting || result) && <InviteForm result={result} onResult={setResult} onClose={() => { setInviting(false); setResult(null); refresh() }} />}
    </SettingsSection>

    <SettingsSection id="invites" title={t("team.invites.section")}>
      {data.invites.length === 0
        ? <SettingsCaption>{t("team.invites.empty")}</SettingsCaption>
        : <SettingsGroup>{data.invites.map((invite) => <InviteRow key={invite.id} invite={invite} onRevoke={() => revokeInvite.mutate({ inviteId: invite.id })} />)}</SettingsGroup>}
    </SettingsSection>

    <SettingsSection id="access" title={t("team.access.section")} description={t("team.access.hint")}>
      {data.projects.length === 0
        ? <SettingsCaption>{t("team.access.empty")}</SettingsCaption>
        : <SettingsGroup>{data.projects.map((project) => <ProjectAccessRow key={project.id} project={project} onChanged={refresh} />)}</SettingsGroup>}
    </SettingsSection>
  </>
}

function MemberRow({ member, isMe, disabling, onAskDisable, onCancelDisable, onDisabled, onChanged, onReinvited }: {
  member: TeamMemberView
  isMe: boolean
  disabling: boolean
  onAskDisable: () => void
  onCancelDisable: () => void
  onDisabled: () => void
  onChanged: () => void
  onReinvited: (result: TeamInviteResult) => void
}) {
  const t = useT()
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(member.name)
  const update = trpc.runtimeTarget.team.updateMember.useMutation({ onSuccess: () => { setEditing(false); onChanged() }, onError: (error) => toast.error(errorText(error)) })
  const disable = trpc.runtimeTarget.team.disableMember.useMutation({
    onSuccess: (summary) => { const done = summary as { devicesRevoked: number }; toast.success(`${t("team.disable.done")}. ${t("team.disable.summary", { devices: done.devicesRevoked })}`); onDisabled() },
    onError: (error) => toast.error(errorText(error)),
  })
  // «Пригласить снова»: a fresh invitation for the same person (the server brings a disabled one back as «invited»).
  const reinvite = trpc.runtimeTarget.team.createInvite.useMutation({
    onSuccess: (created) => onReinvited(created as TeamInviteResult),
    onError: (error) => toast.error(errorText(error)),
  })
  const isOwner = member.role === "owner"
  const disabled = member.status === "disabled"
  const details = [
    t(`team.members.status.${member.status}`),
    t("team.members.devices", { count: member.devices.length }),
    ...(member.telegram.length ? [t("team.members.telegram", { count: member.telegram.length })] : []),
    member.lastSeenAt ? t("team.members.lastSeen", { when: when(member.lastSeenAt) }) : t("team.members.never"),
  ].join(" · ")
  const label = <span className="inline-flex items-center gap-2">
    {editing
      ? <Input aria-label={t("team.members.rename")} className="h-7 w-44" value={name} maxLength={60} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && name.trim()) update.mutate({ memberId: member.id, name }) }} />
      : <span className={disabled ? "text-muted-foreground line-through" : undefined}>{member.name || "—"}</span>}
    {isMe && <span className="text-meta text-muted-foreground">({t("team.you")})</span>}
    <span className="rounded-sm bg-muted px-1.5 py-0.5 text-meta">{t(`team.members.roles.${member.role}`)}</span>
  </span>
  return <>
    <SettingsRow label={label} description={details}>
      <div className="flex items-center gap-1.5">
        {editing
          ? <>
              <IconAction label={t("team.members.save")} disabled={!name.trim() || update.isPending} onClick={() => update.mutate({ memberId: member.id, name })}><Check size={16} /></IconAction>
              <IconAction label={t("team.invite.cancel")} onClick={() => { setEditing(false); setName(member.name) }}><X size={16} /></IconAction>
            </>
          : <IconAction label={t("team.members.rename")} onClick={() => setEditing(true)}><Pencil size={16} /></IconAction>}
        {!isOwner && !disabled && <>
          <Select value={member.role} onValueChange={(role) => update.mutate({ memberId: member.id, role: role as InviteRole })}>
            <SelectTrigger aria-label={t("team.invite.role")} className="w-auto px-2"><span className="text-meta">{t(`team.members.roles.${member.role}`)}</span></SelectTrigger>
            <SelectContent>{(["member", "observer"] as const).map((value) => <SelectItem key={value} value={value}>{t(`team.members.roles.${value}`)}</SelectItem>)}</SelectContent>
          </Select>
          {member.role === "member" && <label className="inline-flex items-center gap-1.5 text-meta" title={t("team.members.terminalHint")}>
            <Switch aria-label={t("team.members.terminal")} checked={member.terminalEnabled} onCheckedChange={(terminalEnabled) => update.mutate({ memberId: member.id, terminalEnabled })} />{t("team.members.terminal")}
          </label>}
          <IconAction label={t("team.members.disable")} onClick={onAskDisable}><Trash2 size={16} /></IconAction>
        </>}
        {disabled && <Button size="sm" variant="secondary" disabled={reinvite.isPending} onClick={() => reinvite.mutate({ memberId: member.id, name: member.name || "?", role: member.role === "observer" ? "observer" : "member", terminalEnabled: member.terminalEnabled })}>{t("team.members.reinvite")}</Button>}
      </div>
    </SettingsRow>
    {disabling && <div className="settings-row settings-row-stacked">
      <div className="settings-row-copy">
        <span className="settings-row-label">{t("team.disable.title", { name: member.name })}</span>
        <div className="settings-row-description">{t("team.disable.body")}</div>
      </div>
      <div className="settings-row-control flex flex-wrap items-center gap-2">
        <Button size="sm" variant="destructive" disabled={disable.isPending} onClick={() => disable.mutate({ memberId: member.id })}>{t("team.disable.confirm")}</Button>
        <Button size="sm" variant="ghost" onClick={onCancelDisable}>{t("team.disable.cancel")}</Button>
      </div>
    </div>}
  </>
}

function InviteRow({ invite, onRevoke }: { invite: TeamInviteView; onRevoke: () => void }) {
  const t = useT()
  const details = [t("team.invites.until", { date: date(invite.expiresAt) }), ...(invite.status === "exchanged" ? [t("team.invites.exchanged")] : [])].join(" · ")
  return <SettingsRow label={<span>{invite.memberName}</span>} description={details}>
    <Button size="sm" variant="ghost" onClick={onRevoke}>{t("team.invites.revoke")}</Button>
  </SettingsRow>
}

function ProjectAccessRow({ project, onChanged }: { project: TeamOverview["projects"][number]; onChanged: () => void }) {
  const t = useT()
  const set = trpc.runtimeTarget.team.setProjectAccess.useMutation({ onSuccess: onChanged, onError: () => toast.error(t("team.access.saveFailed")) })
  const isPrivate = project.visibility === "private"
  return <SettingsRow label={<span>{project.name}{isPrivate && <span className="ml-2 text-meta text-muted-foreground">({t("team.access.private")})</span>}</span>}>
    <Select value={isPrivate ? "owner" : project.access} onValueChange={(access) => set.mutate({ projectId: project.id, access: access as "owner" | "all" })} disabled={isPrivate}>
      <SelectTrigger aria-label={t("team.access.section")} className="w-auto px-2"><span className="text-meta">{t(`team.access.${isPrivate ? "owner" : project.access}`)}</span></SelectTrigger>
      <SelectContent>{(["owner", "all"] as const).map((value) => <SelectItem key={value} value={value}>{t(`team.access.${value}`)}</SelectItem>)}</SelectContent>
    </Select>
  </SettingsRow>
}

function InviteForm({ result, onResult, onClose }: { result: TeamInviteResult | null; onResult: (result: TeamInviteResult | null) => void; onClose: () => void }) {
  const t = useT()
  const [name, setName] = useState("")
  const [role, setRole] = useState<InviteRole>("member")
  const [terminal, setTerminal] = useState(false)
  const [days, setDays] = useState<(typeof INVITE_DAYS)[number]>(3)
  const [showQr, setShowQr] = useState(false)
  const create = trpc.runtimeTarget.team.createInvite.useMutation({ onSuccess: (created) => onResult(created as TeamInviteResult), onError: (error) => toast.error(errorText(error)) })
  const qr = useMemo(() => (result && showQr ? qrCodeSvgDataUrl(result.link) : null), [result, showQr])
  const copy = async () => {
    if (!result) return
    try { await navigator.clipboard.writeText(result.link); toast.success(t("team.invite.copied")) } catch { toast.error(t("team.loadFailed")) }
  }
  if (result) {
    return <div className="mt-2 flex flex-col gap-2 rounded-md border border-border p-3">
      <div className="text-sm font-medium">{t("team.invite.ready", { name: result.memberName })}</div>
      <p className="text-meta text-muted-foreground">{t("team.invite.once")}</p>
      <div className="flex items-center gap-2">
        <Input readOnly aria-label={t("team.invite.ready", { name: result.memberName })} value={result.link} className="font-mono text-meta" onFocus={(event) => event.currentTarget.select()} />
        <Button size="sm" variant="secondary" onClick={copy}><Copy size={14} aria-hidden="true" />{t("team.invite.copy")}</Button>
        <Button size="sm" variant="ghost" onClick={() => setShowQr(!showQr)}>{showQr ? t("team.invite.hideQr") : t("team.invite.qr")}</Button>
      </div>
      {qr && <img src={qr} alt={t("team.invite.qrAlt")} className="h-44 w-44 rounded bg-white p-2" />}
      <p className="text-meta text-muted-foreground">{t("team.invite.howTo", { name: result.memberName })}</p>
      <SettingsActions><Button size="sm" onClick={onClose}>{t("team.invite.done")}</Button></SettingsActions>
    </div>
  }
  return <div className="mt-2 flex flex-col gap-3 rounded-md border border-border p-3">
    <div className="text-sm font-medium">{t("team.invite.section")}</div>
    <div className="grid gap-2 sm:grid-cols-2">
      <label className="flex flex-col gap-1 text-meta">{t("team.invite.name")}
        <Input value={name} maxLength={60} placeholder={t("team.invite.namePlaceholder")} onChange={(event) => setName(event.target.value)} />
      </label>
      <div className="flex flex-col gap-1 text-meta">{t("team.invite.role")}
        <SegmentedControl size="sm" aria-label={t("team.invite.role")} value={role} onChange={setRole}
          options={[{ value: "member", label: t("team.members.roles.member") }, { value: "observer", label: t("team.members.roles.observer") }]} />
      </div>
      <div className="flex flex-col gap-1 text-meta">{t("team.invite.expiry")}
        <SegmentedControl size="sm" aria-label={t("team.invite.expiry")} value={String(days) as "1" | "3" | "7"} onChange={(value) => setDays(Number(value) as (typeof INVITE_DAYS)[number])}
          options={INVITE_DAYS.map((value) => ({ value: String(value) as "1" | "3" | "7", label: t("team.invite.days", { days: value }) }))} />
      </div>
      {role === "member" && <label className="inline-flex items-center gap-2 self-end text-meta" title={t("team.members.terminalHint")}>
        <Switch aria-label={t("team.members.terminal")} checked={terminal} onCheckedChange={setTerminal} />{t("team.members.terminal")}
      </label>}
    </div>
    <SettingsCaption>{t("team.trust")}</SettingsCaption>
    <SettingsActions>
      <Button size="sm" disabled={!name.trim() || create.isPending} onClick={() => create.mutate({ name: name.trim(), role, terminalEnabled: role === "member" ? terminal : false, ttlDays: days })}>
        {create.isPending ? t("team.invite.creating") : t("team.invite.create")}
      </Button>
      <Button size="sm" variant="ghost" onClick={onClose}>{t("team.invite.cancel")}</Button>
    </SettingsActions>
  </div>
}
