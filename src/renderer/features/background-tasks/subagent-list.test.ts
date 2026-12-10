import { describe, expect, it } from "vitest"
import type { BackgroundRun } from "../../../main/lib/subagents/background-runs"
import type { WorkflowAgentRow } from "../../../main/lib/subagents/workflow-agents"
import { buildBackgroundTasks, type BackgroundTaskSource } from "./model"
import { activeSubagentCount, formatShortElapsed, subagentList } from "./subagent-list"

const run = (over: Partial<BackgroundRun>): BackgroundRun => ({
  runId: "r1", parentRunId: null, chatId: "hub", provider: "codex", model: null, effort: null, agentName: null, title: "Найти баг",
  status: "running", statusReason: null, startedAt: 1000, finishedAt: null, currentTool: null, outputTail: null, ...over,
})
const agent = (over: Partial<WorkflowAgentRow>): WorkflowAgentRow => ({
  agentId: "a1", workflowId: "wf_1", label: "discover:gpu", phase: "Discover", status: "running", startedAt: 2000, finishedAt: null, model: "claude-sonnet-5-5", output: null, ...over,
})
const task: BackgroundTaskSource = {
  id: "t1", title: "Project task", status: "running", provider: "claude-code", taskChatId: "tc", createdAt: 1, updatedAt: 2, startedAt: 1, finishedAt: null, lastError: null, report: null,
}
const build = (input: { runs?: BackgroundRun[]; workflowAgents?: WorkflowAgentRow[]; processAlive?: boolean; shells?: never[]; tasks?: BackgroundTaskSource[] }) =>
  buildBackgroundTasks({ chatId: "hub", tasks: input.tasks ?? [], ownTask: null, runs: input.runs ?? [], hiddenBeforeAt: null, workflowAgents: input.workflowAgents, processAlive: input.processAlive })

describe("Claude Workflow agents in the background list", () => {
  it("lists a running workflow agent as a running sub-agent row without a stop button, and keeps what it answered once done", () => {
    const model = build({ workflowAgents: [agent({}), agent({ agentId: "a2", label: "synthesis", status: "done", finishedAt: 3000, output: "Итог" })] })
    const running = model.running.find((item) => item.id === "workflow:a1")!
    expect(running).toMatchObject({ kind: "run", status: "running", provider: "claude-code", title: "discover:gpu", reason: "Discover", stop: null, finishedAt: null })
    expect(model.finished.find((item) => item.id === "workflow:a2")).toMatchObject({ status: "done", output: "Итог", finishedAt: 3000 })
  })

  it("shows a failed one and one of a dead process as such", () => {
    const model = build({ workflowAgents: [agent({ status: "failed", finishedAt: 5 }), agent({ agentId: "a2", status: "interrupted", finishedAt: 6 })] })
    expect(model.finished.map((item) => item.status).sort()).toEqual(["failed", "interrupted"])
  })
})

describe("the main agent's sub-agent list", () => {
  it("joins managed runs of every engine and workflow agents, running first, and leaves project tasks and shells out", () => {
    const model = build({
      runs: [run({}), run({ runId: "r2", provider: "kimi", status: "succeeded", finishedAt: 4000 })],
      workflowAgents: [agent({})],
      tasks: [task],
    })
    const list = subagentList(model)
    expect(list.running.map((item) => item.id)).toEqual(["workflow:a1", "run:r1"])
    expect(list.finished.map((item) => item.id)).toEqual(["run:r2"])
    expect(activeSubagentCount(list)).toBe(2)
  })

  it("includes sub-agents nested under another run once", () => {
    const model = build({ runs: [run({}), run({ runId: "child", parentRunId: "r1", title: "Вложенный" })] })
    const list = subagentList(model)
    expect(list.running.map((item) => item.id).sort()).toEqual(["run:child", "run:r1"])
  })

  it("the count is exactly the rows of the running section (stalled and waiting ones included)", () => {
    const list = subagentList(build({ runs: [run({ status: "stalled" }), run({ runId: "r2", status: "running" })] }))
    expect(list.running).toHaveLength(2)
    expect(activeSubagentCount(list)).toBe(list.running.length)
  })

  it("formats durations compactly", () => {
    expect([70_000, 900_000, 3_850_000, 5_000].map(formatShortElapsed)).toEqual(["1:10", "15:00", "1:04:10", "0:05"])
  })
})
