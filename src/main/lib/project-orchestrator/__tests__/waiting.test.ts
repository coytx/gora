import { describe, expect, it } from "vitest"
import { DURABLE_WAIT_MAX_MS } from "../attention-marks"
import { evaluateWake, isOwnerReviewWait, TIMER_WAIT_MAX_MINUTES, trailingScheduleWakeup, waitingFromReport, waitingFromWakeup, WAKEUP_MIN_MS, type WakeProbe } from "../waiting"
import { normalizeReportStatus, normalizeTaskReportInput } from "../report-input"
import { taskReportSchema } from "../types"
import { statusAfterTurn } from "../brief"
import { describeTaskActions, taskActionPolicy } from "../task-policy"

const NOW = 1_800_000_000_000
const probe = (over: Partial<WakeProbe> = {}): WakeProbe => ({ taskStatus: () => "running", fileExists: () => false, pidAlive: () => true, ...over })

describe("a waiting report", () => {
  it("is read from what the agent writes and keeps its wake conditions", () => {
    expect(normalizeReportStatus("waiting")).toBe("waiting")
    expect(normalizeReportStatus("Waiting for W31-B")).toBe("waiting")
    expect(normalizeReportStatus("completed")).toBe("completed")
    const input = normalizeTaskReportInput({ status: "waiting", summary: "wait for B and G", wake: { tasks: ["a", "b"], afterMinutes: "30", untilFile: "out/done.flag", untilPid: 4242 } })
    expect(input.wake).toEqual({ tasks: ["a", "b"], afterMinutes: 30, untilFile: "out/done.flag", untilPid: 4242 })
    expect(taskReportSchema.parse({ ...input, generated: false }).status).toBe("waiting")
    expect(normalizeTaskReportInput({ status: "completed", summary: "x" }).wake).toBeUndefined()
  })

  it("parks the task (needs_input), never done", () => {
    const report = taskReportSchema.parse({ status: "waiting", summary: "waiting", wake: { afterMinutes: 5 } })
    expect(statusAfterTurn({ turnFailed: false, report })).toBe("needs_input")
  })

  it("becomes a durable record with the delay, tasks, file and pid", () => {
    const report = taskReportSchema.parse({ status: "waiting", summary: "wait for the rollout checks", wake: { tasks: ["t1"], afterMinutes: 20, untilFile: "x", untilPid: 7 } })
    const waiting = waitingFromReport(report, NOW)
    expect(waiting).toMatchObject({ durable: true, since: NOW, reason: "wait for the rollout checks", wake: { tasks: ["t1"], at: NOW + 20 * 60_000, untilFile: "x", untilPid: 7 } })
    expect(waiting.until).toBe(NOW + 20 * 60_000)
  })

  it("with no condition at all it is a review wait: no timer, left to the owner, woken after 24 h at the latest", () => {
    const waiting = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w" }), NOW)
    expect(waiting.wake?.at).toBeUndefined()
    expect(waiting.until).toBe(NOW + DURABLE_WAIT_MAX_MS)
  })

  it("a wake.owner wait is not woken by the clock at the 60 minute mark or at 23 hours", () => {
    const waiting = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "Home page ready", wake: { owner: true } }), NOW)
    expect(waiting.wake?.at).toBeUndefined()
    expect(evaluateWake(waiting, NOW + 61 * 60_000, probe()).due).toBe(false)
    expect(evaluateWake(waiting, NOW + 23 * 3_600_000, probe()).due).toBe(false)
    expect(evaluateWake(waiting, NOW + DURABLE_WAIT_MAX_MS, probe()).due).toBe(true)
  })

  it("a report that is not a waiting report keeps the 24 h cap", () => {
    expect(waitingFromReport({ summary: "w" }, NOW).until).toBe(NOW + DURABLE_WAIT_MAX_MS)
  })

  it("a timer alone is cut to an hour, a wait on work keeps its own time", () => {
    const timer = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w", wake: { afterMinutes: 90 } }), NOW)
    expect(timer.until).toBe(NOW + 60 * 60_000)
    expect(timer.wake?.at).toBe(NOW + 60 * 60_000)
    const work = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w", wake: { tasks: ["t1"], afterMinutes: 180 } }), NOW)
    expect(work.wake?.at).toBe(NOW + 180 * 60_000)
    const job = waitingFromReport(taskReportSchema.parse({ status: "waiting", summary: "w", wake: { backgroundJob: true, afterMinutes: 240 } }), NOW)
    expect(job.wake?.at).toBe(NOW + 240 * 60_000)
  })
})

