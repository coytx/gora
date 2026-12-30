import { PhonePairingSection } from "./phone-pairing-section"
import { useSettingsDraft } from "../../../features/settings/settings-collection"
import { useSetAtom } from "jotai"
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react"
import {
  AlertTriangle,
  Loader2,
  RefreshCw,
  RotateCcw,
  Server,
  Trash2,
  Unplug,
} from "../../../icons/gora"
import type { ProviderAvailabilitySnapshot, ProviderPublicStatus } from "../../../../shared/provider-policy"
import {
  providerStatusSource,
  type ProviderStatusSource,
} from "../../../features/agents/hooks/use-provider-availability"
import { agentsSettingsDialogActiveTabAtom } from "../../../lib/atoms"
import { applyRuntimeTargetStatus, useRuntimeTarget, type RuntimeTargetStatus } from "../../../lib/runtime-target"
import { trpc, trpcClient } from "../../../lib/trpc"
import { cn } from "../../../lib/utils"
import { Button } from "../../ui/button"
import { IconAction } from "../../ui/icon-action"
import { Input } from "../../ui/input"
import type { Translate } from "../../../../shared/i18n"
import { currentLocale, currentIntlLocale, translate, useT } from "../../../lib/i18n"
import { describeRuntimeStatus, describeTunnel } from "../../server-offline-screen"
import {
  BOOTSTRAP_CODE_PATH,
  DEFAULT_IDENTITY_FILE,
  DEFAULT_TUNNEL_USER,
  createRuntimeTabController,
  type ConnectError,
  type DeviceRow,
  type RuntimeTabApi,
  type RuntimeTabController,
  type RuntimeTabState,
} from "./server-runtime-controller"
import { WebAccessSection } from "./web-access-section"
import { ModelApiSection } from "./model-api-section"
import { createDeviceAccessController, type DeviceAccessState } from "./device-access-controller"
import { createDeviceAccessApi, DeviceAccessView, type DeviceAccessActions } from "./device-access-section"
import { clearTranscriptCache } from "../../../features/agents/lib/transcript-lifecycle"
import { ServerInstallerDialog } from "../../../features/server-installer"

/**
 * Settings → Server (server-runtime slice S17, task 3.5): one place for where
 * Gora runs, the devices registered on the server, the provider status of the
 * ACTIVE target and the storage state.
 *
 * Wording comes from the settingsSystem language pack. Nothing here can display the device token — the renderer never
 * receives it; the only secret handled is the one-time bootstrap code, which
 * is cleared from the form after it was submitted.
 */


/** Server file layout of the documented deployment (deploy/server/compose.yml). */
export const SERVER_FILE_ROOTS = ["/srv/gora/files/workspaces", "/srv/gora/files/library"] as const
export const SERVER_PROFILE_ROOT = "/srv/gora/profile"




function Bi({ text, className }: { text: string; className?: string }) {
  return (
    <div className={className}>
      <div>{text}</div>
    </div>
  )
}

/** A bilingual line from another module ({ru, en}) in the current language. */
const pick = (line: { ru: string; en: string }) => (currentLocale() === "en" ? line.en : line.ru)

function formatTime(value: number | null): string {
  if (!value) return translate("settingsSystem.server.never")
  return new Intl.DateTimeFormat(currentIntlLocale(), { dateStyle: "medium", timeStyle: "short" }).format(value)
}

function statusDotClass(target: RuntimeTargetStatus | null): string {
  switch (target?.status) {
    case "connected":
      return "bg-positive"
    case "connecting":
    case "version-mismatch":
      return "bg-warning"
    case "offline":
    case "unauthenticated":
      return "bg-negative"
    default:
      return "bg-muted-foreground"
  }
}

function SectionTitle({ text }: { text: string }) {
  return <h4 className="text-caption font-semibold text-foreground">{text}</h4>
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all text-foreground">{children}</dd>
    </>
  )
}

