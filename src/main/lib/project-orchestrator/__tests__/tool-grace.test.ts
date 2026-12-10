import { describe, expect, it } from "vitest"
import { LONG_TOOL_GRACE_MS, SCREENSHOT_GRACE_MS, SHORT_TOOL_GRACE_MS, toolGraceMs } from "../tool-grace"

describe("the stall grace of a tool call in flight", () => {
  it("is short for a screenshot, whatever the server prefix", () => {
    expect(toolGraceMs("screenshot")).toBe(SCREENSHOT_GRACE_MS)
    expect(toolGraceMs("mcp__gora-life__screenshot")).toBe(SCREENSHOT_GRACE_MS)
    expect(SCREENSHOT_GRACE_MS).toBeGreaterThanOrEqual(3 * 60_000)
    expect(SCREENSHOT_GRACE_MS).toBeLessThanOrEqual(5 * 60_000)
  })

  it("is short for file and web tools that have their own timeouts", () => {
    for (const name of ["Read", "Edit", "Write", "Grep", "Glob", "WebFetch", "WebSearch", "mcp__x__send_file"]) expect(toolGraceMs(name), name).toBe(SHORT_TOOL_GRACE_MS)
  })

  it("stays long for builds, subagent calls and anything it does not know", () => {
    for (const name of ["Bash", "Task", "Agent", "verify", "mcp__gora__verify", "Workflow", "SomethingNew", "", undefined, null]) expect(toolGraceMs(name as never), String(name)).toBe(LONG_TOOL_GRACE_MS)
    expect(LONG_TOOL_GRACE_MS).toBe(45 * 60_000)
  })
})
