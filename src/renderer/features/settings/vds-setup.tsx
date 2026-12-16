import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Button } from "../../components/ui/button"
import { Input } from "../../components/ui/input"
import { Textarea } from "../../components/ui/textarea"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import type { VdsStepStatus } from "../../../shared/vds-setup"
import { SettingsActions, SettingsCaption, SettingsGroup, SettingsRow, SettingsSection, SettingsStatus, type SettingsStatusTone } from "./settings-layout"

const TONE: Record<VdsStepStatus, SettingsStatusTone> = { pending: "neutral", running: "busy", done: "ok", error: "error" }

/** The error code of a rejected call (the server's message is a bare code), as the user's text. */
function useVdsErrorText() {
  const t = useT()
  return (code: string) => {
    const key = `egress.vds.errors.${code}`
    const text = t(key)
    return text === key ? t("egress.vds.errors.INTERNAL") : text
  }
}

/** Settings → Сервер → Прокси / VDS → «Настроить VDS автоматически»: the form, the live steps, the removal. */
export function VdsAutoSetup() {
  const t = useT()
  const errorText = useVdsErrorText()
  const utils = trpc.useUtils()
  const query = trpc.egressProxy.vdsStatus.useQuery(undefined, { staleTime: 0, refetchInterval: 1_500, retry: false })
  const data = query.data
  const [host, setHost] = useState("")
  const [port, setPort] = useState("22")
  const [user, setUser] = useState("root")
  const [password, setPassword] = useState("")
  const [privateKey, setPrivateKey] = useState("")
  const [useKey, setUseKey] = useState(false)
  const job = data?.job ?? null
  const configured = data?.configured ?? null

  useEffect(() => {
    if (configured && !host) { setHost(configured.host); setPort(String(configured.port)); setUser(configured.user) }
  }, [configured, host])
  // The password is used once: drop it from the form as soon as a run ends without an error.
  const finishedAt = job?.finishedAt ?? null
  const failed = !!job?.error
  useEffect(() => {
    if (finishedAt && !failed) { setPassword(""); setPrivateKey("") }
  }, [finishedAt, failed])
  // A finished run changes the proxy page's own status.
  useEffect(() => {
    if (finishedAt) void utils.egressProxy.status.invalidate()
  }, [finishedAt, utils])

  const set = (next: unknown) => { utils.egressProxy.vdsStatus.setData(undefined, next as never) }
  const setup = trpc.egressProxy.vdsSetup.useMutation({ onSuccess: set, onError: (error) => toast.error(errorText(error.message)) })
  const remove = trpc.egressProxy.vdsRemove.useMutation({ onSuccess: set, onError: (error) => toast.error(errorText(error.message)) })
  const dismiss = trpc.egressProxy.vdsDismiss.useMutation({ onSuccess: set })
  if (!data) return null

  const running = !!job?.running
  const storedKeyForHost = !!configured && configured.host === host.trim().toLowerCase() && String(configured.port) === port.trim() && configured.user === user.trim()
  const hasAuth = useKey ? !!privateKey.trim() : !!password
  const canStart = !running && !setup.isPending && !!host.trim() && (hasAuth || storedKeyForHost)
  const start = () => setup.mutate({ host: host.trim(), port: Number(port) || 22, user: user.trim() || "root", ...(useKey ? { privateKey } : { password }) })
  const stepLabel = (id: string) => job?.kind === "remove" ? t(`egress.vds.removeSteps.${id}`) : t(`egress.vds.steps.${id}`)

  return <SettingsSection id="vds-auto" title={t("egress.vds.title")} description={t("egress.vds.description")}>
    {!running && !data.encryptionAvailable && <SettingsStatus tone="warning">{t("egress.noEncryption")}</SettingsStatus>}
    <SettingsGroup>
      <SettingsRow label={t("egress.vds.host")} htmlFor="vds-host" stacked>
        <div className="flex w-full items-center gap-2">
          <Input id="vds-host" data-testid="vds-host" autoComplete="off" spellCheck={false} placeholder={t("egress.vds.hostPlaceholder")} value={host} disabled={running} onChange={(event) => setHost(event.target.value)} />
          <Input id="vds-port" data-testid="vds-port" className="w-24" inputMode="numeric" autoComplete="off" aria-label={t("egress.vds.port")} placeholder="22" value={port} disabled={running} onChange={(event) => setPort(event.target.value.replace(/\D/g, "").slice(0, 5))} />
        </div>
      </SettingsRow>
      <SettingsRow label={t("egress.vds.user")} htmlFor="vds-user" stacked>
        <div className="flex w-full items-center gap-2">
          <Input id="vds-user" data-testid="vds-user" autoComplete="off" spellCheck={false} value={user} disabled={running} onChange={(event) => setUser(event.target.value)} />
          {!useKey && <Input id="vds-password" data-testid="vds-password" type="password" autoComplete="new-password" spellCheck={false} aria-label={t("egress.vds.password")} placeholder={storedKeyForHost ? t("egress.vds.passwordOptional") : t("egress.vds.password")} value={password} disabled={running} onChange={(event) => setPassword(event.target.value)} />}
        </div>
      </SettingsRow>
      {useKey && <SettingsRow label={t("egress.vds.privateKey")} htmlFor="vds-key" stacked>
        <Textarea id="vds-key" data-testid="vds-key" className="min-h-[96px] font-mono text-xs" autoComplete="off" spellCheck={false} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" value={privateKey} disabled={running} onChange={(event) => setPrivateKey(event.target.value)} />
      </SettingsRow>}
    </SettingsGroup>
    <SettingsCaption>{t("egress.vds.note")}</SettingsCaption>
    <SettingsActions>
      <Button size="sm" data-testid="vds-start" disabled={!canStart} onClick={start}>{running ? t("egress.vds.running") : job?.error && job.kind === "setup" ? t("egress.vds.retry") : t("egress.vds.start")}</Button>
      <Button size="sm" variant="secondary" disabled={running} onClick={() => { setUseKey(!useKey); setPassword(""); setPrivateKey("") }}>{useKey ? t("egress.vds.usePassword") : t("egress.vds.useKey")}</Button>
    </SettingsActions>

    {job && <SettingsGroup data-testid="vds-steps">
      {job.steps.map((step) => <SettingsStatus key={step.id} tone={TONE[step.status]} data-testid={`vds-step-${step.id}`} data-status={step.status}>
        {stepLabel(step.id)}{step.info && step.status === "done" ? ` · ${step.info}` : ""}
      </SettingsStatus>)}
    </SettingsGroup>}
    {job?.error && <SettingsStatus tone="error" data-testid="vds-error">
      {t("egress.vds.failedAt", { step: stepLabel(job.error.step) })}: {errorText(job.error.code)}{job.error.detail ? ` (${job.error.detail})` : ""}
    </SettingsStatus>}
    {job && !job.running && !job.error && <SettingsStatus tone="ok" data-testid="vds-finished">{job.kind === "setup" ? t("egress.vds.finished") : t("egress.vds.removed")}</SettingsStatus>}
    {job && !job.running && <SettingsActions><Button size="sm" variant="secondary" disabled={dismiss.isPending} onClick={() => dismiss.mutate()}>{t("egress.vds.dismiss")}</Button></SettingsActions>}

    {configured && <>
      <SettingsGroup>
        <SettingsRow label={t("egress.vds.configured", { host: configured.host })} description={configured.ready ? t("egress.vds.configuredReady", { port: String(configured.proxyPort), ip: configured.egressIp, os: configured.osName }) : t("egress.vds.configuredPartial")} data-testid="vds-configured" />
      </SettingsGroup>
      <SettingsActions>
        <Button size="sm" variant="secondary" data-testid="vds-remove" disabled={running || remove.isPending} onClick={() => remove.mutate({ forget: false })}>{t("egress.vds.remove")}</Button>
        <Button size="sm" variant="secondary" data-testid="vds-forget" disabled={running || remove.isPending} title={t("egress.vds.forgetTip")} onClick={() => remove.mutate({ forget: true })}>{t("egress.vds.forget")}</Button>
      </SettingsActions>
      <SettingsCaption>{t("egress.vds.removeNote")}</SettingsCaption>
    </>}
  </SettingsSection>
}
