import { describe, expect, it } from "vitest"
import { agentBadgeHint } from "./agent-badge"

const t = (key: string, vars?: Record<string, string | number>) => `${key}${vars ? JSON.stringify(vars) : ""}`

describe("agent badge hint", () => {
  it("says nothing about a model nothing was measured on", () => {
    expect(agentBadgeHint(undefined, t)).toBeNull()
    expect(agentBadgeHint(null, t)).toBeNull()
  })
  it("shows the measured pass rate of the live suite, rounded, for an agent and for a limited agent", () => {
    expect(agentBadgeHint({ kind: "agent", passRate: 0.85, passed: 17, total: 20 }, t)).toBe('chat.modelSelector.badge.agent{"percent":85}')
    expect(agentBadgeHint({ kind: "limited", passRate: 0.7143, passed: 10, total: 14 }, t)).toBe('chat.modelSelector.badge.limited{"percent":71}')
  })
  it("a model the probe found cannot use tools is «chat only», with no number", () => {
    expect(agentBadgeHint({ kind: "chat-only" }, t)).toBe("chat.modelSelector.badge.chatOnly")
  })
})
