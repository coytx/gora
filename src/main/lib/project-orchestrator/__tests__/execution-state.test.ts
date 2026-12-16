import { describe, expect, it } from "vitest"
import {
  resolveTaskExecution,
  type TaskExecutionRun,
  type TaskExecutionSource,
} from "../execution-state"

const oldReport = {
  status: "completed" as const,
  summary: "Yesterday's result",
  filesChanged: [],
  tests: [],
  nextSteps: [],
}

function task(overrides: Partial<TaskExecutionSource> = {}): TaskExecutionSource {
  return {
    taskChatId: "task-chat",
    status: "done",
    report: oldReport,
    updatedAt: 10_000,
    finishedAt: 10_000,
    ...overrides,
  }
}

function run(overrides: Partial<TaskExecutionRun> = {}): TaskExecutionRun {
  return {
    id: "current-root",
    chatId: "task-chat",
    subChatId: "current-subchat",
    target: "workspace",
    parentRunId: null,
    status: "running",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    acceptedAt: 20_000,
    finishedAt: null,
    ...overrides,
  }
}

describe("resolveTaskExecution", () => {
  it("reopens stored done while a newer direct turn runs and retains its previous report", () => {
    const result = resolveTaskExecution(task(), [run()])

    expect(result).toMatchObject({
      status: "running",
      report: null,
      previousReport: oldReport,
      finishedAt: null,
      execution: {
        currentRunId: "current-root",
        activeRunIds: ["current-root"],
        reportIsCurrent: false,
        provider: "claude-code",
        model: "claude-sonnet-4-6",
      },
    })
  })

  it.each(["accepted", "running"] as const)("keeps an %s project-task root active", (status) => {
    const result = resolveTaskExecution(task({ status: "failed" }), [run({ target: "project-task", status })])
    expect(result.status).toBe("running")
    expect(result.finishedAt).toBeNull()
  })

  it.each(["done", "failed"] as const)("keeps a completed parent with a running child active despite stored %s", (status) => {
    const result = resolveTaskExecution(task({ status }), [
      run({ status: "completed", finishedAt: 21_000 }),
      run({ id: "codex-child", target: "subagent", parentRunId: "current-root", provider: "codex", acceptedAt: 20_100 }),
    ])
    expect(result.status).toBe("running")
    expect(result.execution.activeRunIds).toEqual(["codex-child"])
  })

  it("follows multilevel lineage across chats even when descendants arrive before their parents", () => {
    const result = resolveTaskExecution(task(), [
      run({ id: "grandchild", chatId: "another-chat", target: "subagent", parentRunId: "child", acceptedAt: 20_200 }),
      run({ id: "child", status: "completed", target: "subagent", parentRunId: "current-root", acceptedAt: 20_100, finishedAt: 21_000 }),
      run({ status: "completed", finishedAt: 21_000 }),
    ])
    expect(result.status).toBe("running")
    expect(result.execution.activeRunIds).toEqual(["grandchild"])
  })

  it("keeps an older task root's live child active while the newest root remains report authority", () => {
    const result = resolveTaskExecution(task(), [
      run({ id: "old-root", acceptedAt: 5_000, status: "completed", finishedAt: 6_000 }),
      run({ id: "old-child", parentRunId: "old-root", target: "subagent", acceptedAt: 5_100 }),
      run({ status: "completed", finishedAt: 21_000 }),
    ])
    expect(result).toMatchObject({ status: "running", report: null, previousReport: oldReport, finishedAt: null })
    expect(result.execution).toMatchObject({ currentRunId: "current-root", activeRunIds: ["old-child"], reportIsCurrent: false })
  })

  it("keeps an older running tab active when a newer tab has completed", () => {
    const report = { ...oldReport, runId: "current-root" }
    const result = resolveTaskExecution(task({ report, updatedAt: 30_000, finishedAt: 30_000 }), [
      run({ id: "old-root", subChatId: "older-tab", acceptedAt: 5_000 }),
      run({ subChatId: "newer-tab", status: "completed", finishedAt: 21_000 }),
    ])
    expect(result).toMatchObject({ status: "running", report, finishedAt: null })
    expect(result.execution).toMatchObject({ currentRunId: "current-root", activeRunIds: ["old-root"], reportIsCurrent: true })
  })

  it("includes live roots and descendants from every tab of the same task", () => {
    const result = resolveTaskExecution(task(), [
      run({ id: "old-root", subChatId: "older-tab", acceptedAt: 5_000, status: "accepted" }),
      run({ id: "old-child", chatId: "child-chat", target: "subagent", parentRunId: "old-root", acceptedAt: 5_100 }),
      run({ subChatId: "newer-tab", status: "completed", finishedAt: 21_000 }),
      run({ id: "unrelated-child", parentRunId: "unrelated-root", target: "subagent", acceptedAt: 25_000 }),
    ])
    expect(result.status).toBe("running")
    expect(result.execution).toMatchObject({ currentRunId: "current-root", activeRunIds: ["old-root", "old-child"] })
  })

  it("ignores unrelated chats, non-task targets, and orphaned same-chat subagents", () => {
    const result = resolveTaskExecution(task(), [
      run({ id: "other-task", chatId: "other-task-chat" }),
      run({ id: "orchestrator", target: "hub" }),
      run({ id: "document", target: "document" }),
      run({ id: "orphan", target: "subagent", parentRunId: "missing-root" }),
    ])
    expect(result).toMatchObject({ status: "done", report: oldReport, finishedAt: 10_000 })
    expect(result.execution).toMatchObject({ currentRunId: null, activeRunIds: [], reportIsCurrent: true })
  })

  it("ignores a workspace descendant as an independent root", () => {
    const result = resolveTaskExecution(task(), [
      run({ status: "completed", finishedAt: 21_000 }),
      run({ id: "workspace-child", parentRunId: "current-root", acceptedAt: 22_000 }),
    ])
    expect(result.execution.currentRunId).toBe("current-root")
    expect(result.execution.activeRunIds).toEqual(["workspace-child"])
    expect(result.status).toBe("running")
  })

  it("preserves queued state when no run exists", () => {
    const result = resolveTaskExecution(task({ status: "queued", report: null, finishedAt: null }), [])
    expect(result).toMatchObject({ status: "queued", report: null, finishedAt: null })
    expect(result.execution).toMatchObject({ currentRunId: null, reportIsCurrent: false })
  })

  it("preserves historical done without a report even when the task row was created after its archived turn", () => {
    const result = resolveTaskExecution(task({ report: null, finishedAt: null }), [
      run({ acceptedAt: 5_000, status: "completed", finishedAt: 6_000 }),
    ])
    expect(result).toMatchObject({ status: "done", report: null, finishedAt: null })
    expect(result.execution.reportIsCurrent).toBe(false)
  })

  it("preserves a stored terminal decision newer than archived run metadata", () => {
    const result = resolveTaskExecution(task({ status: "cancelled", report: null }), [
      run({ acceptedAt: 5_000, status: "completed", finishedAt: 6_000 }),
    ])
    expect(result.status).toBe("cancelled")
    expect(result.finishedAt).toBe(10_000)
  })

  it.each([
    ["failed", "failed", 21_000],
    ["cancelled", "cancelled", 21_000],
    ["interrupted", "needs_input", null],
    ["uncertain", "needs_input", null],
  ] as const)("does not hide a newer %s turn behind an old completed report", (runStatus, want, finishedAt) => {
    const result = resolveTaskExecution(task(), [run({ status: runStatus, finishedAt: 21_000 })])
    expect(result).toMatchObject({ status: want, report: null, previousReport: oldReport, finishedAt })
    expect(result.execution).toMatchObject({ activeRunIds: [], reportIsCurrent: false })
  })

  it("does not let an old unrelated uncertain run supersede stored completion", () => {
    const result = resolveTaskExecution(task(), [run({ chatId: "unrelated-task-chat", acceptedAt: 5_000, status: "uncertain", finishedAt: 6_000 })])
    expect(result).toMatchObject({ status: "done", report: oldReport, finishedAt: 10_000 })
  })

  it("requires a current report before a newly completed direct turn can be shown as done", () => {
    const result = resolveTaskExecution(task(), [run({ status: "completed", finishedAt: 21_000 })])
    expect(result).toMatchObject({ status: "needs_input", report: null, previousReport: oldReport, finishedAt: null })
  })

  it("accepts an explicit report runId only for the selected root", () => {
    const report = { ...oldReport, runId: "current-root" }
    const result = resolveTaskExecution(task({ report }), [run({ status: "completed", finishedAt: 21_000 })])
    expect(result).toMatchObject({ status: "done", report, finishedAt: 21_000 })
    expect(result.previousReport).toBeUndefined()
    expect(result.execution.reportIsCurrent).toBe(true)
  })

  it("rejects a report bound to another root but keeps a stored done newer than that root", () => {
    const report = { ...oldReport, runId: "old-root" }
    const result = resolveTaskExecution(task({ report, updatedAt: 30_000, finishedAt: 30_000 }), [
      run({ status: "completed", finishedAt: 21_000 }),
    ])
    expect(result).toMatchObject({ status: "done", report: null, previousReport: report, finishedAt: 30_000 })
    expect(result.execution.reportIsCurrent).toBe(false)
  })

  it("rejects a report bound to another root when the stored task is not final", () => {
    const report = { ...oldReport, runId: "old-root" }
    const result = resolveTaskExecution(task({ status: "needs_input", report, updatedAt: 30_000, finishedAt: null }), [
      run({ status: "completed", finishedAt: 21_000 }),
    ])
    expect(result).toMatchObject({ status: "needs_input", report: null, previousReport: report, finishedAt: null })
  })

  it("does not accept a child report as completion of the current root", () => {
    const report = { ...oldReport, runId: "child" }
    const result = resolveTaskExecution(task({ report }), [
      run({ status: "completed", finishedAt: 21_000 }),
      run({ id: "child", target: "subagent", parentRunId: "current-root", status: "completed", acceptedAt: 20_100, finishedAt: 20_900 }),
    ])
    expect(result.status).toBe("needs_input")
    expect(result.report).toBeNull()
  })

  it("can retain a current report while its root still runs", () => {
    const report = { ...oldReport, runId: "current-root" }
    const result = resolveTaskExecution(task({ report }), [run()])
    expect(result).toMatchObject({ status: "running", report, finishedAt: null })
    expect(result.execution.reportIsCurrent).toBe(true)
  })

  it.each([
    ["failed", "failed", 21_000],
    ["cancelled", "cancelled", 21_000],
    ["interrupted", "needs_input", null],
    ["uncertain", "needs_input", null],
  ] as const)("keeps current root %s authoritative over a non-final stored task", (runStatus, want, finishedAt) => {
    const report = { ...oldReport, runId: "current-root" }
    const result = resolveTaskExecution(task({ status: "running", report, updatedAt: 30_000, finishedAt: null }), [
      run({ status: runStatus, finishedAt: 21_000 }),
    ])
    expect(result).toMatchObject({ status: want, report, finishedAt })
    expect(result.execution.reportIsCurrent).toBe(true)
  })

  it.each(["failed", "cancelled", "interrupted", "uncertain", "completed"] as const)(
    "keeps a stored done that covers the current root even when that root ended %s",
    (runStatus) => {
      const report = { ...oldReport, runId: "current-root" }
      const result = resolveTaskExecution(task({ report, updatedAt: 30_000, finishedAt: 30_000 }), [
        run({ status: runStatus, finishedAt: 21_000 }),
      ])
      expect(result).toMatchObject({ status: "done", report, finishedAt: 30_000 })
      expect(result.execution.reportIsCurrent).toBe(true)
    },
  )

  it.each(["failed", "cancelled", "interrupted", "uncertain"] as const)("keeps stored done over a root that ended %s when legacy report metadata covers its acceptance", (runStatus) => {
    const result = resolveTaskExecution(task({ updatedAt: 30_000, finishedAt: 30_000 }), [
      run({ status: runStatus, finishedAt: 21_000 }),
    ])
    expect(result).toMatchObject({ status: "done", report: oldReport, finishedAt: 30_000 })
    expect(result.execution.reportIsCurrent).toBe(true)
  })

  describe("stored cancelled always wins (regression: cancelled tasks resurfacing as active)", () => {
    const cancelled = (overrides: Partial<TaskExecutionSource> = {}) =>
      task({ status: "cancelled", report: null, updatedAt: 30_000, finishedAt: 30_000, ...overrides })

    it.each([
      ["uncertain", 21_000],
      ["interrupted", 21_000],
      ["failed", 21_000],
      ["completed", 21_000],
    ] as const)("stays cancelled when its last root ended %s", (runStatus, runFinishedAt) => {
      const result = resolveTaskExecution(cancelled(), [run({ status: runStatus, finishedAt: runFinishedAt })])
      expect(result).toMatchObject({ status: "cancelled", finishedAt: 30_000 })
    })

    it("stays cancelled even when the uncertain root postdates the cancel", () => {
      const result = resolveTaskExecution(cancelled(), [run({ acceptedAt: 40_000, status: "uncertain", finishedAt: 41_000 })])
      expect(result.status).toBe("cancelled")
    })

    it("stays cancelled while a stale run still looks live, but exposes it for cancellation", () => {
      const result = resolveTaskExecution(cancelled(), [
        run({ status: "completed", finishedAt: 21_000 }),
        run({ id: "child", target: "subagent", parentRunId: "current-root", acceptedAt: 20_100 }),
      ])
      expect(result.status).toBe("cancelled")
      expect(result.execution.activeRunIds).toEqual(["child"])
    })
  })

  it.each(["interrupted", "uncertain", "completed"] as const)(
    "keeps a recorded failure over its own root later marked %s (never an active needs_input)",
    (runStatus) => {
      const result = resolveTaskExecution(task({ status: "failed", report: null, updatedAt: 30_000, finishedAt: 30_000 }), [
        run({ status: runStatus, finishedAt: 31_000 }),
      ])
      expect(result).toMatchObject({ status: "failed", finishedAt: 30_000 })
    },
  )

  it("exposes the failing root's error", () => {
    const result = resolveTaskExecution(task({ status: "running", report: null, finishedAt: null }), [
      run({ status: "failed", finishedAt: 21_000, errorText: 'Model "gpt-6.1-sol[xhigh]" is not available' }),
    ])
    expect(result.status).toBe("failed")
    expect(result.execution.errorText).toBe('Model "gpt-6.1-sol[xhigh]" is not available')
  })

  it("lets a turn accepted after the done second reopen the task", () => {
    const result = resolveTaskExecution(task({ updatedAt: 10_000, finishedAt: 10_000 }), [
      run({ acceptedAt: 20_000, status: "uncertain", finishedAt: 21_000 }),
    ])
    expect(result.status).toBe("needs_input")
  })

  it("resolves a current completed report after root completion despite stored needs_input", () => {
    const report = { ...oldReport, runId: "current-root" }
    const result = resolveTaskExecution(task({ status: "needs_input", report, updatedAt: 30_000, finishedAt: null }), [
      run({ status: "completed", finishedAt: 21_000 }),
    ])
    expect(result).toMatchObject({ status: "done", report, finishedAt: 21_000 })
  })

  it("accepts legacy reports whose completion metadata covers the current root", () => {
    const result = resolveTaskExecution(task({ updatedAt: 23_000, finishedAt: 22_000 }), [
      run({ status: "completed", finishedAt: 21_000 }),
    ])
    expect(result).toMatchObject({ status: "done", report: oldReport, finishedAt: 22_000 })
    expect(result.execution.reportIsCurrent).toBe(true)
  })

  it("uses finishedAt over a later metadata update when inferring legacy report age", () => {
    const result = resolveTaskExecution(task({ updatedAt: 30_000 }), [run({ status: "completed", finishedAt: 21_000 })])
    expect(result.status).toBe("needs_input")
    expect(result.report).toBeNull()
  })

  it("does not mistake second-truncated task completion for an older legacy report", () => {
    const result = resolveTaskExecution(task({ updatedAt: 20_000, finishedAt: 20_000 }), [
      run({ acceptedAt: 20_800, status: "completed", finishedAt: 20_900 }),
    ])
    expect(result).toMatchObject({ status: "done", report: oldReport, finishedAt: 20_000 })
    expect(result.execution.reportIsCurrent).toBe(true)
  })

  it("does not infer legacy completion from a running task's updatedAt alone", () => {
    const result = resolveTaskExecution(task({ status: "running", updatedAt: 30_000, finishedAt: null }), [
      run({ status: "completed", finishedAt: 21_000 }),
    ])
    expect(result).toMatchObject({ status: "needs_input", report: null, previousReport: oldReport })
  })

  it.each(["completed", "partial", "blocked"] as const)("maps a current %s report after completion", (status) => {
    const report = { ...oldReport, status, runId: "current-root" }
    const result = resolveTaskExecution(task({ report }), [run({ status: "completed", finishedAt: 21_000 })])
    expect(result.status).toBe(status === "blocked" ? "needs_input" : "done")
    expect(result.finishedAt).toBe(status === "blocked" ? null : 21_000)
  })

  it("keeps active metadata deterministic without mutating input arrays", () => {
    const runs = [
      run({ id: "later-child", target: "subagent", parentRunId: "current-root", acceptedAt: 20_200 }),
      run(),
      run({ id: "earlier-child", target: "subagent", parentRunId: "current-root", acceptedAt: 20_100 }),
    ]
    const originalOrder = runs.map((entry) => entry.id)
    const result = resolveTaskExecution(task(), runs)
    expect(result.execution.activeRunIds).toEqual(["current-root", "earlier-child", "later-child"])
    expect(runs.map((entry) => entry.id)).toEqual(originalOrder)
  })
})

