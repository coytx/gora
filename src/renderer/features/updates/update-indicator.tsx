import { RotateCw } from "../../icons/gora"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip"
import { useT } from "../../lib/i18n"
import { useUpdaterActions, useUpdaterStatus } from "./use-updater"

/** Quiet button at the bottom of the left rail: appears only when an update is downloaded and verified. */
export function UpdateIndicator() {
  const t = useT()
  const status = useUpdaterStatus()
  const actions = useUpdaterActions()
  if (!status) return null
  // Installs that cannot update in place (a .deb, the Windows portable exe) still hear about a new version: the button opens its release page.
  const releaseUrl = status.notifyOnly && status.available ? status.available.releaseUrl : null
  if (status.phase !== "ready" && !releaseUrl) return null
  const label = releaseUrl ? t("updates.available", { version: status.available!.version, size: "" }) : t("updates.indicator.ready")
  return <Tooltip>
    <TooltipTrigger asChild>
      <button className="gora-update-indicator" aria-label={label} onClick={() => { if (releaseUrl) actions.openReleasePage(releaseUrl); else void actions.install() }}><RotateCw /></button>
    </TooltipTrigger>
    <TooltipContent side="bottom">{label}</TooltipContent>
  </Tooltip>
}