function Field({
  id,
  label,
  help,
  children,
}: {
  id: string
  label: string
  help?: string
  children: ReactNode
}) {
  return (
    <div className="space-y-2">
      <label className="text-meta font-medium text-foreground" htmlFor={id}>
        {label}
      </label>
      {children}
      {help ? <Bi text={help} className="text-meta text-muted-foreground" /> : null}
    </div>
  )
}

const VALIDATION_KEYS: Record<string, string> = {
  "host-required": "settingsSystem.server.valHostRequired",
  "code-required": "settingsSystem.server.valCodeRequired",
  "port-invalid": "settingsSystem.server.valPortInvalid",
  "identity-tilde": "settingsSystem.server.valIdentityTilde",
}

function connectErrorLine(error: ConnectError, t: Translate): { text: string } {
  if (error.kind === "validation") return { text: t(VALIDATION_KEYS[error.code]) }
  return { text: error.message }
}

// ── Provider data handed to the view ─────────────────────────────────────────

export interface ProviderSectionData {
  state: "loading" | "ready" | "error" | "blocked"
  snapshot: ProviderAvailabilitySnapshot | null
  error: string | null
}

export interface ServerRuntimeTabViewProps {
  target: RuntimeTargetStatus | null
  state: RuntimeTabState
  actions: Pick<
    RuntimeTabController,
    | "setField"
    | "submitConnect"
    | "askDisconnect"
    | "cancelDisconnect"
    | "disconnect"
    | "reconnect"
    | "restart"
    | "refreshDevices"
    | "askRevoke"
    | "cancelRevoke"
    | "confirmRevoke"
  >
  providers: ProviderSectionData
  providerSource: ProviderStatusSource
  /** Procedures the server runtime still refuses (S16 split); null when unknown/local. */
  unavailableProcedures: readonly string[] | null
  embedded?: boolean
  onOpenProviders?: () => void
  /** Which settings page renders: connection, devices or server folders («all» outside the settings pages). */
  part?: ServerRuntimePart
  /**
   * Roles, sessions, tokens and audit (`runtime.access.*`). Absent, or
   * `unavailable` on a server without it, keeps the plain device list.
   */
  access?: { state: DeviceAccessState; actions: DeviceAccessActions }
}

export type ServerRuntimePart = "all" | "connection" | "devices" | "files"