describe("a waiting report", () => {
  it("is never derived as done, even when its own run completed", () => {
    const task = {
      taskChatId: "c", status: "needs_input" as const, updatedAt: 2_000_000, finishedAt: null,
      report: { status: "waiting" as const, summary: "waiting for B", filesChanged: [], tests: [], nextSteps: [], runId: "r1" },
    }
    const runs = [{ id: "r1", chatId: "c", target: "project-task" as const, status: "completed" as const, acceptedAt: 1_000_000, finishedAt: 1_500_000 }]
    expect(resolveTaskExecution(task, runs).status).toBe("needs_input")
  })
})

describe("background wake turns", () => {
  const wake = (overrides: Partial<TaskExecutionRun> = {}) =>
    run({ status: "completed", finishedAt: 21_000, backgroundWake: true, ...overrides })

  it("keeps done when a wake turn ended without a report", () => {
    const result = resolveTaskExecution(task(), [wake()])
    expect(result).toMatchObject({ status: "done", finishedAt: 10_000 })
  })

  it("keeps done when the wake turn ended with a non-blocking report", () => {
    const report = { ...oldReport, runId: "current-root" }
    expect(resolveTaskExecution(task({ report }), [wake()]).status).toBe("done")
  })

  it("lets a wake turn that reports a block reopen the task", () => {
    const report = { ...oldReport, status: "blocked" as const, runId: "current-root" }
    expect(resolveTaskExecution(task({ report }), [wake()]).status).toBe("needs_input")
  })

  it("still reopens done after an ordinary follow-up turn without a report", () => {
    expect(resolveTaskExecution(task(), [wake({ backgroundWake: false })]).status).toBe("needs_input")
  })
})
