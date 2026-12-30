import { useCallback, useEffect, useRef, useState } from "react"
import type { VaultOwnerApi, VaultOwnerState } from "../../../shared/vault-owner-api"
import { Button } from "../../components/ui/button"
import { Switch } from "../../components/ui/switch"
import { trpcClient } from "../../lib/trpc"
import { translate, useT } from "../../lib/i18n"
import { SettingsCaption, SettingsGroup, SettingsRow, SettingsStatus, type SettingsStatusTone } from "../settings/settings-layout"

type LoginItem = Awaited<ReturnType<typeof trpcClient.finder.loginItem.query>>
interface Line { tone: SettingsStatusTone; text: string }

/** Polls while mounted; a failed poll keeps the last known state. */
function usePoll<T>(load: (() => Promise<T>) | null, everyMs: number) {
  const [value, setValue] = useState<T | null>(null), [failed, setFailed] = useState(false)
  const live = useRef(true)
  const refresh = useCallback(async () => {
    if (!load) return
    try { const next = await load(); if (live.current) { setValue(next); setFailed(false) } } catch { if (live.current) setFailed(true) }
  }, [load])
  useEffect(() => {
    live.current = true
    void refresh()
    const timer = setInterval(() => void refresh(), everyMs)
    return () => { live.current = false; clearInterval(timer) }
  }, [refresh, everyMs])
  return { value, failed, refresh }
}

function useAction(refresh: () => Promise<void>) {
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null)
  const run = async (operation: () => Promise<unknown>) => {
    setPending(true); setError(null)
    try { await operation() } catch (failure) { setError(failure instanceof Error ? failure.message : translate("core.diskCards.actionFailed")) }
    finally { await refresh(); setPending(false) }
  }
  return { pending, error, run }
}

export function cloudLine(state: VaultOwnerState | null, failed: boolean): Line {
  const t = translate
  if (!state) return failed ? { tone: "warning", text: t("core.diskCards.cloud.offline") } : { tone: "busy", text: t("core.diskCards.checking") }
  if (!state.vaultId) return { tone: "neutral", text: t("core.diskCards.cloud.notCreated") }
  if (state.broadControlBlocked) return { tone: "warning", text: t("core.diskCards.cloud.pausedForControl") }
  if (state.needsHeadTrust) return { tone: "warning", text: t("core.diskCards.cloud.confirmCatalog") }
  if (state.state !== "unlocked") return state.autoUnlock
    ? failed ? { tone: "warning", text: t("core.diskCards.cloud.offline") } : { tone: "busy", text: t("core.diskCards.connecting") }
    : { tone: "neutral", text: t("core.diskCards.cloud.signedOut") }
  const volume = state.privateVolume, queued = volume?.queuedWrites ?? 0
  const uploads = queued ? t("core.diskCards.cloud.queued", { count: queued }) : ""
  if (volume?.state === "mounted") return { tone: failed ? "warning" : "ok", text: (failed ? t("core.diskCards.cloud.mountedOffline") : t("core.diskCards.connectedInFinder")) + uploads }
  if (volume?.state === "busy" || volume?.state === "error") return { tone: "warning", text: volume.message ?? t("core.diskCards.cloud.diskUnavailable") }
  return { tone: "busy", text: t("core.diskCards.connecting") + uploads }
}

/** «Личное облако»: the encrypted vault as a Finder volume. Sign in once. */
function CloudCard() {
  const t = useT()
  const api = typeof window !== "undefined" ? (window as Window & { vaultOwner?: VaultOwnerApi }).vaultOwner : undefined
  const load = useCallback(() => api!.getState(), [api])
  const { value: state, failed, refresh } = usePoll(api ? load : null, 4000)
  const { pending, error, run } = useAction(refresh)
  if (!api) return <SettingsGroup aria-label={t("core.diskCards.cloud.title")}><SettingsRow label={t("core.diskCards.cloud.title")} description={<SettingsCaption>{t("core.diskCards.cloud.appOnly")}</SettingsCaption>} /></SettingsGroup>
  const line = cloudLine(state, failed)
  const command = (input: Parameters<VaultOwnerApi["command"]>[0]) => run(() => api.command(input))
  const signedIn = state?.state === "unlocked" || state?.autoUnlock === true
  return <SettingsGroup aria-label={t("core.diskCards.cloud.title")} data-testid="disk-card-cloud">
    <SettingsRow label={t("core.diskCards.cloud.title")} description={<>
      <SettingsStatus tone={line.tone}>{line.text}</SettingsStatus>
      {error && <SettingsCaption className="text-destructive">{error}</SettingsCaption>}
    </>}>
      <div className="flex flex-wrap justify-end gap-2">
        {!state?.vaultId ? state && <Button size="sm" disabled={pending} onClick={() => void command({ action: "create" })}>{t("common.create")}</Button>
          : state.needsHeadTrust ? <Button size="sm" disabled={pending || state.broadControlBlocked} onClick={() => void command({ action: "accept-head" })}>{t("core.diskCards.cloud.verify")}</Button>
          : signedIn ? <>
            <Button size="sm" disabled={pending || state.state !== "unlocked" || state.broadControlBlocked} onClick={() => void command({ action: "open-finder" })}>{t("core.diskCards.openInFinder")}</Button>
            <Button size="sm" variant="outline" disabled={pending} title={t("core.diskCards.cloud.signOutTitle")} onClick={() => void command({ action: "sign-out" })}>{t("core.diskCards.cloud.signOut")}</Button>
          </>
          : <Button size="sm" disabled={pending || state.broadControlBlocked} onClick={() => void command({ action: "unlock" })}>{t("core.diskCards.cloud.signIn")}</Button>}
      </div>
    </SettingsRow>
  </SettingsGroup>
}

