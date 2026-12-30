import { toast } from "sonner"
import type { AgentToolsetsOverview, AgentToolsetsPatch } from "../../../../shared/agent-toolsets"
import { useT } from "../../../lib/i18n"
import { trpc } from "../../../lib/trpc"
import { failureText } from "../../studio/studio-model"
import { applyToolsetsPatch } from "./agent-toolsets-model"

/** The agents' tools and their spend guard. A change is shown at once; the server's answer replaces it, a failure puts the old state back and says why. */
export function useAgentToolsets() {
  const t = useT()
  const utils = trpc.useUtils()
  const overview = trpc.agentToolsets.overview.useQuery(undefined, { refetchInterval: 60_000 })
  const update = trpc.agentToolsets.update.useMutation()
  const save = async (patch: AgentToolsetsPatch) => {
    const previous = utils.agentToolsets.overview.getData()
    utils.agentToolsets.overview.setData(undefined, (current: AgentToolsetsOverview | undefined) => (current ? applyToolsetsPatch(current, patch) : current))
    try {
      utils.agentToolsets.overview.setData(undefined, await update.mutateAsync(patch))
    } catch (error) {
      utils.agentToolsets.overview.setData(undefined, previous)
      toast.error(t("settings.agentTools.saveFailed"), { description: failureText(error, t) })
    }
  }
  return { overview, save }
}