export function ServerRuntimeTabView(props: ServerRuntimeTabViewProps) {
  const t = useT()
  const { target, state, actions, providers, providerSource, unavailableProcedures, onOpenProviders, embedded, part = "all", access } = props
  const accessView = access && access.state.status !== "unavailable" ? access : null
  const show = (name: Exclude<ServerRuntimePart, "all">) => part === "all" || part === name
  const isServer = target?.kind === "server"
  const connected = isServer && target.status === "connected"
  const restartRequired = !!target?.restartRequired || state.connect.outcome?.restartRequired === true
  // Direction of the pending switch; a fresh connect outcome always means "to the server".
  const restartLine =
    target?.restartRequired && target.configured.kind === "local" ? t("settingsSystem.server.restartToLocal") : t("settingsSystem.server.restartToServer")
  const pendingServer = !isServer && !!target?.restartRequired && target.configured.kind === "server"
  const pendingLocal = isServer && !!target?.restartRequired && target.configured.kind === "local"
  const canDisconnect = (isServer && !pendingLocal) || pendingServer
  const busy = state.action.running
  const canShowConnectForm =
    !!target && target.kind === "local" && !target.restartRequired && !state.connect.outcome?.restartRequired
  const [installerOpen, setInstallerOpen] = useState(false)
  const status = describeRuntimeStatus(target)
  const tunnelLine = target ? describeTunnel(target) : null

  return (
    <div className={`settings-section-content space-y-6 ${embedded ? "" : "p-6"}`}>
      {show("connection") && !embedded && <div className="space-y-2">
        <h3 className="text-caption font-semibold text-foreground">{t("settingsSystem.server.serverRuntimeTitle")}</h3>
        <Bi text={t("settingsSystem.server.intro")} className="text-meta text-muted-foreground" />
      </div>}

      {/* ── 1. Connection ─────────────────────────────────────────────── */}
      {show("connection") && <section className="space-y-3" data-section="connection" data-settings-section="connection">
        <SectionTitle text={t("settingsSystem.server.connection")} />
        {embedded && <Bi text={t("settingsSystem.server.intro")} className="settings-caption" />}

        <div className="settings-card">
          <div className="flex items-center gap-2 text-caption font-medium text-foreground">
            <span className={cn("inline-block size-2 rounded-full", statusDotClass(target))} aria-hidden />
            <span data-testid="runtime-status">{pick(status)}</span>
          </div>
          <details className="settings-more" data-testid="connection-details">
            <summary>{t("settingsSystem.server.details")}</summary>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-meta">
              <Row label={t("settingsSystem.server.runsOn")}>
                {isServer ? t("settingsSystem.server.serverWithId", { id: target.serverId ?? "—" }) : t("settingsSystem.server.thisMac")}
              </Row>
              {isServer ? <Row label={t("settingsSystem.server.profile")}>{target.profileId ?? "—"}</Row> : null}
              {isServer && target.sshHost ? <Row label={t("settingsSystem.server.sshHost")}>{target.sshHost}</Row> : null}
              {isServer && tunnelLine ? <Row label={t("settingsSystem.server.tunnel")}>{tunnelLine}</Row> : null}
              {isServer ? <Row label={t("settingsSystem.server.protocol")}>v{target.protocolVersion}</Row> : null}
              {target?.restartRequired ? (
                <Row label={t("settingsSystem.server.savedForNextLaunch")}>
                  {target.configured.kind === "server"
                    ? (target.configured.sshHost ? t("settingsSystem.server.serverWithHost", { id: target.configured.serverId, host: target.configured.sshHost }) : t("settingsSystem.server.serverWithId", { id: target.configured.serverId }))
                    : t("settingsSystem.server.thisMac")}
                </Row>
              ) : null}
            </dl>
          </details>
          {target?.lastError && isServer ? <p className="break-all text-meta text-negative">{target.lastError}</p> : null}
        </div>

        {restartRequired ? (
          <div
            className="flex items-center justify-between gap-3 rounded-lg border border-primary/40 bg-primary/5 p-3"
            data-testid="restart-required"
          >
            <Bi text={restartLine} className="text-meta text-foreground" />
            <Button size="sm" onClick={() => void actions.restart()} disabled={busy !== null}>
              {busy === "restart" ? (
                <Loader2 className="mr-2 size-4 animate-spin" />
              ) : (
                <RotateCcw className="mr-2 size-4" />
              )}
              {busy === "restart" ? t("settingsSystem.server.restarting") : t("settingsSystem.server.restartNow")}
            </Button>
          </div>
        ) : null}

        {state.action.error ? (
          <p role="alert" className="break-all text-meta text-negative">
            {state.action.error}
          </p>
        ) : null}

        {isServer || canDisconnect ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              {isServer ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void actions.reconnect()}
                  disabled={busy !== null || target.status === "connecting"}
                >
                  {busy === "reconnect" ? (
                    <Loader2 className="mr-2 size-4 animate-spin" />
                  ) : (
                    <RefreshCw className="mr-2 size-4" />
                  )}
                  {busy === "reconnect" ? t("settingsSystem.server.reconnecting") : t("settingsSystem.server.reconnect")}
                </Button>
              ) : null}
              {canDisconnect && !state.confirmDisconnect ? (
                <Button size="sm" variant="outline" onClick={actions.askDisconnect} disabled={busy !== null}>
                  <Unplug className="mr-2 size-4" />
                  {isServer ? t("settingsSystem.server.disconnect") : t("settingsSystem.server.forgetServer")}
                </Button>
              ) : null}
            </div>
            {canDisconnect && state.confirmDisconnect ? (
              <div className="space-y-3 rounded-lg border border-border p-3" data-testid="disconnect-confirm">
                <Bi text={t("settingsSystem.server.disconnectWarning")} className="text-meta text-foreground" />
                <div className="flex gap-2">
                  <Button size="sm" variant="destructive" onClick={() => void actions.disconnect()} disabled={busy !== null}>
                    {busy === "disconnect" ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
                    {t("settingsSystem.server.disconnectConfirm")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={actions.cancelDisconnect} disabled={busy !== null}>
                    {t("settingsSystem.server.cancel")}
                  </Button>
                </div>
              </div>
            ) : null}
            {isServer ? (
              <Bi text={t("settingsSystem.server.alreadyServer")} className="text-meta text-muted-foreground" />
            ) : null}
          </div>
        ) : null}

        {canShowConnectForm ? (
          <div className="settings-card flex-row items-center justify-between gap-3" data-testid="install-server-card">
            <div className="min-w-0">
              <div className="text-caption font-medium text-foreground">{t("settingsSystem.server.installTitle")}</div>
              <Bi text={t("settingsSystem.server.installHint")} className="text-meta text-muted-foreground" />
            </div>
            <Button size="sm" onClick={() => setInstallerOpen(true)}>{t("settingsSystem.server.installButton")}</Button>
          </div>
        ) : null}
        <ServerInstallerDialog open={installerOpen} onClose={() => setInstallerOpen(false)} />

        {canShowConnectForm ? (
          <form
            className="settings-card"
            data-testid="connect-form"
            onSubmit={(event) => {
              event.preventDefault()
              void actions.submitConnect()
            }}
          >
            <div className="text-caption font-medium text-foreground">{t("settingsSystem.server.connectTitle")}</div>
            <Bi text={t("settingsSystem.server.codeHelp", { path: BOOTSTRAP_CODE_PATH })} className="text-meta text-muted-foreground" />
            <div className="grid gap-3 sm:grid-cols-2">
              <Field id="runtime-ssh-host" label={t("settingsSystem.server.fieldHost")}>
                <Input
                  id="runtime-ssh-host"
                  placeholder="gora.example.com"
                  value={state.form.sshHost}
                  onChange={(event) => actions.setField("sshHost", event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
              <Field id="runtime-ssh-user" label={t("settingsSystem.server.fieldUser")}>
                <Input
                  id="runtime-ssh-user"
                  placeholder={DEFAULT_TUNNEL_USER}
                  value={state.form.sshUser}
                  onChange={(event) => actions.setField("sshUser", event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
              <Field id="runtime-ssh-port" label={t("settingsSystem.server.fieldPort")}>
                <Input
                  id="runtime-ssh-port"
                  inputMode="numeric"
                  placeholder="22"
                  value={state.form.sshPort}
                  onChange={(event) => actions.setField("sshPort", event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
              <Field id="runtime-identity" label={t("settingsSystem.server.fieldIdentity")} help={t("settingsSystem.server.identityHelp")}>
                <Input
                  id="runtime-identity"
                  placeholder={DEFAULT_IDENTITY_FILE}
                  value={state.form.identityFile}
                  onChange={(event) => actions.setField("identityFile", event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
            </div>
            <Field id="runtime-bootstrap-code" label={t("settingsSystem.server.fieldCode")}>
              <Input
                id="runtime-bootstrap-code"
                type="password"
                placeholder={BOOTSTRAP_CODE_PATH}
                value={state.form.bootstrapCode}
                onChange={(event) => actions.setField("bootstrapCode", event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field id="runtime-device-label" label={t("settingsSystem.server.fieldLabel")}>
              <Input
                id="runtime-device-label"
                value={state.form.deviceLabel}
                onChange={(event) => actions.setField("deviceLabel", event.target.value)}
                autoComplete="off"
              />
            </Field>
            <Bi text={t("settingsSystem.server.hostKeyHelp")} className="text-meta text-muted-foreground" />
            {state.connect.error ? (
              <p role="alert" className="break-all text-meta text-negative">
                {connectErrorLine(state.connect.error, t).text}
              </p>
            ) : null}
            <div className="flex justify-end">
              <Button type="submit" size="sm" disabled={state.connect.status === "pending"}>
                {state.connect.status === "pending" ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
                {state.connect.status === "pending" ? t("settingsSystem.server.connecting") : t("settingsSystem.server.connect")}
              </Button>
            </div>
          </form>
        ) : null}
      </section>}

      {part === "devices" ? connected ? <PhonePairingSection /> : (
        <section className="space-y-3" data-section="phone-pairing" data-settings-section="phone-pairing">
          <h4 className="text-caption font-semibold text-foreground">{t("settingsSystem.server.pairPhone")}</h4>
          <div className="settings-group">
            <p className="settings-status" role="status"><span className="settings-status-dot" aria-hidden="true" />{t("settingsSystem.server.unavailableLocal")}</p>
            <p className="settings-caption">
              {t("settingsSystem.server.pairPhoneHint")}
            </p>
          </div>
        </section>
      ) : null}

      {/* ── 2. Devices ────────────────────────────────────────────────── */}
      {show("devices") && <section className="space-y-3" data-section="devices" data-settings-section="trusted-devices">
        <div className="flex items-center justify-between gap-3">
          <SectionTitle text={t("settingsSystem.server.devices")} />
          {connected ? (
            <Button
              size="icon"
              variant="ghost"
              aria-label={t("settingsSystem.server.devicesRefresh")}
              title={t("settingsSystem.server.devicesRefresh")}
              onClick={() => {
                void actions.refreshDevices()
                if (access) void access.actions.refresh()
              }}
              disabled={state.devices.status === "loading" || access?.state.status === "loading"}
            >
              <RefreshCw className={cn("size-4", (state.devices.status === "loading" || access?.state.status === "loading") && "animate-spin")} />
            </Button>
          ) : null}
        </div>
        {!connected ? (
          <div className="settings-group">
            <p className="settings-status" role="status"><span className="settings-status-dot" aria-hidden="true" />{t("settingsSystem.server.unavailableLocal")}</p>
            <Bi text={t("settingsSystem.server.devicesOnlyOnServer")} className="settings-caption" />
          </div>
        ) : accessView ? (
          <DeviceAccessView state={accessView.state} actions={accessView.actions} />
        ) : (
          <DeviceList state={state} actions={actions} />
        )}
      </section>}

      {part === "all" && connected ? <PhonePairingSection /> : null}

      {(part === "all" || part === "devices") && connected ? <WebAccessSection /> : null}
      {part === "all" && connected ? <ModelApiSection /> : null}

      {/* ── 3. Agents & providers ─────────────────────────────────────── */}
      {part === "all" && <section className="space-y-3" data-section="providers" data-settings-section="provider-status">
        <SectionTitle text={t("settingsSystem.server.providers")} />
        <ProviderStatus
          providers={providers}
          source={providerSource}
          unavailableProcedures={unavailableProcedures}
          onOpenProviders={onOpenProviders}
        />
      </section>}

      {/* ── 4. Storage ────────────────────────────────────────────────── */}
      {part === "all" && <section className="space-y-3" data-section="storage" data-settings-section="storage">
        <SectionTitle text={t("settingsSystem.server.storage")} />
        <div className="settings-card">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-meta">
            <Row label={t("settingsSystem.server.database")}>{isServer ? t("settingsSystem.server.databaseServer", { path: SERVER_PROFILE_ROOT }) : t("settingsSystem.server.databaseLocal")}</Row>
            <Row label={t("settingsSystem.server.fileRoots")}>
              {isServer ? (
                <ul className="space-y-1 font-mono">
                  {SERVER_FILE_ROOTS.map((root) => (
                    <li key={root}>{root}</li>
                  ))}
                </ul>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </Row>
            <Row label={t("settingsSystem.server.finder")}>
              <span data-testid="finder-status" className="inline-flex h-5 items-center rounded-sm bg-muted px-2 text-meta text-muted-foreground">
                {t("settingsSystem.server.finderSeparate")}
              </span>
            </Row>
          </dl>
          {isServer ? (
            <Bi text={t("settingsSystem.server.fileRootsNote")} className="text-meta text-muted-foreground" />
          ) : null}
          <Bi text={t("settingsSystem.server.finderNote")} className="text-meta text-muted-foreground" />
        </div>
      </section>}
    </div>
  )
}

function DeviceList({
  state,
  actions,
}: {
  state: RuntimeTabState
  actions: Pick<RuntimeTabController, "refreshDevices" | "askRevoke" | "cancelRevoke" | "confirmRevoke">
}) {
  const t = useT()
  const { devices, revoke } = state
  if (devices.status === "idle" || (devices.status === "loading" && devices.items.length === 0)) {
    return (
      <div className="flex items-center gap-2 text-meta text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {t("settingsSystem.server.devicesLoading")}
      </div>
    )
  }
  return (
    <div className="space-y-2">
      {devices.error ? (
        <div className="flex items-center justify-between gap-3 text-meta text-negative" role="alert">
          <span className="break-all">{devices.error}</span>
          <Button size="sm" variant="ghost" onClick={() => void actions.refreshDevices()}>
            {t("settingsSystem.server.retryLabel")}
          </Button>
        </div>
      ) : null}
      {devices.status === "ready" && devices.items.length === 0 ? (
        <p className="text-meta text-muted-foreground">{t("settingsSystem.server.devicesEmpty")}</p>
      ) : null}
      <ul className="settings-group">
        {devices.items.map((device) => (
          <DeviceItem key={device.id} device={device} revoke={revoke} actions={actions} />
        ))}
      </ul>
    </div>
  )
}

function DeviceItem({
  device,
  revoke,
  actions,
}: {
  device: DeviceRow
  revoke: RuntimeTabState["revoke"]
  actions: Pick<RuntimeTabController, "askRevoke" | "cancelRevoke" | "confirmRevoke">
}) {
  const t = useT()
  const isRevoked = device.revokedAt !== null
  const confirming = revoke.pendingId === device.id
  const busy = revoke.busyId === device.id
  return (
    <li
      className={cn("settings-list-item", isRevoked && "opacity-70")}
      data-device-id={device.id}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-caption font-medium text-foreground">
            <span className="truncate">{device.label}</span>
            {device.current ? (
              <span className="inline-flex h-5 items-center rounded-sm bg-primary/10 px-2 text-meta font-normal text-primary">
                {t("settingsSystem.server.thisDevice")}
              </span>
            ) : null}
            {isRevoked ? (
              <span className="inline-flex h-5 items-center rounded-sm bg-muted px-2 text-meta font-normal text-muted-foreground">
                {t("settingsSystem.server.revoked")}
              </span>
            ) : null}
          </div>
          <div className="text-meta text-muted-foreground">
            {device.platform ? `${device.platform} · ` : ""}
            {t("settingsSystem.server.lastSeen", { time: formatTime(device.lastSeenAt) })}
          </div>
        </div>
        {!isRevoked && !confirming ? (
          <IconAction label={t("settingsSystem.server.revoke")} danger onClick={() => actions.askRevoke(device.id)} disabled={revoke.busyId !== null}>
            <Trash2 className="size-4" />
          </IconAction>
        ) : null}
      </div>
      {confirming ? (
        <div className="space-y-2 rounded-lg border border-border p-3" data-testid="revoke-confirm">
          <Bi
            text={t("settingsSystem.server.revokeText", { label: device.label })}
            className="text-meta text-foreground"
          />
          {device.current ? <Bi text={t("settingsSystem.server.revokeSelfWarning")} className="text-meta text-negative" /> : null}
          {revoke.error ? (
            <p role="alert" className="break-all text-meta text-negative">
              {revoke.error}
            </p>
          ) : null}
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" onClick={() => void actions.confirmRevoke()} disabled={busy}>
              {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              {busy ? t("settingsSystem.server.revoking") : t("settingsSystem.server.revokeConfirm")}
            </Button>
            <Button size="sm" variant="ghost" onClick={actions.cancelRevoke} disabled={busy}>
              {t("settingsSystem.server.cancel")}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  )
}

const PROVIDER_REASON_KEYS: Record<string, string> = {
  "not-configured": "settingsSystem.server.reasonNotConfigured",
  "runtime-missing": "settingsSystem.server.reasonRuntimeMissing",
  "credential-rejected": "settingsSystem.server.reasonCredentialRejected",
  "status-unavailable": "settingsSystem.server.reasonStatusUnavailable",
}

function providerCredentialKey(status: ProviderPublicStatus, source: ProviderStatusSource): string | null {
  switch (status.credentialSource) {
    case "cli":
      return source.kind === "server" ? "settingsSystem.server.viaServerCli" : "settingsSystem.server.viaLocalCli"
    case "settings":
      return "settingsSystem.server.viaSettings"
    case "oauth":
      return "settingsSystem.server.viaOauth"
    default:
      return null
  }
}

function ProviderStatus({
  providers,
  source,
  unavailableProcedures,
  onOpenProviders,
}: {
  providers: ProviderSectionData
  source: ProviderStatusSource
  unavailableProcedures: readonly string[] | null
  embedded?: boolean
  onOpenProviders?: () => void
}) {
  const t = useT()
  const sourceLine = source.kind === "local" ? t("settingsSystem.server.providersLocal") : providers.state === "blocked" ? t("settingsSystem.server.providersBlocked") : t("settingsSystem.server.providersServer")
  const rows = providers.snapshot ? Object.values(providers.snapshot.providers) : []
  return (
    <div className="settings-card">
      <Bi
        text={sourceLine}
        className={cn(
          "text-meta",
          providers.state === "blocked" ? "text-negative" : "text-muted-foreground",
        )}
      />
      {providers.state === "loading" ? (
        <div className="flex items-center gap-2 text-meta text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          {t("settingsSystem.server.providersLoading")}
        </div>
      ) : null}
      {providers.state === "error" ? (
        <p role="alert" className="break-all text-meta text-negative">
          {t("settingsSystem.server.providersError")}
          {providers.error ? `: ${providers.error}` : ""}
        </p>
      ) : null}
      {providers.state === "ready" && rows.length > 0 ? (
        <ul className="divide-y divide-border" data-testid="provider-rows" data-source={source.kind}>
          {rows.map((status) => {
            const credential = providerCredentialKey(status, source)
            return (
              <li key={status.id} className="flex items-center justify-between gap-3 py-2 text-meta">
                <div className="min-w-0">
                  <span className="font-medium text-foreground">{status.label}</span>
                  {status.available && credential ? (
                    <span className="ml-2 text-muted-foreground">{t(credential)}</span>
                  ) : null}
                  {!status.available && status.reason ? (
                    <span className="ml-2 text-muted-foreground">{t(PROVIDER_REASON_KEYS[status.reason] ?? PROVIDER_REASON_KEYS["status-unavailable"])}</span>
                  ) : null}
                </div>
                <span className={cn("inline-flex shrink-0 items-center gap-2 text-meta", status.available ? "text-foreground" : "text-muted-foreground")}>
                  <span aria-hidden="true" className={cn("h-2 w-2 rounded-full", status.available ? "bg-positive" : "bg-muted-foreground")} />
                  {status.available ? t("settingsSystem.server.providerAvailable") : t("settingsSystem.server.providerUnavailable")}
                </span>
              </li>
            )
          })}
        </ul>
      ) : null}
      {source.kind === "server" && unavailableProcedures && unavailableProcedures.length > 0 ? (
        <details className="text-meta text-muted-foreground">
          <summary className="flex cursor-pointer items-center gap-2">
            <AlertTriangle className="size-3" />
            {t("settingsSystem.server.unavailableProcedures", { count: unavailableProcedures.length })}
          </summary>
          <ul className="mt-1 space-y-1 font-mono">
            {unavailableProcedures.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {onOpenProviders ? (
        <div className="flex justify-end">
          <Button size="sm" variant="outline" onClick={onOpenProviders}>
            {t("settingsSystem.server.providersOpen")}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

// ── Wiring ───────────────────────────────────────────────────────────────────

/** Remote `runtimeTarget.*` calls; statuses they return are applied at once. */
export function createRuntimeTabApi(client: Pick<typeof trpcClient, "runtimeTarget">): RuntimeTabApi {
  const runtime = client.runtimeTarget
  const apply = async (status: Promise<RuntimeTargetStatus>) => {
    const next = await status
    applyRuntimeTargetStatus(next)
    return next
  }
  return {
    connect: (input) => runtime.connect.mutate(input),
    disconnect: async () => {
      const next = await apply(runtime.disconnect.mutate())
      // Disconnected from the server: the transcripts it showed are wiped from this computer.
      await clearTranscriptCache()
      return next
    },
    reconnect: () => apply(runtime.reconnect.mutate()),
    restart: () => runtime.restart.mutate(),
    listDevices: () => runtime.listDevices.query(),
    revokeDevice: (deviceId) => runtime.revokeDevice.mutate({ deviceId }),
  }
}

export function AgentsServerRuntimeTab({ embedded = false, part = "all" }: { embedded?: boolean; part?: ServerRuntimePart } = {}) {
  const { target } = useRuntimeTarget()
  const controller = useMemo(() => createRuntimeTabController(createRuntimeTabApi(trpcClient)), [])
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
  const accessController = useMemo(() => createDeviceAccessController(createDeviceAccessApi(trpcClient)), [])
  const accessState = useSyncExternalStore(accessController.subscribe, accessController.getState, accessController.getState)
  const setActiveTab = useSetAtom(agentsSettingsDialogActiveTabAtom)

  const source = providerStatusSource(target)
  const providerQuery = trpc.providers.status.useQuery(undefined, {
    enabled: Boolean(target && !(target.kind === "local" && target.fence) && (target.kind === "local" || target.status === "connected")),
  })
  useSettingsDraft("runtime:connect", state.connect.status !== "done" && Object.values(state.form).some(Boolean))
  const providers: ProviderSectionData =
    source.kind === "server" && !source.connected
      ? { state: "blocked", snapshot: null, error: null }
      : providerQuery.isError
        ? { state: "error", snapshot: null, error: providerQuery.error?.message ?? null }
        : providerQuery.data
          ? { state: "ready", snapshot: providerQuery.data, error: null }
          : { state: "loading", snapshot: null, error: null }

  const isServer = target?.kind === "server"
  const connected = isServer && target.status === "connected"
  const capabilities = trpc.runtimeTarget.getCapabilities.useQuery(undefined, { enabled: isServer })

  useEffect(() => {
    if (!connected || part === "connection" || part === "files") return
    void controller.refreshDevices()
    void accessController.refresh()
  }, [connected, controller, accessController, part])

  return (
    <>
    <ServerRuntimeTabView
      embedded={embedded}
      target={target}
      state={state}
      actions={controller}
      providers={providers}
      providerSource={source}
      unavailableProcedures={isServer ? (capabilities.data?.unavailableProcedures ?? null) : null}
      onOpenProviders={() => setActiveTab("providers")}
      part={part}
      access={{ state: accessState, actions: accessController }}
    />
    </>
  )
}