describe("a result that waits for the owner's look", () => {
  const report = (over: Record<string, unknown>) => taskReportSchema.parse({ status: "waiting", summary: "Home page ready", ...over })

  it("is a waiting report with wake.owner, a long or no timer, or words that ask the owner", () => {
    expect(isOwnerReviewWait(report({ wake: { owner: true } }))).toBe(true)
    expect(isOwnerReviewWait(report({ summary: "Waiting for the owner to review the page", wake: { afterMinutes: 1440 } }))).toBe(true)
    expect(isOwnerReviewWait(report({}))).toBe(true)
    expect(isOwnerReviewWait(report({ summary: "Готово, ждём вашего ответа", wake: { afterMinutes: 240 } }))).toBe(true)
  })

  it("keeps a clock wait: a long timer without words for the owner, or a short timer whatever the text says", () => {
    expect(isOwnerReviewWait(report({ summary: "Usage limit resets at 14:00", wake: { afterMinutes: 180 } }))).toBe(false)
    expect(isOwnerReviewWait(report({ summary: "Waiting 20 min for deploy; user login check should pass then", wake: { afterMinutes: 20 } }))).toBe(false)
    expect(isOwnerReviewWait(report({ summary: "Waiting for the owner to review the page", wake: { afterMinutes: 30 } }))).toBe(false)
    const quota = waitingFromReport(report({ summary: "Usage limit resets at 14:00", wake: { afterMinutes: 180 } }), NOW)
    expect(quota.wake?.at).toBe(NOW + TIMER_WAIT_MAX_MINUTES * 60_000)
  })

  it("is not a wait on work, a short timer, or a report of another status", () => {
    expect(isOwnerReviewWait(report({ wake: { tasks: ["t1"], afterMinutes: 1440 } }))).toBe(false)
    expect(isOwnerReviewWait(report({ wake: { backgroundJob: true } }))).toBe(false)
    expect(isOwnerReviewWait(report({ wake: { subagents: true } }))).toBe(false)
    expect(isOwnerReviewWait(report({ wake: { untilFile: "x" } }))).toBe(false)
    expect(isOwnerReviewWait(report({ summary: "Waiting for the CI run", wake: { afterMinutes: 30 } }))).toBe(false)
    expect(isOwnerReviewWait(taskReportSchema.parse({ status: "completed", summary: "done" }))).toBe(false)
    expect(isOwnerReviewWait(null)).toBe(false)
  })

  it("«review» as a status is read as a waiting report for the owner", () => {
    expect(normalizeReportStatus("review")).toBe("waiting")
    expect(normalizeReportStatus("ready for review")).toBe("waiting")
    const input = normalizeTaskReportInput({ status: "review", summary: "Site ready" })
    expect(input.status).toBe("waiting")
    expect(input.wake).toEqual({ owner: true })
    expect(isOwnerReviewWait(taskReportSchema.parse({ ...input, generated: false }))).toBe(true)
  })
})

describe("a turn that ends on ScheduleWakeup", () => {
  const call = (name: string, input: Record<string, unknown>) => ({ type: `tool-${name}`, state: "output-available", input })
  const assistant = (...parts: unknown[]) => ({ role: "assistant", parts })

  it("is a wait with that delay (clamped), not a finished turn", () => {
    const found = trailingScheduleWakeup([
      { role: "user", parts: [{ type: "text", text: "go" }] },
      assistant(call("Bash", { command: "ls" }), call("ScheduleWakeup", { delaySeconds: 1200, reason: "docker build" }), { type: "text", text: "I will check back." }),
    ])
    expect(found).toEqual({ delayMs: 1_200_000, reason: "docker build" })
    expect(waitingFromWakeup(found!, NOW).until).toBe(NOW + 1_200_000)
    expect(waitingFromWakeup({ delayMs: 5, reason: "r" }, NOW).until).toBe(NOW + WAKEUP_MIN_MS)
    expect(waitingFromWakeup({ delayMs: 99 * 3_600_000, reason: "r" }, NOW).until).toBe(NOW + DURABLE_WAIT_MAX_MS)
  })

  it("is not one when another tool call follows it, or an older turn had it", () => {
    expect(trailingScheduleWakeup([assistant(call("ScheduleWakeup", { delaySeconds: 60 }), call("Bash", { command: "ls" }))])).toBeNull()
    expect(trailingScheduleWakeup([assistant(call("ScheduleWakeup", { delaySeconds: 60 })), { role: "user", parts: [] }])).toBeNull()
    expect(trailingScheduleWakeup([assistant({ type: "text", text: "plain" })])).toBeNull()
  })

  it("an untilPid that looks exited in the first two minutes is not believed (a sandbox pid)", () => {
    const young = { reason: "r", until: NOW + DURABLE_WAIT_MAX_MS, durable: true, since: NOW - 30_000, wake: { untilPid: 9 } }
    expect(evaluateWake(young, NOW, probe({ pidAlive: () => false }))).toEqual({ due: false })
    expect(evaluateWake({ ...young, since: NOW - 130_000 }, NOW, probe({ pidAlive: () => false }))).toMatchObject({ due: true })
  })
})

