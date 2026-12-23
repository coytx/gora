/**
 * A failed child run reports the provider's own error instead of the generic line, and a usage
 * limit in it is tagged so the run row, the parent's tool answer and the task list agree on the reset.
 */
import { describe, expect, it } from "vitest"
import { parseLimitError, stripLimitTag } from "../../../../shared/usage-limits-parse"
import { childFailureText, isEngineAccessRefusal } from "../errors"
import { UsageLimitsService } from "../service"

const CODEX = "You’ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at Dec 21st, 2026 8:11 PM."

describe("childFailureText", () => {
  it("keeps the provider's message and tags the Codex limit with its reset", () => {
    const text = childFailureText(CODEX, "no message")
    expect(stripLimitTag(text)).toBe(CODEX)
    const limit = parseLimitError(text, { now: Date.now() })
    expect(limit).toMatchObject({ kind: "usage", family: "codex" })
    const reset = new Date(limit!.resetsAt!)
    expect([reset.getFullYear(), reset.getMonth(), reset.getDate(), reset.getHours(), reset.getMinutes()]).toEqual([2026, 11, 21, 20, 11])
  })

  it("passes other errors through untagged and falls back when the provider said nothing", () => {
    expect(childFailureText("  The model   refused the request ", "x")).toBe("The model refused the request")
    expect(childFailureText(undefined, "Subagent provider returned an execution error with no message.")).toMatch(/no message/)
    expect(childFailureText("   ", "fallback")).toBe("fallback")
  })
})

describe("an engine that refuses the account", () => {
  const KIMI = "Authentication required: Your current subscription does not have access to Kimi Code right now. Upgrade your plan to continue."

  it("is told from a usage limit and from ordinary failures", () => {
    expect(isEngineAccessRefusal(KIMI)).toBe(true)
    expect(isEngineAccessRefusal("Claude is not logged in. Run /login")).toBe(true)
    expect(isEngineAccessRefusal(CODEX)).toBe(false)
    expect(isEngineAccessRefusal("tests failed: 3 errors")).toBe(false)
    expect(isEngineAccessRefusal(null)).toBe(false)
  })

  it("is left out of automatic selection for a while, then taken again (the same block a usage limit sets)", async () => {
    let now = Date.UTC(2026, 11, 21, 12, 0)
    const service = new UsageLimitsService({
      now: () => now, publish: () => {}, statePath: null, publishDelayMs: 60_000, estimate: () => new Map(),
      describe: async () => [{ key: "kimi", family: "kimi", label: "Kimi", account: null, providerIds: ["kimi"] }],
    })
    await service.refreshDescriptors()
    expect(service.limited("kimi")).toBeNull()
    service.record("kimi", { source: "error", blockedUntil: now + 3_600_000 })
    expect(service.limited("kimi")).toEqual({ until: now + 3_600_000 })
    now += 3_600_001
    expect(service.limited("kimi")).toBeNull()
  })
})
