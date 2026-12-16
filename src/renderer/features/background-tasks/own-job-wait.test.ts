import { describe, expect, it } from "vitest"
import { backgroundCounts, buildBackgroundTasks, type BackgroundTaskSource } from "./model"
import { liveActivity } from "./live-activity"
import { isWaitingOwnJob, taskStatusLabel } from "../project-orchestrator/task-status"
import { taskStripCounts } from "../project-orchestrator/project-rows"

const ownJob = { reason: "ждёт сборку", until: 9_999_999, durable: true, wake: { backgroundJob: true } }
const task = (over: Partial<BackgroundTaskSource>): BackgroundTaskSource => ({
  id: "t1", title: "Задача", status: "running", provider: "claude-code", taskChatId: "c1", createdAt: 1, updatedAt: 2,
  startedAt: 1, finishedAt: null, lastError: null, report: null, ...over,
})
const model = (tasks: BackgroundTaskSource[]) => buildBackgroundTasks({ chatId: "main", tasks, ownTask: null, runs: [], hiddenBeforeAt: null })

describe("a task waiting for its own background run", () => {
  it("is told apart from a wait for something else", () => {
    expect(isWaitingOwnJob({ status: "running", waiting: ownJob })).toBe(true)
    expect(isWaitingOwnJob({ status: "needs_input", waiting: ownJob })).toBe(true)
    expect(isWaitingOwnJob({ status: "needs_input", waiting: { durable: true, wake: {} } })).toBe(false)
    expect(isWaitingOwnJob({ status: "running", waiting: { durable: false, wake: { backgroundJob: true } } })).toBe(false)
    expect(isWaitingOwnJob({ status: "done", waiting: ownJob })).toBe(false)
  })

  it("reads «ждёт свой фоновый прогон», not a question", () => {
    expect(taskStatusLabel({ status: "running", waiting: ownJob })).toBe("Ждёт свой фоновый прогон")
    expect(taskStatusLabel({ status: "needs_input", waiting: ownJob })).toBe("Ждёт свой фоновый прогон")
    expect(taskStatusLabel({ status: "needs_input", waiting: { durable: true, wake: { at: 1 } } as never })).toBe("Ждёт события")
  })

  it("is a running row and never counts as «ждёт ответа» in the panel pill, even from an older server that stored it needs_input", () => {
    for (const status of ["running", "needs_input"]) {
      const built = model([task({ status, waiting: ownJob })])
      expect(built.running[0]!.status).toBe("running")
      expect(backgroundCounts(built)).toMatchObject({ running: 1, needsInput: 0 })
    }
    // a real question still counts
    expect(backgroundCounts(model([task({ status: "needs_input", waitingFor: "owner" })]))).toMatchObject({ running: 0, needsInput: 1 })
  })

  it("is not an owner question in the chat header strip", () => {
    expect(taskStripCounts([{ status: "running", waiting: ownJob }, { status: "needs_input", waiting: ownJob }])).toMatchObject({ needsInput: 0 })
    expect(taskStripCounts([{ status: "needs_input" }])).toMatchObject({ needsInput: 1 })
  })

  it("gets the live line «ждёт свой фоновый прогон»", () => {
    expect(liveActivity(null, ownJob, 1000, () => "")).toEqual({ kind: "waiting", text: "Ждёт свой фоновый прогон" })
    expect(liveActivity(null, { reason: "замок", until: 9_999_999 }, 1000, () => "")?.text).toBe("Ждёт: замок")
  })
})
