import { useState } from "react"
import { Button } from "../../components/ui/button"
import { SegmentedControl } from "../../components/ui/segmented-control"
import { Switch } from "../../components/ui/switch"
import { useIntlLocale, useLocale, useT } from "../../lib/i18n"
import { SettingsCaption, SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "../settings/settings-layout"
import { formatBytes, useUpdaterActions, useUpdaterStatus } from "./use-updater"

/** Settings → About: version, channel, manual check, install and rollback. */
export function UpdatesSettings() {
  const t = useT()
  const locale = useLocale()
  const intl = useIntlLocale()
  const status = useUpdaterStatus()
  const actions = useUpdaterActions()
  const [confirmRollback, setConfirmRollback] = useState(false)
  if (!status) return null
  const busy = status.phase === "checking" || status.phase === "downloading" || status.phase === "installing"
  const percent = status.progress && status.progress.total > 0 ? Math.floor((status.progress.received / status.progress.total) * 100) : 0
  const result = status.lastCheckResult
  const resultText = result ? t(`updates.result.${result}` as "updates.result.available") : null
  const notes = status.available ? (status.available.notes as unknown as Record<string, string | undefined>)[locale] || status.available.notes.en : ""
  // «Server» (follow the server's channel) means nothing without a server or when GitHub is the only source.
  const serverChannel = status.channel === null || (status.source !== "github" && status.serverChannel !== null)
  const lastChecked = status.lastCheckAt ? t("updates.lastChecked", { time: new Date(status.lastCheckAt).toLocaleString(intl) }) : t("updates.neverChecked")
  return <SettingsSection title={t("updates.section.title")} description={t("updates.section.description")}>
    <SettingsGroup>
      <SettingsRow label={t("updates.current", { version: status.currentVersion, build: String(status.currentBuild) })} description={status.disabledReason ? t(`updates.disabled.${status.disabledReason}`) : lastChecked}>
        <Button variant="outline" size="sm" disabled={!!status.disabledReason || busy} onClick={() => { void actions.check() }}>
          {status.phase === "checking" ? t("updates.checking") : t("updates.check")}
        </Button>
      </SettingsRow>
      {!status.disabledReason && <>
        <SettingsRow label={t("updates.source.label")} description={t("updates.source.hint")}>
          <SegmentedControl size="sm" aria-label={t("updates.source.label")} value={status.source} onChange={(source) => { void actions.setSource(source) }}
            options={[{ value: "auto", label: t("updates.source.auto") }, { value: "server", label: t("updates.source.server") }, { value: "github", label: t("updates.source.github") }]} />
        </SettingsRow>
        <SettingsRow label={t("updates.channel.label")} description={t("updates.channel.hint")}>
          <SegmentedControl size="sm" aria-label={t("updates.channel.label")} value={status.channel ?? "server"} onChange={(channel) => { void actions.setChannel(channel) }}
            options={[...(serverChannel ? [{ value: "server" as const, label: t("updates.channel.server") }] : []), { value: "stable", label: t("updates.channel.stable") }, { value: "beta", label: t("updates.channel.beta") }]} />
        </SettingsRow>
        <SettingsRow label={t("updates.installOnQuit.label")} description={t("updates.installOnQuit.hint")}>
          <Switch aria-label={t("updates.installOnQuit.label")} checked={status.installOnQuit} onCheckedChange={(value) => { void actions.setInstallOnQuit(value) }} />
        </SettingsRow>
        {status.available && <SettingsRow label={t("updates.available", { version: status.available.version, size: status.available.size ? formatBytes(status.available.size) : "" })} description={t("updates.availableFrom", { source: t(`updates.sourceName.${status.available.source}`) })} stacked>
          {status.phase === "downloading" && <SettingsStatus tone="busy">{t("updates.downloading", { percent: String(percent) })}</SettingsStatus>}
          {status.phase === "installing" && <SettingsStatus tone="busy">{t("updates.installing")}</SettingsStatus>}
          {notes && <div style={{ maxHeight: 160, overflowY: "auto", whiteSpace: "pre-line" }}><SettingsCaption><strong>{t("updates.notes")}</strong>{": "}{notes.slice(0, 4000)}</SettingsCaption></div>}
          {status.notifyOnly && <SettingsCaption>{t("updates.manualOnly")}</SettingsCaption>}
          {status.available.releaseUrl && <Button variant="outline" size="sm" onClick={() => { actions.openReleasePage(status.available!.releaseUrl!) }}>{t("updates.releasePage")}</Button>}
          {status.phase === "ready" && <Button size="sm" onClick={() => { void actions.install() }}>{t("updates.restart")}</Button>}
        </SettingsRow>}
        <SettingsRow label={t("updates.rollback.label")} description={status.canRollback ? t("updates.rollback.hint", { version: status.rollbackVersion ?? "" }) : t("updates.rollback.none")}>
          {confirmRollback
            ? <Button variant="outline" size="sm" onClick={() => { setConfirmRollback(false); void actions.rollback() }}>{t("updates.rollback.confirm")}</Button>
            : <Button variant="outline" size="sm" disabled={!status.canRollback || busy} onClick={() => setConfirmRollback(true)}>{t("updates.rollback.label")}</Button>}
        </SettingsRow>
      </>}
    </SettingsGroup>
    {resultText && status.lastCheckResult !== "available" && <SettingsStatus tone={result === "up-to-date" || result === "no-releases" ? "ok" : "warning"}>{resultText}{status.lastError ? `: ${status.lastError}` : ""}</SettingsStatus>}
    {status.unconfirmed && <SettingsCaption>{t("updates.unconfirmed")}</SettingsCaption>}
    {status.lastRollbackReason && <SettingsCaption>{t("updates.lastRollback", { reason: status.lastRollbackReason })}</SettingsCaption>}
  </SettingsSection>
}
