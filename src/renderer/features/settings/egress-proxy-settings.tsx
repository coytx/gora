import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Button } from "../../components/ui/button"
import { Input } from "../../components/ui/input"
import { Switch } from "../../components/ui/switch"
import { Globe, RefreshCw } from "../../icons/gora"
import { currentIntlLocale, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { VdsAutoSetup } from "./vds-setup"
import { SettingsActions, SettingsCaption, SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "./settings-layout"

const time = (ms: number) => new Date(ms).toLocaleTimeString(currentIntlLocale(), { hour: "2-digit", minute: "2-digit" })

/** The error code a mutation carries (the server's message is a bare code), as the user's text. */
export function useEgressErrorText() {
  const t = useT()
  return (error: { message: string }) => {
    const key = `egress.errors.${error.message}`
    const text = t(key)
    return text === key ? t("egress.errors.generic") : text
  }
}

/** Settings → Сервер → Прокси / VDS: the proxy, the «all outbound traffic» switch, the external IP check. */
export function EgressProxySettings() {
  const t = useT()
  const errorText = useEgressErrorText()
  const utils = trpc.useUtils()
  const query = trpc.egressProxy.status.useQuery(undefined, { staleTime: 5_000, refetchInterval: 15_000, retry: false })
  const status = query.data
  const [url, setUrl] = useState("")
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [extra, setExtra] = useState("")
  const [dirty, setDirty] = useState(false)
  useEffect(() => {
    if (!status || dirty) return
    setUrl(status.url)
    setUsername(status.username)
    setExtra(status.extraNoProxy)
  }, [status, dirty])
  const done = (next: unknown) => { utils.egressProxy.status.setData(undefined, next as never) }
  const save = trpc.egressProxy.save.useMutation({
    onSuccess: (next) => { done(next); setPassword(""); setDirty(false); toast.success(t("egress.saved")) },
    onError: (error) => toast.error(errorText(error)),
  })
  const toggle = trpc.egressProxy.setEnabled.useMutation({ onSuccess: done, onError: (error) => toast.error(errorText(error)) })
  const check = trpc.egressProxy.check.useMutation({ onSuccess: (result) => done(result.status), onError: (error) => toast.error(errorText(error)) })
  if (!status) return null

  const hasUrl = !!status.url
  const edit = (setter: (value: string) => void) => (event: { target: { value: string } }) => { setter(event.target.value); setDirty(true) }
  const submit = () => save.mutate({ url, username, extraNoProxy: extra, ...(password ? { password } : {}) })
  const tone = status.active ? "ok" : "neutral"

  return <>
    <VdsAutoSetup />
    <SettingsSection id="proxy" title={<span className="inline-flex items-center gap-2"><Globe size={18} aria-hidden="true" />{t("egress.title")}</span>} description={t("egress.description")}>
      <SettingsGroup>
        <SettingsRow label={t("egress.toggle")} description={hasUrl ? t("egress.toggleHint") : t("egress.needUrl")}>
          <Switch aria-label={t("egress.toggle")} data-testid="egress-toggle" checked={status.enabled} disabled={toggle.isPending || (!hasUrl && !status.enabled)} onCheckedChange={(enabled) => toggle.mutate({ enabled })} />
        </SettingsRow>
        <SettingsRow label={t("egress.url")} description={t("egress.urlHint")} htmlFor="egress-url" stacked>
          <div className="flex w-full items-center gap-2">
            <Input id="egress-url" autoComplete="off" spellCheck={false} placeholder={t("egress.urlPlaceholder")} value={url} onChange={edit(setUrl)} />
          </div>
        </SettingsRow>
        <SettingsRow label={t("egress.username")} htmlFor="egress-username" stacked>
          <div className="flex w-full items-center gap-2">
            <Input id="egress-username" autoComplete="off" spellCheck={false} value={username} onChange={edit(setUsername)} />
            <Input id="egress-password" type="password" autoComplete="new-password" spellCheck={false} aria-label={t("egress.password")} placeholder={status.hasPassword ? t("egress.passwordSet") : t("egress.password")} title={status.hasPassword ? t("egress.passwordPlaceholder") : undefined} value={password} onChange={edit(setPassword)} />
          </div>
        </SettingsRow>
        <SettingsRow label={t("egress.extra")} description={t("egress.extraHint")} htmlFor="egress-extra" stacked>
          <div className="flex w-full items-center gap-2">
            <Input id="egress-extra" autoComplete="off" spellCheck={false} placeholder={t("egress.extraPlaceholder")} value={extra} onChange={edit(setExtra)} />
          </div>
        </SettingsRow>
      </SettingsGroup>
      <SettingsActions>
        <Button size="sm" disabled={!dirty || save.isPending} onClick={submit}>{t("egress.save")}</Button>
        {status.hasPassword && <Button size="sm" variant="secondary" disabled={save.isPending} onClick={() => save.mutate({ password: "" })}>{t("egress.clearPassword")}</Button>}
      </SettingsActions>
      {!status.encryptionAvailable && <SettingsStatus tone="warning">{t("egress.noEncryption")}</SettingsStatus>}
    </SettingsSection>

    <SettingsSection id="status" title={t("egress.status")} actions={<Button size="sm" variant="secondary" disabled={!hasUrl || check.isPending} title={t("egress.checkTip")} onClick={() => check.mutate()}><RefreshCw size={14} aria-hidden="true" />{check.isPending ? t("egress.checking") : t("egress.check")}</Button>}>
      <SettingsStatus tone={tone} data-testid="egress-state">{status.active ? t("egress.stateOn") : t("egress.stateOff")}{status.active && status.switchedAt ? ` · ${time(status.switchedAt)}` : ""}</SettingsStatus>
      <SettingsGroup>
        <SettingsRow label={status.lastIp ? t("egress.ip", { ip: status.lastIp.ip }) : t("egress.noIp")} description={status.lastIp ? t("egress.ipAt", { time: time(status.lastIp.at) }) : undefined} data-testid="egress-ip" />
        <SettingsRow label={status.lastError ? t("egress.lastError", { message: status.lastError.message }) : t("egress.noError")} description={status.lastError ? time(status.lastError.at) : undefined} data-testid="egress-error" />
        {status.runsBeforeSwitch.length > 0 && <SettingsRow label={t("egress.beforeSwitch", { count: status.runsBeforeSwitch.length })} description={`${t("egress.beforeSwitchHint")} ${status.runsBeforeSwitch.slice(0, 5).map((run) => t("egress.beforeSwitchRun", { provider: run.provider, time: time(run.startedAt) })).join("; ")}`} data-testid="egress-before-switch" />}
      </SettingsGroup>
      <SettingsCaption>{t("egress.limits")}</SettingsCaption>
    </SettingsSection>
  </>
}
