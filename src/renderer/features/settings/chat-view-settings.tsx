import { useAtom } from "jotai"
import { Switch } from "../../components/ui/switch"
import { alwaysExpandTodoListAtom, showWorkspaceIconAtom } from "../../lib/atoms"
import { useT } from "../../lib/i18n"
import { SettingsGroup, SettingsRow, SettingsSection } from "./settings-layout"

/** Внешний вид → «Чаты»: how chats are drawn on this device. */
export function ChatViewSettings() {
  const t = useT()
  const [projectIcon, setProjectIcon] = useAtom(showWorkspaceIconAtom)
  const [expandTodos, setExpandTodos] = useAtom(alwaysExpandTodoListAtom)
  return <SettingsSection id="chat-view" title={t("settings.content.panes.chatView.title")}>
    <SettingsGroup>
      <SettingsRow label={t("settingsGeneral.appearanceTab.projectIcon")} description={t("settingsGeneral.appearanceTab.projectIconHint")}>
        <Switch aria-label={t("settingsGeneral.appearanceTab.projectIcon")} checked={projectIcon} onCheckedChange={setProjectIcon} />
      </SettingsRow>
      <SettingsRow label={t("settingsGeneral.appearanceTab.expandTodos")} description={t("settingsGeneral.appearanceTab.expandTodosHint")}>
        <Switch aria-label={t("settingsGeneral.appearanceTab.expandTodos")} checked={expandTodos} onCheckedChange={setExpandTodos} />
      </SettingsRow>
    </SettingsGroup>
  </SettingsSection>
}
