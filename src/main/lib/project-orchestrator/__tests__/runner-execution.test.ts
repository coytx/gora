import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ tasks: [] as any[], rows: [] as any[], cancel: vi.fn(), updates: [] as any[], waiting: new Map<string, (value: any) => void>(), silent: new Set<string>(), activeRunId: null as string | null, treeActivity: null as number | null, liveCallAge: null as number | null, overdue: false, pending: [] as any[] }))
vi.mock("../../db", () => ({ chats: {}, projects: {}, subChats: {}, getDatabase: vi.fn() }))
vi.mock("../../runs/registry", () => ({ getRunRegistry: () => ({
  cancel: state.cancel, whenFinished: (id: string) => new Promise(resolve => state.waiting.set(id, resolve)),
  isWaitingInSilence: (subChatId: string) => state.silent.has(subChatId),
  activeForSubChat: () => (state.activeRunId ? { id: state.activeRunId } : null),
  latestActivityForSubChat: () => state.treeActivity,
  oldestLiveToolCallAge: () => state.liveCallAge,
  liveToolCallOverdue: () => state.overdue,
  liveToolCallOverdueForRuns: () => state.overdue,
}) }))
vi.mock("../question-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../question-store")>()),
  addPendingMessage: (input: any) => { const id = `m${state.pending.length + 1}`; state.pending.push({ ...input, id }); return id },
  listPendingMessages: (taskId: string) => state.pending.filter(row => row.taskId === taskId),
  removePendingMessages: (ids: string[]) => { state.pending = state.pending.filter(row => !ids.includes(row.id)) },
}))
vi.mock("../git", () => ({ getTaskChangedFiles: vi.fn(), snapshotTaskBaseline: vi.fn(async () => null), isInsideGitRepo: () => false }))
vi.mock("../repository", () => ({
  getTask: (id: string) => state.tasks.find(t => t.id === id),
  listTasks: () => state.tasks,
  listTasksWithStatus: (statuses: string[]) => state.tasks.filter(t => statuses.includes(t.status)),
  getOrchestratorSubChat: vi.fn(), touchTaskActivity: vi.fn(),
  updateTask: (id: string, patch: any) => { state.updates.push(patch); return { ...state.tasks.find(t => t.id === id), ...patch } },
}))
vi.mock("../execution-view", () => ({
  getTaskExecutionView: (task: any) => state.rows.find(t => t.id === task.id) ?? task,
  getTaskExecutionViews: (tasks: any[]) => tasks.map(task => state.rows.find(t => t.id === task.id) ?? task),
}))
import { ProjectTaskRunner } from "../runner"

beforeEach(() => {
  state.tasks = [{ id: "task", projectId: "project", orchestratorChatId: "project-chat", taskChatId: "task-chat", status: "done", report: { status: "completed", summary: "New report" } }]
  state.rows = [{ ...state.tasks[0], status: "running", execution: { currentRunId: "parent", activeRunIds: ["parent", "child"] } }]
  state.waiting.clear()
  state.pending = []
  state.updates = []
  state.cancel.mockReset()
  state.silent.clear()
  state.activeRunId = null
  state.treeActivity = null
  state.liveCallAge = null
  state.overdue = false
})

/**
 * The 10-minute task stall check. Regression (Nov 8): T14 was announced "stalled" 11 minutes after it
 * had delivered its report, and T11 while its background crawler was still writing files.
 */