/** Основные → start Gora with the computer. */
export function LoginItemRow() {
  const t = useT()
  const load = useCallback(() => trpcClient.finder.loginItem.query(), [])
  const { value, refresh } = usePoll<LoginItem>(load, 15_000)
  const { pending, run } = useAction(refresh)
  if (!value?.supported) return null
  return <SettingsGroup data-settings-section="startup" tabIndex={-1}>
    <SettingsRow label={t("core.diskCards.loginItem.label")} htmlFor="disk-login-item" description={t("core.diskCards.loginItem.description")}>
      <Switch id="disk-login-item" checked={value.enabled} disabled={pending} onCheckedChange={(enabled) => void run(() => trpcClient.finder.setLoginItem.mutate({ enabled }))} />
    </SettingsRow>
  </SettingsGroup>
}

type DriveStatus = Awaited<ReturnType<typeof trpcClient.finder.driveStatus.query>>
const loadDrive = () => trpcClient.finder.driveStatus.query()

export function driveLine(status: DriveStatus | null): Line {
  const t = translate
  if (!status) return { tone: "busy", text: t("core.diskCards.checking") }
  if (status.state === "unavailable") return { tone: "neutral", text: t("core.diskCards.drive.unavailable") }
  const uploads = status.uploading ? t("core.diskCards.drive.uploading", { count: status.uploading }) : ""
  if (status.state === "connected") return status.offline || !status.serverConnected
    ? { tone: "warning", text: t("core.diskCards.drive.noServer") + uploads }
    : { tone: "ok", text: t("core.diskCards.connectedInFinder") + uploads }
  if (status.autoMount) return { tone: "busy", text: status.serverConnected ? t("core.diskCards.connecting") : t("core.diskCards.drive.noServerConnecting") }
  return { tone: "neutral", text: t("core.diskCards.drive.notConnected") }
}

/** «Gora»: the one Finder disk — the server's files, connected until «Отключить». */
function DriveCard() {
  const t = useT()
  const { value: status, refresh } = usePoll(loadDrive, 3000)
  const { pending, error, run } = useAction(refresh)
  const line = driveLine(status)
  const on = status?.autoMount === true
  return <SettingsGroup aria-label="Gora" data-testid="disk-card-gora">
    <SettingsRow label="Gora" description={<>
      <SettingsStatus tone={line.tone}>{line.text}</SettingsStatus>
      {error && <SettingsCaption className="text-destructive">{error}</SettingsCaption>}
    </>}>
      <div className="flex flex-wrap justify-end gap-2">
        {on ? <>
          <Button size="sm" disabled={pending || status?.state !== "connected"} onClick={() => void run(() => trpcClient.finder.driveOpen.mutate())}>{t("core.diskCards.openInFinder")}</Button>
          <Button size="sm" variant="outline" disabled={pending} onClick={() => void run(() => trpcClient.finder.driveDisconnect.mutate())}>{t("core.diskCards.drive.disconnect")}</Button>
        </> : <Button size="sm" disabled={pending || status?.state === "unavailable"} onClick={() => void run(() => trpcClient.finder.driveConnect.mutate())}>{t("core.diskCards.drive.connect")}</Button>}
      </div>
    </SettingsRow>
  </SettingsGroup>
}

/** «Диски и файлы»: one disk «Gora». The «Личное облако» card (CloudCard) is
 * dormant since 0.0.113. */
export function DiskCards(_props: { serverConnected?: boolean } = {}) {
  return <div className="settings-stack">
    <DriveCard />
  </div>
}

export const dormantDiskCards = { CloudCard }
