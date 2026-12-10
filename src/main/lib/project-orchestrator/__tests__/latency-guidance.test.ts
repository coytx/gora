import { describe, expect, it } from "vitest"
import { ORCHESTRATOR_GUIDE, TASK_AGENT_GUIDE } from "../context"

describe("latency guidance for the main agent and the task agent", () => {
  it("the main agent prefers independent tasks and treats dependsOn as a cost", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/Prefer independent tasks: .*NON-overlapping scopePaths/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/dependsOn is a cost: .*ONLY when a task really needs the files or output of its predecessor/)
    expect(ORCHESTRATOR_GUIDE).not.toMatch(/Prefer several small tasks \(one deliverable each, one module or a few files, disjoint scopePaths\) over one big one/)
  })

  it("visual tasks state what stays unchanged and report a screenshot ~30 min in, before the full gate suite", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/Visual and UI tasks: the brief must say what must stay unchanged .* screenshot report to the main chat about 30 minutes in .* BEFORE the full gate suite/)
    expect(TASK_AGENT_GUIDE).toMatch(/send a screenshot with a short report to the main chat before you run the full gate suite/)
  })

  it("the full final gate runs once, with force only when inputs outside the declared ones changed", () => {
    expect(TASK_AGENT_GUIDE).toMatch(/Test only what you changed/)
    expect(TASK_AGENT_GUIDE).toMatch(/run that full final gate ONCE, at the end/)
    expect(TASK_AGENT_GUIDE).toMatch(/with force:true only when inputs outside the check's declared inputs changed/)
    expect(TASK_AGENT_GUIDE).not.toMatch(/run the final gate once with force:true before you report/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/full final gate runs ONCE per task/)
  })

  it("waiting is by event (wake backgroundJob / subagents), not sleep polling", () => {
    expect(TASK_AGENT_GUIDE).toMatch(/not by sleep or until-loops polling/)
    expect(TASK_AGENT_GUIDE).toContain("wake {backgroundJob: true}")
    expect(TASK_AGENT_GUIDE).toContain("wake {subagents: true}")
    expect(ORCHESTRATOR_GUIDE).toMatch(/waits for its completion event, never with sleep polling/)
  })

  it("the effort defaults come from size, and slow engines need the owner's explicit ask", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/pass `size` instead \(small = .*: medium; normal = a feature: high; hard = .*: xhigh\)/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/slow\/unreliable: explicit only.*ownerRequested: true/)
  })
})