describe("the task stall check", () => {
  const silentFor = (minutes: number) => {
    const runner = new ProjectTaskRunner()
    const notify = vi.spyOn(runner as any, "notifyOrchestratorForTask").mockImplementation(() => {})
    ;(runner as any).running.set("task", {
      taskId: "task", projectId: "project", chatId: "task-chat", subChatId: "task-sub", handle: null, cancelled: false,
      lastActivity: Date.now() - minutes * 60_000, lastActivityWrite: 0, waitingForUser: false, redirect: [], afterTurn: [],
    })
    ;(runner as any).checkStalls()
    return notify
  }
  beforeEach(() => { state.tasks[0] = { ...state.tasks[0], status: "running", report: null } })

  it("announces a task whose turn went silent", () => {
    const notify = silentFor(11)
    expect(state.updates).toEqual([{ status: "stalled" }])
    expect(notify).toHaveBeenCalledTimes(1)
  })
  it("leaves a task alone while a subagent it waits for is still producing events (a fan-out is not a stall)", () => {
    state.treeActivity = Date.now() - 60_000
    const notify = silentFor(30)
    expect(state.updates).toEqual([])
    expect(notify).not.toHaveBeenCalled()
  })
  it("leaves a task alone while a tool call (a build, a test run) is still in flight, but not for ever", () => {
    state.liveCallAge = 20 * 60_000
    expect(silentFor(30)).not.toHaveBeenCalled()
    state.updates = []
    state.liveCallAge = 50 * 60_000
    expect(silentFor(60)).toHaveBeenCalledTimes(1)
    expect(state.updates).toEqual([{ status: "stalled" }])
  })
  it("does not trust a tool call that outlived the grace of its own tool (a hung screenshot is not a build)", () => {
    state.liveCallAge = 12 * 60_000
    state.overdue = true
    expect(silentFor(30)).toHaveBeenCalledTimes(1)
    expect(state.updates).toEqual([{ status: "stalled" }])
    state.updates = []
    state.overdue = false
    expect(silentFor(30)).not.toHaveBeenCalled()
    expect(state.updates).toEqual([])
  })
  it("announces it once the subagents are silent too", () => {
    state.treeActivity = Date.now() - 12 * 60_000
    expect(silentFor(30)).toHaveBeenCalledTimes(1)
    expect(state.updates).toEqual([{ status: "stalled" }])
  })
  it("leaves a task alone while its turn has a background job running or waits for the owner's answer", () => {
    state.silent.add("task-sub")
    const notify = silentFor(11 * 60)
    expect(state.updates).toEqual([])
    expect(notify).not.toHaveBeenCalled()
  })
  it("leaves a task alone once the turn in flight has delivered its report", () => {
    state.activeRunId = "run-now"
    state.tasks[0].report = { status: "completed", summary: "Done", runId: "run-now" }
    expect(silentFor(11)).not.toHaveBeenCalled()
    expect(state.updates).toEqual([])
  })
  it("a stored report that predates run ids does not excuse a silent follow-up for ever", () => {
    state.activeRunId = "run-now"
    state.tasks[0].report = { status: "completed", summary: "Legacy, no runId" }
    expect(silentFor(11)).toHaveBeenCalledTimes(1)
    expect(state.updates).toEqual([{ status: "stalled" }])
  })
  it("a report of an earlier turn or one Gora generated does not excuse a silent turn", () => {
    state.activeRunId = "run-now"
    state.tasks[0].report = { status: "completed", summary: "Old", runId: "run-before" }
    expect(silentFor(11)).toHaveBeenCalledTimes(1)
    state.updates = []
    state.tasks[0].report = { status: "partial", summary: "Generated", generated: true }
    expect(silentFor(11)).toHaveBeenCalledTimes(1)
  })
})

