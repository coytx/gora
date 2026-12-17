import { useSetAtom } from "jotai"
import { ClaudeCodeCard } from "../../../features/providers/claude-code-card"
import { GithubCard } from "../../../features/providers/github-card"
import { AcpAgentsCard } from "../../../features/providers/acp-agents-card"
import { ProvidersPanel } from "../../../features/providers/providers-panel"
import { agentsSettingsDialogActiveTabAtom } from "../../../lib/atoms"
import { useT } from "../../../lib/i18n"

/** Provider connections are independent from model, account and voice settings. */
export function AgentsProvidersTab({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT()
  const setActiveTab = useSetAtom(agentsSettingsDialogActiveTabAtom)
  return <div className={embedded ? "settings-provider-connections space-y-4 min-w-0" : "settings-provider-connections space-y-4 min-w-0 p-6"}>
    {!embedded && <div className="settings-form-intro">
      <h3 className="text-caption font-medium text-foreground">{t("settingsGeneral.providersTab.title")}</h3>
      <p className="text-meta text-muted-foreground">{t("settingsGeneral.providersTab.description")}</p>
    </div>}
    <ProvidersPanel onManageAcpAgents={() => setActiveTab("acp-agents")} placeNote={!embedded} />
    <ClaudeCodeCard />
    <GithubCard />
    <AcpAgentsCard />
  </div>
}
