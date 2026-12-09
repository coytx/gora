import { useMemo } from "react"
import { trpc } from "../../../lib/trpc"
import type { AgentBadgeInfo } from "../lib/agent-badge"

/** The badges of the models of several API connections: connection id → model id → badge. Models nothing is known about are absent. */
export function useAgentBadges(connectionIds: readonly string[], enabled: boolean): Map<string, Record<string, AgentBadgeInfo>> {
  const queries = trpc.useQueries((t) => connectionIds.map((id) => t.openaiCompatible.agentBadges({ id }, { enabled, staleTime: 60_000, retry: false })))
  const key = connectionIds.join("|")
  const data = queries.map((query) => query.data)
  return useMemo(() => {
    const out = new Map<string, Record<string, AgentBadgeInfo>>()
    connectionIds.forEach((id, index) => { const badges = data[index]; if (badges) out.set(id, badges as Record<string, AgentBadgeInfo>) })
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ...data])
}
