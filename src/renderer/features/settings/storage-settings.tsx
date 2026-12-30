import { useT } from "../../lib/i18n"
import { AgentProcessSettings } from "./agent-process-settings"
import { JanitorSettings } from "./janitor-settings"
import { SettingsSection } from "./settings-layout"

/** Сервер → «Уборка и место»: what Gora removes after agents by itself, and how long their previews keep running. */
export function StorageSettings() {
  const t = useT()
  return <>
    <SettingsSection id="cleanup" title={t("settings.content.panes.cleanup.title")} description={t("settings.content.panes.cleanup.description")}><JanitorSettings /></SettingsSection>
    <SettingsSection id="previews" title={t("settings.content.panes.previews.title")} description={t("settings.content.panes.previews.description")}><AgentProcessSettings /></SettingsSection>
  </>
}
