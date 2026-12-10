import { describe, expect, it } from "vitest"
import { BACKGROUND_WAKE_GRACE_MS, SUBAGENT_WAKE_GRACE_MS, evaluateWake, waitingFromBackgroundExit, waitingFromReport, type WakeProbe } from "../waiting"
import { normalizeTaskReportInput } from "../report-input"
import { taskReportSchema } from "../types"
import { noteBackgroundExit, takeBackgroundExit } from "../../engines/claude/background-tail"

const NOW = 1_800_000_000_000
const probe = (over: Partial<WakeProbe> = {}): WakeProbe => ({ taskStatus: () => "running", fileExists: () => false, pidAlive: () => true, ...over })

describe("wake conditions: my sub-agents finished, my background job finished", () => {
  it("are read from a waiting report and kept in the durable record", () => {
    const input = normalizeTaskReportInput({ status: "waiting", summary: "waiting for children", wake: { subagents: true, backgroundJob: true } })
    expect(input.wake).toEqual({ subagents: true, backgroundJob: true })
    const report = taskReportSchema.parse({ ...input, generated: false })
    expect(waitingFromReport(report, NOW).wake).toMatchObject({ subagents: true, backgroundJob: true })
    expect(normalizeTaskReportInput({ status: "waiting", summary: "x", wake: { subagents: false } }).wake).toBeUndefined()
  })

  it("wakes the task when its sub-agents are all done, not before", () => {
    const waiting = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w", wake: { subagents: true } }), NOW)
    expect(evaluateWake(waiting, NOW + 60_000, probe({ subagentsRunning: () => true }))).toEqual({ due: false })
    expect(evaluateWake(waiting, NOW + 60_000, probe({ subagentsRunning: () => false }))).toEqual({ due: true, why: "your sub-agents have finished", condition: true })
  })

  it("gives a task that just declared the wait a grace before an empty child list counts as finished", () => {
    const waiting = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w", wake: { subagents: true } }), NOW)
    expect(evaluateWake(waiting, NOW + SUBAGENT_WAKE_GRACE_MS - 1, probe({ subagentsRunning: () => false }))).toEqual({ due: false })
  })

  it("ignores backgroundJob on an engine that cannot see background jobs, and says so when the cap wakes it", () => {
    const waiting = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w", wake: { backgroundJob: true } }), NOW)
    const codex = probe({ backgroundSupported: false, backgroundJobsRunning: () => false })
    expect(evaluateWake(waiting, NOW + 10 * 60_000, codex)).toEqual({ due: false })
    const capped = evaluateWake(waiting, waiting.until, codex)
    expect(capped).toMatchObject({ due: true })
    expect((capped as { why: string }).why).toContain("not supported on this engine")
  })

  it("stops waking on subagent / background conditions after the loop guard trips, and the 24 h cap still works", () => {
    const waiting = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w", wake: { subagents: true, backgroundJob: true } }), NOW)
    const idle = probe({ subagentsRunning: () => false, backgroundJobsRunning: () => false, ignoreConditionWakes: true })
    expect(evaluateWake(waiting, NOW + 10 * 60_000, idle)).toEqual({ due: false })
    expect(evaluateWake(waiting, waiting.until, idle)).toMatchObject({ due: true })
  })

  it("wakes the task when its background job ended, after the short grace for a follow-up turn to start", () => {
    const waiting = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w", wake: { backgroundJob: true } }), NOW)
    const gone = probe({ backgroundJobsRunning: () => false })
    expect(evaluateWake(waiting, NOW + BACKGROUND_WAKE_GRACE_MS - 1, gone)).toEqual({ due: false })
    expect(evaluateWake(waiting, NOW + BACKGROUND_WAKE_GRACE_MS, gone)).toMatchObject({ due: true, condition: true })
    expect(evaluateWake(waiting, NOW + 10 * 60_000, probe({ backgroundJobsRunning: () => true }))).toEqual({ due: false })
  })

  it("never fire on a probe that cannot tell, and the 24 hour cap still applies", () => {
    const waiting = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w", wake: { subagents: true, backgroundJob: true } }), NOW)
    expect(evaluateWake(waiting, NOW + 3_600_000, probe())).toEqual({ due: false })
    expect(evaluateWake(waiting, waiting.until, probe({ subagentsRunning: () => true, backgroundJobsRunning: () => true }))).toMatchObject({ due: true })
  })
})

describe("a turn that ended with background jobs", () => {
  it("is a wait for them, never «done without a report»", () => {
    const stopped = waitingFromBackgroundExit({ jobs: ["Run the crawler"], expired: true, followUp: false }, NOW)
    expect(stopped).toMatchObject({ durable: true, since: NOW, wake: { backgroundJob: true } })
    expect(stopped.reason).toContain("Run the crawler")
    expect(stopped.reason).toContain("was stopped after the longest wait")
    const woken = waitingFromBackgroundExit({ jobs: [], expired: false, followUp: true }, NOW)
    expect(woken.reason).toContain("background work")
    expect(woken.until).toBeGreaterThan(NOW)
  })

  it("is recorded by the engine and taken once by the runner", () => {
    noteBackgroundExit("sub-1", { jobs: ["a"], expired: false, followUp: true })
    expect(takeBackgroundExit("sub-1")).toEqual({ jobs: ["a"], expired: false, followUp: true })
    expect(takeBackgroundExit("sub-1")).toBeNull()
    expect(takeBackgroundExit("other")).toBeNull()
  })
})
