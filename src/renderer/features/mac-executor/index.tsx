import { useEffect, useState } from "react"
import { Checkbox } from "../../components/ui/checkbox"
import { Button } from "../../components/ui/button"
import { SettingsActions, SettingsCaption, SettingsGroup, SettingsRow, SettingsStatus } from "../settings/settings-layout"
import { NumberInput } from "../../components/ui/number-input"
import { SegmentedControl } from "../../components/ui/segmented-control"
import { executorScopeLabel, type AccessRequestView, type MacExecutorBridge } from "../../../shared/executor-protocol/local-api"
import type { Scope } from "../../../shared/executor-protocol"
import { translate, useT } from "../../lib/i18n"

import { MacStatusPill } from "./mac-status"
import { openMacAccessSettings } from "../status-bar/status-bar-actions"
import { useExecutor, standingUntil, stopAllAccess } from "./executor-state"

export { formatLeft, standingUntil, stopAllAccess, useExecutor } from "./executor-state"
const BROAD: readonly Scope[] = ["ui.app", "terminal", "computer.full"]
/** «До конца задачи»: the grant still ends with the run; this is only its safety ceiling (TASK_GRANT_DURATION_MS in the protocol). */
const TASK_END_MS = 12 * 60 * 60_000
const BROAD_TERMS_MS = [900000, 1800000, 3600000, TASK_END_MS]
const CONNECTION_KEYS: Record<string, string> = { connected: "connected", connecting: "connecting", handshaking: "connecting", stopped: "stopped", reconnecting: "reconnecting", disconnected: "disconnected", unpaired: "unpaired" }
/** Connection state label in the current language; unknown states read as «no connection». */
export const connectionLabel = (connection: string): string => translate(`macDock.macExecutor.connection.${CONNECTION_KEYS[connection] ?? "disconnected"}`)
export function AccessRequestDialog({ view, api }: { view: AccessRequestView; api: MacExecutorBridge }) {
  const t = useT()
  const [scopes, setScopes] = useState<Scope[]>(view.request.scopes), [duration, setDuration] = useState(() => {
    const requested = view.request.requestedDurationMs, broad = view.request.scopes.some(s => BROAD.includes(s))
    return requested && requested <= (broad ? 3600000 : 14400000) && (!broad || [900000, 1800000, 3600000].includes(requested)) ? requested : 1800000
  }), [busy, setBusy] = useState(false), [error, setError] = useState<string>()
  const broad = scopes.some(s => BROAD.includes(s))
  useEffect(() => { if (broad && !BROAD_TERMS_MS.includes(duration)) setDuration(1800000) }, [broad, duration])
  const untilTaskEnd = duration === TASK_END_MS
  const decide = async (decision: "approved" | "denied", always = false) => { setBusy(true); setError(undefined); try { const result = await api.decide({ requestId: view.requestId, approvalToken: view.approvalToken, decision, durationMs: duration, scopes, ...(always ? { always: true } : {}) }); if (!result.ok) setError(result.code === "VAULT_UNLOCKED" ? t("macDock.macExecutor.request.vaultUnlocked") : result.code === "STANDING_NOT_CONFIRMED" ? t("macDock.macExecutor.request.alwaysDeclined") : result.code === "STANDING_FAILED" ? t("macDock.macExecutor.request.alwaysFailed") : t("macDock.macExecutor.request.decideFailed")) } catch { setError(t("macDock.macExecutor.request.noReply")) } finally { setBusy(false) } }
  const request = view.request
  return <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/60 p-5"><section role="dialog" aria-modal="true" aria-labelledby="executor-request-title" className="max-h-[90vh] w-full max-w-2xl overflow-auto rounded-xl border border-hairline bg-background p-6 text-foreground shadow-float">
    <h2 id="executor-request-title" className="text-lead font-semibold">{t("macDock.macExecutor.request.title")}</h2>
    <p className="mt-2 text-body text-ink-secondary">{t("macDock.macExecutor.request.meta", { server: view.serverLabel, agent: request.agent.name, engine: request.agent.engine, taskId: request.taskId })}</p>
    <p className="mt-3 text-meta text-muted-foreground">{t("macDock.macExecutor.request.explanation")}</p><blockquote className="whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-body">{request.intent}</blockquote>
    <fieldset className="mt-4 space-y-2"><legend className="text-body font-medium">{t("macDock.macExecutor.request.legend")}</legend>{request.scopes.map(scope => <label key={scope} className="flex items-start gap-2 text-body"><Checkbox className="mt-0.5" checked={scopes.includes(scope)} onCheckedChange={checked => setScopes(current => checked === true ? [...current, scope] : current.filter(s => s !== scope))} /><span>{executorScopeLabel(scope, t)}</span></label>)}</fieldset>
    {request.install && <p className="mt-3 break-all text-body">{t("macDock.macExecutor.request.app", { name: request.install.displayName })}<br />{request.install.kind}: {request.install.identifier}<br />{t("macDock.macExecutor.request.source", { source: request.install.source })}<br />{t("macDock.macExecutor.request.publisher", { value: request.install.expectedTeamId ?? t("macDock.macExecutor.request.needsConfirm") })}<br />{t("macDock.macExecutor.request.sha", { value: request.install.expectedSha256 ?? t("macDock.macExecutor.request.needsConfirm") })}</p>}
    {request.fileRoots && <p className="mt-3 whitespace-pre-wrap text-body">{t("macDock.macExecutor.request.folders")}<br />{request.fileRoots.map(root => t(root.mode === "rw" ? "macDock.macExecutor.request.folderRw" : "macDock.macExecutor.request.folderRo", { path: root.path })).join("\n")}</p>}
    {request.uiTargets && <p className="mt-3 text-body">{t("macDock.macExecutor.request.apps", { apps: request.uiTargets.map(target => target.bundleId).join(", ") })}</p>}
    <div className="mt-4 flex flex-wrap items-center gap-2 text-body">{t("macDock.macExecutor.request.term")} {broad ? <SegmentedControl size="sm" aria-label={t("macDock.macExecutor.request.termLabel")} value={String(duration)} onChange={v => setDuration(Number(v))} options={[...[15, 30, 60].map(minutes => ({ value: String(minutes * 60000), label: t("macDock.macExecutor.minutes", { minutes }) })), { value: String(TASK_END_MS), label: t("macDock.macExecutor.request.untilTaskEnd") }]} /> : <><NumberInput aria-label={t("macDock.macExecutor.request.termMinutesLabel")} size="sm" min={1} max={240} step={5} disabled={untilTaskEnd} suffix={t("macDock.macExecutor.request.minutesSuffix")} className="w-[128px]" value={Math.round(Math.min(duration, 240 * 60000) / 60000)} onChange={v => { if (v !== null) setDuration(Math.round(v * 60000)) }} /> <label className="flex items-center gap-2"><Checkbox checked={untilTaskEnd} onCheckedChange={checked => setDuration(checked === true ? TASK_END_MS : 1800000)} /><span>{t("macDock.macExecutor.request.untilTaskEnd")}</span></label></>} {untilTaskEnd ? t("macDock.macExecutor.request.taskEndNote") : t("macDock.macExecutor.request.orTaskEnd")}</div>
    {broad && <div className="mt-3 rounded-md border border-hairline-strong p-3 text-body"><strong>{t("macDock.macExecutor.request.notSandbox")}</strong> {t("macDock.macExecutor.request.notSandboxBody")}<p className="mt-1">{t("macDock.macExecutor.request.vaultClosed")}</p><p className="mt-1 text-ink-secondary">{t("macDock.macExecutor.request.copies")}</p></div>}
    {view.permissions.filter(p => p.status !== "granted").map((p, index) => <p className="mt-2 text-body" key={index}>{t("macDock.macExecutor.request.notGranted", { name: permissionLabel(p.permission) })}{p.bundleId ? ` (${p.bundleId})` : ""} <button type="button" className="underline" onClick={() => void api.openPermission(p.permission)}>{t("macDock.macExecutor.request.openSettings")}</button></p>)}
    {(view.blockedReason || error) && <p role="alert" className="mt-3 text-body text-destructive">{error ?? view.blockedReason}</p>}
    {view.alwaysAvailable && <p className="mt-3 text-meta text-muted-foreground">{t("macDock.macExecutor.request.alwaysNote")}</p>}
    <div className="mt-5 flex flex-wrap justify-end gap-2"><Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("denied")}>{t("macDock.macExecutor.request.deny")}</Button>{view.alwaysAvailable && <Button size="sm" variant="outline" disabled={busy || scopes.length === 0} onClick={() => void decide("approved", true)}>{t("macDock.macExecutor.request.always")}</Button>}<Button size="sm" disabled={busy || scopes.length === 0} onClick={() => void decide("approved")}>{busy ? t("macDock.macExecutor.request.checking") : view.blockedReason ? t("macDock.macExecutor.request.retryAllow") : untilTaskEnd ? t("macDock.macExecutor.request.allowTask") : t("macDock.macExecutor.request.allowTimed")}</Button></div>
  </section></div>
}
const PERMISSION_KEYS: Record<string, string> = { accessibility: "accessibility", "screen-recording": "screenRecording", automation: "automation", "full-disk-access": "fullDiskAccess" }
/** macOS permission name in the current language; unknown ids are shown as they are. */
export const permissionLabel = (permission: string): string => PERMISSION_KEYS[permission] ? translate(`macDock.macExecutor.permission.${PERMISSION_KEYS[permission]}`) : permission

