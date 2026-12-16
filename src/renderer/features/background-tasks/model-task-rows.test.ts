import { describe, expect, it } from "vitest"
import { buildBackgroundTasks, type BackgroundTaskSource } from "./model"

const task = (over: Partial<BackgroundTaskSource>): BackgroundTaskSource => ({
  id: "t1", title: "Задача", status: "running", provider: "claude-code", taskChatId: "c1", createdAt: 1, updatedAt: 2,
  startedAt: 1, finishedAt: null, lastError: null, report: null, ...over,
})
const rows = (tasks: BackgroundTaskSource[]) => {
  const model = buildBackgroundTasks({ chatId: "main", tasks, ownTask: null, runs: [], hiddenBeforeAt: null })
  return [...model.running, ...model.finished].filter((item) => item.kind === "task")
}

describe("a task's row in «Фоновые задачи»", () => {
  it("names who stopped a cancelled task", () => {
    expect(rows([task({ status: "cancelled", finishedAt: 5, cancelledBy: "main_agent" })])[0]!.reason).toBe("Остановил главный агент")
    expect(rows([task({ status: "cancelled", finishedAt: 5, cancelledBy: "owner" })])[0]!.reason).toBe("Остановил владелец")
  })

  it("says a restart interrupted a task that is queued or parked, and says nothing once it runs again", () => {
    expect(rows([task({ status: "queued", startedAt: null, interruptedByRestart: true })])[0]!.reason).toBe("Прервано перезапуском сервера")
    expect(rows([task({ status: "needs_input", interruptedByRestart: true })])[0]!.reason).toBe("Прервано перезапуском сервера")
    expect(rows([task({ status: "running", interruptedByRestart: true })])[0]!.reason).not.toBe("Прервано перезапуском сервера")
    expect(rows([task({ status: "cancelled", finishedAt: 5, cancelledBy: "restart" })])[0]!.reason).toBe("Остановлено перезапуском")
  })

  it("says why a task is parked without a question to the owner", () => {
    const parked = rows([task({ status: "needs_input", parkedReason: "Агент закончил ход без отчёта и ничего не изменил." })])[0]!
    expect(parked.reason).toBe("Агент закончил ход без отчёта и ничего не изменил.")
    // A task that asked something keeps the generic «waiting for you» reason.
    expect(rows([task({ status: "needs_input", parkedReason: null })])[0]!.reason).not.toBe("Агент закончил ход без отчёта и ничего не изменил.")
  })

  it("shows the owner's question text as the reason and opens the main chat, where the card is", () => {
    const row = rows([task({ status: "needs_input", waitingFor: "owner", orchestratorChatId: "main", ownerQuestion: { items: [{ question: "Выкатывать на mainnet или остаться на testnet?" }] } })])[0]!
    expect(row.reason).toBe("Выкатывать на mainnet или остаться на testnet?")
    expect(row.openChatId).toBe("main")
    // A question that waits for the main agent keeps the task chat and its generic reason.
    expect(rows([task({ status: "needs_input", waitingFor: "main", orchestratorChatId: "main" })])[0]!.openChatId).toBe("c1")
  })

  it("carries a running task's newest step and its own waiting declaration to the row", () => {
    const step = { tool: "Bash", label: "npm test", at: 100 }
    const waiting = { reason: "замок деплоя", until: 999 }
    const row = rows([task({ currentStep: step, waiting })])[0]!
    expect(row.liveStep).toEqual(step)
    expect(row.waiting).toEqual(waiting)
    expect(row.currentTool).toBe("Bash")
  })

  it("a finished task keeps no live line", () => {
    const row = rows([task({ status: "done", finishedAt: 9, currentStep: { tool: "Bash", label: null, at: 1 } })])[0]!
    expect(row.liveStep).toBeNull()
    expect(row.currentTool).toBeNull()
  })
})

describe("a task right after project_tasks create (incident 2026-12-05: «запустил», а в списке нет)", () => {
  it("is listed at once, running or queued, with its state, and not hidden by an older «Очистить завершённые»", () => {
    const fresh = task({ id: "new", title: "Новая", status: "queued", startedAt: null, createdAt: 100, updatedAt: 100 })
    const model = buildBackgroundTasks({ chatId: "main", tasks: [fresh, task({ id: "old", status: "done", finishedAt: 50 })], ownTask: null, runs: [], hiddenBeforeAt: 60 })
    const queued = model.running.find((item) => item.kind === "task" && item.id.includes("new"))
    expect(queued?.status).toBe("queued")
    expect(model.finished.find((item) => item.id.includes("old"))).toBeUndefined()
    const started = buildBackgroundTasks({ chatId: "main", tasks: [{ ...fresh, status: "running", startedAt: 101 }], ownTask: null, runs: [], hiddenBeforeAt: null })
    expect(started.running.map((item) => item.status)).toEqual(["running"])
  })
})