describe("evaluateWake: when a durable wait is over", () => {
  const waiting = (wake: Record<string, unknown>) => ({ reason: "r", until: NOW + DURABLE_WAIT_MAX_MS, durable: true, since: NOW - 200_000, wake })

  it("tasks: all done wakes it, any open one keeps it", () => {
    const statuses: Record<string, string> = { a: "done", b: "running" }
    const p = probe({ taskStatus: (id) => statuses[id] ?? null })
    expect(evaluateWake(waiting({ tasks: ["a", "b"] }), NOW, p)).toEqual({ due: false })
    statuses.b = "done"
    expect(evaluateWake(waiting({ tasks: ["a", "b"] }), NOW, p)).toMatchObject({ due: true })
  })

  it("tasks: one that failed or was cancelled (or vanished) wakes it early, with the reason", () => {
    const decision = evaluateWake(waiting({ tasks: ["a", "gone"] }), NOW, probe({ taskStatus: (id) => (id === "a" ? "running" : null) }))
    expect(decision).toMatchObject({ due: true, why: expect.stringContaining("gone cancelled") })
    expect(evaluateWake(waiting({ tasks: ["a"] }), NOW, probe({ taskStatus: () => "failed" }))).toMatchObject({ due: true })
  })

  it("a task that only reported (needs_input, waiting) is not done", () => {
    expect(evaluateWake(waiting({ tasks: ["a"] }), NOW, probe({ taskStatus: () => "needs_input" }))).toEqual({ due: false })
  })

  it("delay, file and process conditions", () => {
    expect(evaluateWake(waiting({ at: NOW + 1000 }), NOW, probe())).toEqual({ due: false })
    expect(evaluateWake(waiting({ at: NOW - 1 }), NOW, probe())).toMatchObject({ due: true })
    expect(evaluateWake(waiting({ untilFile: "f" }), NOW, probe({ fileExists: () => true }))).toMatchObject({ due: true, why: expect.stringContaining("f") })
    expect(evaluateWake(waiting({ untilPid: 9 }), NOW, probe({ pidAlive: () => true }))).toEqual({ due: false })
    expect(evaluateWake(waiting({ untilPid: 9 }), NOW, probe({ pidAlive: () => false }))).toMatchObject({ due: true })
  })

  it("the cap wakes it even when nothing else holds", () => {
    const stuck = { reason: "r", until: NOW - 1, durable: true, since: NOW - DURABLE_WAIT_MAX_MS, wake: { tasks: ["a"] } }
    expect(evaluateWake(stuck, NOW, probe())).toMatchObject({ due: true, why: expect.stringContaining("24 hours") })
  })
})

describe("one table for retry, reassign and send", () => {
  it("a running task: retry says what to do instead; reassign and send are accepted", () => {
    const policy = taskActionPolicy({ status: "running", live: true })
    expect(policy.retry).toMatch(/action=reassign/)
    expect(policy.reassign).toBeNull()
    expect(policy.send).toBeNull()
  })
  it("a done task is continued the same way by retry and reassign (no «create a new task»)", () => {
    expect(taskActionPolicy({ status: "done" })).toEqual({ retry: null, reassign: null, send: null })
  })
  it("a parked, failed or stalled task accepts all three", () => {
    for (const status of ["needs_input", "failed", "stalled", "queued"]) expect(taskActionPolicy({ status })).toEqual({ retry: null, reassign: null, send: null })
  })
  it("a cancelled task is refused by reassign and send with the same pointer to retry", () => {
    const policy = taskActionPolicy({ status: "cancelled" })
    expect(policy.reassign).toBe(policy.send)
    expect(policy.reassign).toMatch(/action=retry/)
    expect(describeTaskActions({ status: "cancelled" }).accepts).toEqual(["retry"])
  })
})