export function MacExecutorSurface() {
  const t = useT()
  const { state, api } = useExecutor()
  useEffect(() => api?.onOpenSettings?.(openMacAccessSettings), [api])
  if (!api) return null
  return <>
    {state.unresolvedCleanup?.length ? <aside className="fixed bottom-4 right-4 z-[270] max-w-md rounded-lg border border-hairline-strong bg-background p-4 text-foreground shadow-float"><strong className="text-body">{t("macDock.macExecutor.surface.cleanupTitle")}</strong><p className="my-2 text-body text-ink-secondary">{t("macDock.macExecutor.surface.cleanupBody")}</p>{state.unresolvedCleanup.map(work => <div key={`${work.grantId}:${work.workId}`} className="my-2 text-body"><p>{t(work.pending ? "macDock.macExecutor.surface.stopping" : "macDock.macExecutor.surface.unknownOutcome", { workId: work.workId })}</p>{!work.pending && <Button size="sm" variant="outline" onClick={() => void api.acknowledgeStoppedWork(work.grantId, work.workId)}>{t("macDock.macExecutor.surface.ack")}</Button>}</div>)}</aside> : null}
    {state.permissionHandoff && <div className="fixed right-4 top-4 z-[260] max-w-md rounded-lg border border-hairline bg-background p-4 text-foreground shadow-float"><strong className="text-body">{t("macDock.macExecutor.surface.permissionTitle")}</strong><p className="my-2 text-body text-ink-secondary">{t("macDock.macExecutor.surface.permissionBody", { name: permissionLabel(state.permissionHandoff.permission) })}</p><Button size="sm" variant="outline" onClick={() => void api.finishPermission()}>{t("macDock.macExecutor.surface.done")}</Button></div>}
    {/* The live access itself is an item of the status bar; this pill only stands in while no bar is drawn. */}
    <MacStatusPill />
    {state.requests[0] && <AccessRequestDialog key={state.requests[0].requestId} view={state.requests[0]} api={api} />}
    {!state.requests.length && state.handoffs[0] && <div className="fixed right-4 top-4 z-[250] max-w-md rounded-lg border border-hairline bg-background p-4 text-foreground shadow-float"><strong className="text-body">{t("macDock.macExecutor.surface.handoffTitle", { app: state.handoffs[0].application })}</strong><p className="my-2 text-body text-ink-secondary">{t("macDock.macExecutor.surface.handoffBody")}</p><div className="flex gap-2"><Button size="sm" variant="outline" onClick={() => void api.runHandoff(state.handoffs[0].id)}>{t("macDock.macExecutor.surface.continueInMac")}</Button><Button size="sm" variant="ghost" onClick={() => void api.finishHandoff(state.handoffs[0].id)}>{t("macDock.macExecutor.surface.done")}</Button></div></div>}
  </>
}

