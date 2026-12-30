import { useSetAtom } from "jotai"
import { ModelApiSection } from "../../components/dialogs/settings-tabs/model-api-section"
import { Button } from "../../components/ui/button"
import { useT } from "../../lib/i18n"
import { useRuntimeTarget } from "../../lib/runtime-target"
import { trpc } from "../../lib/trpc"
import { SettingsActions, SettingsCaption, SettingsSection } from "./settings-layout"
import { settingsRouteAtom } from "./settings-state"

/** «API для своих сервисов»: Gora's models for the owner's own programs. Lives on the server and belongs to its owner, so anything else says why it is empty. */
export function ModelApiPage({ serverConnected }: { serverConnected: boolean }) {
  const t = useT()
  const setRoute = useSetAtom(settingsRouteAtom)
  const overview = trpc.runtimeTarget.modelApi.overview.useQuery(undefined, { retry: false, enabled: serverConnected })
  const runtime = useRuntimeTarget()
  if (!serverConnected) return <SettingsSection id="model-api" description={t(runtime.target?.kind === "server" ? "settings.content.panes.modelApi.serverAway" : "settings.content.panes.modelApi.needServer")}>
    <SettingsActions><Button size="sm" onClick={() => setRoute({ group: "server", section: "connection" })}>{t("settings.content.panes.modelApi.openServer")}</Button></SettingsActions>
  </SettingsSection>
  if (overview.data) return <ModelApiSection titled={false} />
  return <SettingsCaption role={overview.isError ? "status" : undefined}>{overview.isError ? t("settings.content.panes.modelApi.ownerOnly") : t("common.loading")}</SettingsCaption>
}
