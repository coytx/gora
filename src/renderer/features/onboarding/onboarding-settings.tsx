import { useSetAtom } from "jotai"
import { Button } from "../../components/ui/button"
import { SegmentedControl } from "../../components/ui/segmented-control"
import { SettingsSection } from "../settings/settings-layout"
import { openSettingsRouteAtom } from "../settings/settings-state"
import { useRuntimeTarget } from "../../lib/runtime-target"
import { useT } from "../../lib/i18n"
import type { Audience } from "../../../shared/onboarding"
import { onboarding, useOnboarding } from "./onboarding-store"

/** Settings → General → Profile: who works in Gora, and the invite entry that belongs to the team choice. */
export function TeamSettingsSection() {
  const t = useT()
  const { state } = useOnboarding()
  const runtime = useRuntimeTarget()
  const openSettings = useSetAtom(openSettingsRouteAtom)
  if (!state) return null
  const audience: Audience = state.audience ?? "solo"
  const local = runtime.target?.kind !== "server"
  return (
    <SettingsSection title={t("onboarding.settings.teamTitle")}>
      <div className="settings-form-section divide-y divide-border">
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex-1">
            <div className="text-caption font-medium">{t("onboarding.settings.modeLabel")}</div>
            <p className="text-meta text-muted-foreground">{t("onboarding.settings.modeHint")}</p>
          </div>
          <SegmentedControl<Audience>
            aria-label={t("onboarding.settings.modeLabel")}
            size="sm"
            value={audience}
            onChange={(value) => void onboarding.update({ audience: value })}
            options={[{ value: "solo", label: t("onboarding.settings.solo") }, { value: "team", label: t("onboarding.settings.team") }]}
          />
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center" data-team-card={local ? "needs-server" : "invite"}>
          <div className="flex-1">
            <div className="text-caption font-medium">{t(local ? "onboarding.settings.localTitle" : "onboarding.settings.soloTitle")}</div>
            <p className="text-meta text-muted-foreground">{t(local ? "onboarding.settings.localBody" : "onboarding.settings.soloBody")}</p>
          </div>
          {local
            ? <Button type="button" size="sm" onClick={() => openSettings({ group: "server", section: "connection" })}>{t("onboarding.settings.connectServer")}</Button>
            : <Button type="button" size="sm" variant="outline" onClick={() => openSettings({ group: "server", section: "team", anchor: "invites" })}>{t("onboarding.settings.invite")}</Button>}
        </div>
      </div>
    </SettingsSection>
  )
}

/** Settings → About: the first-run setup and the tour can be run again. */
export function SetupAgainSection() {
  const t = useT()
  const { state } = useOnboarding()
  if (!state) return null
  return (
    <SettingsSection title={t("onboarding.settings.rerunTitle")}>
      <div className="settings-form-section divide-y divide-border">
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex-1">
            <div className="text-caption font-medium">{t("onboarding.settings.rerunTitle")}</div>
            <p className="text-meta text-muted-foreground">{t("onboarding.settings.rerunBody")}</p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => void onboarding.restartWizard()}>{t("onboarding.settings.rerun")}</Button>
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex-1">
            <div className="text-caption font-medium">{t("onboarding.settings.tourTitle")}</div>
            <p className="text-meta text-muted-foreground">{t("onboarding.settings.tourBody")}</p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => void onboarding.restartTour()}>{t("onboarding.settings.tour")}</Button>
        </div>
      </div>
    </SettingsSection>
  )
}