describe("project controls own direct task-chat executions", () => {
  it("a follow-up to a direct turn stops it (parent and child) before continuing, never running two turns", async () => {
    const runner = new ProjectTaskRunner({ startTurn: vi.fn(), isStreaming: async () => false })
    const runTask = vi.spyOn(runner as any, "runTask").mockResolvedValue(undefined)
    state.cancel.mockImplementation(() => { state.rows[0].execution.activeRunIds = [] })
    await runner.sendToTask("task", "only the campaign", "interrupt")
    expect(state.cancel.mock.calls.map(c => c[0])).toEqual(["parent", "child"])
    expect(runTask).toHaveBeenCalledTimes(1)
    expect(String(runTask.mock.calls[0][1])).toMatch(/Correction from the project's main chat[\s\S]*only the campaign/)
  })
  it("a follow-up during a managed turn interrupts it and continues in the same session", async () => {
    const runner = new ProjectTaskRunner()
    const handle = { cancel: vi.fn() }
    ;(runner as any).running.set("task", { taskId: "task", handle, redirect: [], afterTurn: [], cancelled: false })
    const result = await runner.sendToTask("task", "only the campaign", "interrupt")
    expect(result.delivery).toMatchObject({ mode: "interrupt", queued: false })
    expect(handle.cancel).toHaveBeenCalledTimes(1)
    expect((runner as any).running.get("task").redirect).toEqual(["only the campaign"])
  })
  it("the default delivery never interrupts: the message waits for the end of the turn, and the result says so (rt #6)", async () => {
    const runner = new ProjectTaskRunner()
    const handle = { cancel: vi.fn() }
    ;(runner as any).running.set("task", { taskId: "task", handle, redirect: [], afterTurn: [], cancelled: false })
    const result = await runner.sendToTask("task", "later")
    expect(handle.cancel).not.toHaveBeenCalled()
    expect(result.delivery).toMatchObject({ mode: "after_turn", queued: true })
    expect((runner as any).running.get("task").afterTurn).toEqual(["later"])
  })
  it("after_turn on a turn started outside the runner waits for it instead of cancelling it", async () => {
    const runner = new ProjectTaskRunner({ startTurn: vi.fn(), isStreaming: async () => false })
    const runTask = vi.spyOn(runner as any, "runTask").mockResolvedValue(undefined)
    const result = await runner.sendToTask("task", "later", "after_turn")
    expect(result.delivery).toMatchObject({ mode: "after_foreign_run", queued: true })
    expect(state.cancel).not.toHaveBeenCalled()
    expect(runTask).not.toHaveBeenCalled()
    state.rows[0].execution.activeRunIds = []
    state.tasks[0] = { ...state.tasks[0], status: "done" }
    for (const resolve of state.waiting.values()) resolve({ status: "completed" })
    await vi.waitFor(() => expect(runTask).toHaveBeenCalledTimes(1))
    expect(runTask.mock.calls[0]![1]).toBe("later")
  })
  it("several messages waiting for a turn started outside the runner all arrive, in one turn", async () => {
    const runner = new ProjectTaskRunner({ startTurn: vi.fn(), isStreaming: async () => false })
    const runTask = vi.spyOn(runner as any, "runTask").mockResolvedValue(undefined)
    await runner.sendToTask("task", "first")
    await runner.sendToTask("task", "second")
    state.rows[0].execution.activeRunIds = []
    for (const resolve of state.waiting.values()) resolve({ status: "completed" })
    await vi.waitFor(() => expect(runTask).toHaveBeenCalledTimes(1))
    expect(runTask.mock.calls[0]![1]).toBe("first\n\n---\n\nsecond")
  })
  it("a message that arrives while a finished turn is being recorded waits for it instead of starting over it", async () => {
    const runner = new ProjectTaskRunner({ startTurn: vi.fn(), isStreaming: async () => false })
    const runTask = vi.spyOn(runner as any, "runTask").mockResolvedValue(undefined)
    const run = { taskId: "task", afterTurn: [] as string[], pendingIds: [] as string[], cancelled: false }
    ;(runner as any).settling.set("task", run)
    expect((await runner.sendToTask("task", "later", "interrupt")).delivery).toMatchObject({ mode: "after_turn", queued: true })
    expect(run.afterTurn).toEqual(["later"])
    expect(runTask).not.toHaveBeenCalled()
  })
  it("a message to a cancelled task explains how to run it again instead of failing opaquely", async () => {
    state.tasks[0] = { ...state.tasks[0], status: "cancelled" }
    const runner = new ProjectTaskRunner()
    await expect(runner.sendToTask("task", "hello")).rejects.toThrow(/action=retry/)
    await expect(runner.sendToTask("task", "hello")).rejects.toMatchObject({ name: "TaskCancelledError" })
  })
  it("cancel names who cancelled in the run's reason", async () => {
    const runner = new ProjectTaskRunner()
    await runner.cancelTask("task", "main_agent")
    expect(state.cancel.mock.calls.map(c => c[1])).toEqual(["Cancelled by main agent", "Cancelled by main agent"])
  })
  it("after_turn queues the follow-up without interrupting", async () => {
    const runner = new ProjectTaskRunner()
    const handle = { cancel: vi.fn() }
    ;(runner as any).running.set("task", { taskId: "task", handle, redirect: [], afterTurn: [], cancelled: false })
    await runner.sendToTask("task", "later", "after_turn")
    expect(handle.cancel).not.toHaveBeenCalled()
    expect((runner as any).running.get("task").afterTurn).toEqual(["later"])
  })
  it("cancel addresses the real parent and child instead of only relabelling a row", async () => {
    const runner = new ProjectTaskRunner()
    await runner.cancelTask("task")
    expect(state.cancel.mock.calls.map(c => c[0])).toEqual(["parent", "child"])
    expect(state.updates.at(-1)).toMatchObject({ status: "cancelled" })
  })
  it("project stop-all includes reopened stored-done tasks but excludes other projects", async () => {
    state.tasks.push({ ...state.tasks[0], id: "foreign", orchestratorChatId: "other" })
    const runner = new ProjectTaskRunner()
    expect(await runner.cancelProject("project-chat")).toBe(1)
    expect(state.cancel).toHaveBeenCalledTimes(2)
  })
  it("does not notify the project that work is finished while current execution is alive", () => {
    const runner = new ProjectTaskRunner()
    const notify = vi.spyOn(runner as any, "notifyOrchestratorForTask").mockImplementation(() => {})
    runner.onReportSubmitted("task")
    expect(notify).not.toHaveBeenCalled()
  })
  it("waits for children added after the report, then sends the settled result", async () => {
    const runner = new ProjectTaskRunner()
    const notify = vi.spyOn(runner as any, "notifyOrchestratorForTask").mockImplementation(() => {})
    runner.onReportSubmitted("task")
    state.rows[0].execution.activeRunIds = ["later-child"]
    state.waiting.get("parent")!({ status: "completed" })
    state.waiting.get("child")!({ status: "completed" })
    await vi.waitFor(() => expect(state.waiting.has("later-child")).toBe(true))
    expect(notify).not.toHaveBeenCalled()
    state.rows[0] = { ...state.rows[0], status: "done", execution: { currentRunId: "parent", activeRunIds: [] } }
    state.waiting.get("later-child")!({ status: "completed" })
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1))
    expect(notify.mock.calls[0][0]).toMatchObject({ status: "done" })
  })
  it("does not announce the old report after a newer root supersedes it", async () => {
    const runner = new ProjectTaskRunner()
    const notify = vi.spyOn(runner as any, "notifyOrchestratorForTask").mockImplementation(() => {})
    runner.onReportSubmitted("task")
    state.rows[0].execution = { currentRunId: "new-parent", activeRunIds: ["new-parent"] }
    state.waiting.get("parent")!({ status: "completed" })
    state.waiting.get("child")!({ status: "completed" })
    await Promise.resolve(); await Promise.resolve()
    expect(notify).not.toHaveBeenCalled()
  })
  it("managed completion also waits for a running child", async () => {
    const runner = new ProjectTaskRunner()
    const notify = vi.spyOn(runner as any, "notifyOrchestratorForTask").mockImplementation(() => {})
    await (runner as any).finishTask("task", { cancelled: false, subChatId: "sub" }, { failed: false, errorText: null }, { cwd: "/fixture", baseBranch: null })
    expect(notify).not.toHaveBeenCalled()
    expect(state.waiting.has("child")).toBe(true)
  })
})
