/**
 * The «агент» badge of an API model in the model picker: what the server measured and nothing else (agent-kit/live-suite.ts).
 * `agent` and `limited` come from the pass rate of the live suite run on that model, `chat-only` from the capability probe.
 * A model nothing is known about has no badge.
 */
export interface AgentBadgeInfo {
  kind: "agent" | "limited" | "chat-only"
  passRate?: number
  passed?: number
  total?: number
  at?: number
}

type Translate = (key: string, vars?: Record<string, string | number>) => string

/** The short hint at the right of a model row, or null. */
export function agentBadgeHint(badge: AgentBadgeInfo | null | undefined, t: Translate): string | null {
  if (!badge) return null
  if (badge.kind === "chat-only") return t("chat.modelSelector.badge.chatOnly")
  const percent = Math.round((badge.passRate ?? 0) * 100)
  return t(badge.kind === "agent" ? "chat.modelSelector.badge.agent" : "chat.modelSelector.badge.limited", { percent })
}