/** Short summary on «Устройства и доступ»; the full setup lives in «Доступ ИИ к Mac». */
export function MacExecutorSettings({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT()
  const { state, api } = useExecutor()
  // Loaded on click: settings state touches browser storage at import time.
  const openRoute = async () => { const [{ appStore }, { openSettingsRouteAtom }] = await Promise.all([import("../../lib/jotai-store"), import("../settings/settings-state")]); appStore.set(openSettingsRouteAtom, { group: "ai", section: "mac" }) }
  if (!api) return <p className={embedded ? "text-body text-muted-foreground" : "p-4 text-body text-muted-foreground"}>{t("macDock.macExecutor.settings.notConfigured")}</p>
  const mode = !state.enabled ? t("macDock.macExecutor.settings.modeOff") : state.standing ? t("macDock.macExecutor.settings.modeStanding", { until: standingUntil(state.standing) }) : t("macDock.macExecutor.settings.modeOnRequest")
  return <SettingsGroup>
    <SettingsRow label={t("macDock.macExecutor.settings.label")} description={mode}>
      <SettingsStatus tone={state.connection === "connected" ? "ok" : state.connection === "stopped" ? "neutral" : "warning"}>{connectionLabel(state.connection)}</SettingsStatus>
    </SettingsRow>
    <SettingsActions>
      <Button size="sm" variant="outline" onClick={() => void openRoute()}>{t("macDock.macExecutor.settings.openSettings")}</Button>
      {(state.standing || state.grants.some(g => g.state !== "ended")) && <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void stopAllAccess(api, !!state.standing)}>{t("macDock.macExecutor.settings.stopAll")}</Button>}
    </SettingsActions>
    {state.error && <SettingsCaption role="alert" className="text-destructive">{state.error}</SettingsCaption>}
  </SettingsGroup>
}
