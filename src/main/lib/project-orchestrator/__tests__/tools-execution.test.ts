import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  tasks: [] as any[], report: null as any, active: null as any, runs: {} as Record<string, any>,
  rows: [] as any[], listOptions: null as any, closing: null as any,
}))
vi.mock("../../design/closing", () => ({ designClosingBlock: async () => state.closing }))
vi.mock("../../db", () => ({
  chats: {}, projects: {}, subChats: { messages: "messages", id: "id" },
  getDatabase: () => ({ select: () => ({ from: () => ({ where: () => ({ get: () => ({ messages: "[]" }) }) }) }) }),
}))
vi.mock("../../provider-availability", () => ({ getProviderAvailability: vi.fn() }))
vi.mock("ai", () => ({ tool: (definition: any) => definition }))
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  createSdkMcpServer: (definition: any) => definition,
  tool: (name: string, _description: string, _schema: any, handler: any) => ({ name, handler }),
}))
vi.mock("../git", () => ({ applyIntegration: vi.fn(), previewIntegration: vi.fn() }))
vi.mock("../../runs/registry", () => ({ getRunRegistry: () => ({ activeForSubChat: () => state.active, get: (id: string) => state.runs[id] }) }))
vi.mock("../repository", () => ({
  createProjectTask: vi.fn(), getOrchestratorSubChat: vi.fn(),
  getProjectChat: (id: string) => id === "project-chat" ? { id: "project-chat", projectId: "project" } : null,
  getTask: (id: string) => state.tasks.find(t => t.id === id),
  getTaskByChat: (id: string) => state.tasks.find(t => t.taskChatId === id),
  listTasks: (_id: string, options?: any) => {
    state.listOptions = options
    const tasks = state.tasks.filter(t => !options?.statuses?.length || options.statuses.includes(t.status))
    return options?.limit === -1 ? tasks : tasks.slice(0, options?.limit ?? 200)
  },
  updateTask: (id: string, patch: any) => {
    state.report = patch.report
    return { ...state.tasks.find(t => t.id === id), ...patch }
  },
}))
vi.mock("../runner", () => ({
  projectTaskRunner: {
    onReportSubmitted: vi.fn(),
    queueInfo: vi.fn(async () => null),
    slotsFor: vi.fn(async () => ({ project: { running: 0, queued: 0, limit: 8, free: 8 }, engines: [] })),
  },
}))
vi.mock("../execution-view", () => ({
  getTaskExecutionView: (task: any) => state.rows.find(t => t.id === task.id) ?? task,
  getTaskExecutionViews: (tasks: any[]) => tasks.map(task => state.rows.find(t => t.id === task.id) ?? task),
}))

vi.mock("../../structure/tool-run", async (original) => ({
  ...(await original<typeof import("../../structure/tool-run")>()),
  resolveChatInfo: (id: string) => id === "schema-chat" ? { projectId: "project", root: "/p", projectPath: "/p" } : id === "schema-worktree" ? { projectId: "project", root: "/w", projectPath: "/p" } : null,
  isEnabledFor: (id: string) => id === "project",
}))

import { createChildDesignAcpTools, createChildDesignMcpServer, createProjectAcpTools, createProjectMcpServer, runProjectTasksTool, schemaToolRole, runTaskReportTool } from "../tools"
import { buildOrchestratorContext, buildProjectTurnContext } from "../context"
import { projectTaskRunner } from "../runner"

beforeEach(() => {
  state.tasks = [{ id: "task", orchestratorChatId: "project-chat", taskChatId: "task-chat", taskSubChatId: "sub", title: "Task", scopePaths: [], status: "done", provider: "codex", model: "old", report: { status: "completed", summary: "Yesterday" } }]
  state.rows = [{ ...state.tasks[0], status: "running", provider: "claude-code", model: "opus", report: null, previousReport: state.tasks[0].report, execution: { currentRunId: "current-run", activeRunIds: ["current-run", "child"], reportIsCurrent: false } }]
  state.report = null
  state.runs = {}
  state.active = { id: "current-run", chatId: "task-chat", subChatId: "sub" }
  state.listOptions = null
  state.closing = null
  vi.mocked(projectTaskRunner.onReportSubmitted).mockClear()
})

describe("a report of a task that claimed a design screen", () => {
  const blocked = { ok: false, error: "You claimed screen:web/a and cannot report completed while it has 1 blocking design violation", violations: [], screens: ["screen:web/a"] }

  it("«completed» is refused with the violations and stores nothing; partial and blocked still go through", async () => {
    state.closing = blocked
    const refused: any = await runTaskReportTool({ status: "completed", summary: "Done" }, { chatId: "task-chat", subChatId: "sub" })
    expect(refused).toMatchObject({ ok: false, screens: ["screen:web/a"] })
    expect(state.report).toBeNull()
    expect(projectTaskRunner.onReportSubmitted).not.toHaveBeenCalled()
    const partial: any = await runTaskReportTool({ status: "partial", summary: "Stopped: violations remain" }, { chatId: "task-chat", subChatId: "sub" })
    expect(partial.ok).toBe(true)
    expect(state.report).toMatchObject({ status: "partial" })
  })

  it("«completed» is recorded when the claimed screen has no blocking violation", async () => {
    const ok: any = await runTaskReportTool({ status: "completed", summary: "Done" }, { chatId: "task-chat", subChatId: "sub" })
    expect(ok).toMatchObject({ ok: true, recorded: true })
  })
})

describe("task report factories keep their original execution capability", () => {
  function current(id: string) {
    state.active = { id, chatId: "task-chat", subChatId: "sub" }
    state.rows[0].execution.currentRunId = id
    state.rows[0].execution.activeRunIds = [id]
  }

  const factories = [
    { name: "ACP", create: (context = { chatId: "task-chat", subChatId: "sub" } as any) => {
      const tools = createProjectAcpTools(context)
      return Promise.resolve((input: any) => tools.task_report.execute(input))
    } },
    { name: "Claude MCP", create: (context = { chatId: "task-chat", subChatId: "sub" } as any) => {
      const pending = createProjectMcpServer(context)
      return pending.then((server: any) => (input: any) => server.tools[0].handler(input))
    } },
  ]

  for (const factory of factories) {
    it(`${factory.name}: an older same-subchat factory cannot report for a newer run`, async () => {
      current("older-run")
      const pending = factory.create()
      // Also cover MCP's await-import boundary: the newer run appears before
      // SDK construction resolves, as well as before the callback executes.
      current("newer-run")
      const report = await pending
      const result = await report({ status: "completed", summary: "Delayed old report", runId: "newer-run" })
      expect(result.isError).toBe(true)
      expect(state.report).toBeNull()
      expect(projectTaskRunner.onReportSubmitted).not.toHaveBeenCalled()
    })

    it(`${factory.name}: a fresh factory stamps its captured run and ignores model-supplied identity`, async () => {
      const report = await factory.create()
      const result = await report({ status: "completed", summary: "Current report", runId: "spoofed" })
      expect(result.isError).not.toBe(true)
      expect(state.report).toMatchObject({ runId: "current-run", generated: false })
      expect(projectTaskRunner.onReportSubmitted).toHaveBeenCalledExactlyOnceWith("task")
    })

    it(`${factory.name}: a factory created without an execution cannot bind a future run`, async () => {
      state.active = null
      const pending = factory.create()
      current("later-run")
      const report = await pending
      const result = await report({ status: "completed", summary: "Unowned report" })
      expect(result.isError).toBe(true)
      expect(state.report).toBeNull()
      expect(projectTaskRunner.onReportSubmitted).not.toHaveBeenCalled()
    })

    it(`${factory.name}: delayed factory creation keeps the originating server run instead of the newer active run`, async () => {
      current("newer-run")
      const report = await factory.create({ chatId: "task-chat", subChatId: "sub", runId: "older-run" })
      const result = await report({ status: "completed", summary: "Delayed factory", runId: "newer-run" })
      expect(result.isError).toBe(true)
      expect(state.report).toBeNull()
      expect(projectTaskRunner.onReportSubmitted).not.toHaveBeenCalled()
    })

    it(`${factory.name}: the originating current server run survives missing active lookup and caller mutation`, async () => {
      state.active = null
      const context = { chatId: "task-chat", subChatId: "sub", runId: "current-run" }
      const pending = factory.create(context)
      context.runId = "mutated-after-creation"
      const report = await pending
      const result = await report({ status: "completed", summary: "Bound server report", runId: "spoofed" })
      expect(result.isError).not.toBe(true)
      expect(state.report).toMatchObject({ runId: "current-run", generated: false })
      expect(projectTaskRunner.onReportSubmitted).toHaveBeenCalledExactlyOnceWith("task")
    })
  }
})

describe("a report after a redirect", () => {
  const newer = () => {
    state.active = { id: "newer-run", chatId: "task-chat", subChatId: "sub" }
    state.rows[0].execution.currentRunId = "newer-run"
    state.rows[0].execution.activeRunIds = ["newer-run"]
  }

  it("from the turn the redirect cancelled is kept as the latest execution's report", async () => {
    newer()
    state.runs["older-run"] = { id: "older-run", chatId: "task-chat", status: "cancelled" }
    const result: any = await runTaskReportTool({ status: "completed", summary: "Before the correction" }, { chatId: "task-chat", subChatId: "sub", runId: "older-run" })
    expect(result.ok).toBe(true)
    expect(state.report).toMatchObject({ summary: "Before the correction", runId: "newer-run", generated: false })
    expect(projectTaskRunner.onReportSubmitted).toHaveBeenCalledOnce()
  })

  it("is still refused from a run that was not cancelled (it finished, failed or is unknown)", async () => {
    newer()
    for (const status of ["completed", "failed", "running"]) {
      state.runs["older-run"] = { id: "older-run", chatId: "task-chat", status }
      const result: any = await runTaskReportTool({ status: "completed", summary: "Old" }, { chatId: "task-chat", subChatId: "sub", runId: "older-run" })
      expect(result.ok).toBe(false)
    }
    state.runs = {}
    expect(((await runTaskReportTool({ status: "completed", summary: "Old" }, { chatId: "task-chat", subChatId: "sub", runId: "older-run" })) as any).ok).toBe(false)
    expect(state.report).toBeNull()
  })

  it("is refused from a cancelled run of another chat, and when no run is executing now", async () => {
    newer()
    state.runs["older-run"] = { id: "older-run", chatId: "elsewhere", status: "cancelled" }
    expect(((await runTaskReportTool({ status: "completed", summary: "Old" }, { chatId: "task-chat", subChatId: "sub", runId: "older-run" })) as any).ok).toBe(false)
    state.runs["older-run"] = { id: "older-run", chatId: "task-chat", status: "cancelled" }
    state.active = null
    expect(((await runTaskReportTool({ status: "completed", summary: "Old" }, { chatId: "task-chat", subChatId: "sub", runId: "older-run" })) as any).ok).toBe(false)
  })

  it("takes the free-text values agents send instead of failing with -32602", async () => {
    const result: any = await runTaskReportTool({
      status: "received", summary: "Done",
      nextSteps: "Ship it",
      tests: [{ command: "npm test", result: "pass (30/30)" }, "lint: ok"],
    }, { chatId: "task-chat", subChatId: "sub" })
    expect(result).toMatchObject({ ok: true, status: "completed" })
    expect(state.report).toMatchObject({ nextSteps: ["Ship it"], tests: [{ command: "npm test", result: "pass" }, { command: "lint: ok", result: "pass" }] })
  })
})

describe("project tools follow actual task execution", () => {
  it("includes a reopened done task when filtering for running tasks", async () => {
    const result: any = await runProjectTasksTool({ action: "list", status: ["running"] }, { chatId: "project-chat" })
    expect(result.tasks).toHaveLength(1)
    expect(result.tasks[0]).toMatchObject({ status: "running", provider: "claude-code", report: null })
  })
  it("excludes that active task from a done-only result", async () => {
    const result: any = await runProjectTasksTool({ action: "list", status: ["done"] }, { chatId: "project-chat" })
    expect(result.tasks).toEqual([])
  })
  it("get exposes current lineage and keeps the prior report explicitly separate", async () => {
    const result: any = await runProjectTasksTool({ action: "get", taskId: "task" }, { chatId: "project-chat" })
    expect(result.task).toMatchObject({ status: "running", report: null, previousReport: { summary: "Yesterday" }, execution: { activeRunIds: ["current-run", "child"] } })
  })
  it("does not expose a task from another orchestrator", async () => {
    state.tasks[0].orchestratorChatId = "other"
    expect(await runProjectTasksTool({ action: "get", taskId: "task" }, { chatId: "project-chat" })).toMatchObject({ ok: false })
  })
  it("stamps a report with the actual current run instead of caller-supplied identity", async () => {
    await runTaskReportTool({ status: "completed", summary: "Now", runId: "spoofed" }, { chatId: "task-chat", subChatId: "sub" })
    expect(state.report).toMatchObject({ summary: "Now", runId: "current-run", generated: false })
  })
  it("does not accept a caller runId when there is no active run", async () => {
    state.active = null
    await runTaskReportTool({ status: "completed", summary: "Now", runId: "spoofed" }, { chatId: "task-chat", subChatId: "sub" })
    expect(state.report.runId).toBeUndefined()
  })
  it("does not attach another chat's run to the report", async () => {
    state.active = { id: "foreign", chatId: "other", subChatId: "sub" }
    await runTaskReportTool({ status: "completed", summary: "Now" }, { chatId: "task-chat", subChatId: "sub" })
    expect(state.report.runId).toBeUndefined()
  })
  it("does not overwrite the newest turn's report with a report from an older tab", async () => {
    state.active = { id: "older-run", chatId: "task-chat", subChatId: "older-sub" }
    const result: any = await runTaskReportTool({ status: "completed", summary: "Old tab" }, { chatId: "task-chat", subChatId: "older-sub" })
    expect(result.ok).toBe(false)
    expect(state.report).toBeNull()
  })
  it("does not lose an older active task behind more than 200 recent done tasks", async () => {
    state.tasks.unshift(...Array.from({ length: 220 }, (_, i) => ({ ...state.tasks[0], id: `done-${i}` })))
    const result: any = await runProjectTasksTool({ action: "list", status: ["running"] }, { chatId: "project-chat" })
    expect(result.tasks.map((task: any) => task.id)).toEqual(["task"])
  })
  it("the agent's initial task ledger also uses the current execution", async () => {
    const context = await buildOrchestratorContext("project-chat")
    expect(context).toContain('[running] "Task"')
    expect(context).not.toContain("Yesterday")
  })
  it("the refresh a resumed agent session gets: guide and current ledger, without the project map and files", async () => {
    const context = await buildProjectTurnContext("project-chat")
    expect(context).toContain("You are the project's main agent")
    expect(context).toContain('[running] "Task"')
    expect(context).not.toContain("# Project map")
    expect(context).not.toContain("# Project\n")
  })
})

describe("memory tools for coding chats", () => {
  it("gives an ordinary chat memory_graph and evo_memory on ACP and compatible endpoints, read-only", async () => {
    const tools = createProjectAcpTools({ chatId: "plain-chat" })
    expect(Object.keys(tools)).toEqual(expect.arrayContaining(["memory_graph", "evo_memory"]))
    // Writes are refused before any memory handler runs.
    expect(await tools.memory_graph.execute({ action: "delete_node", nodeId: "person" })).toMatchObject({ isError: true })
    expect(await tools.evo_memory.execute({ action: "record", task: "t", lesson: "l" })).toMatchObject({ isError: true })
  })
})

describe("the «Схема» tools in an ordinary project chat", () => {
  it("are there when the project's toggle is on, on both transports", async () => {
    expect(Object.keys(createProjectAcpTools({ chatId: "schema-chat" }))).toEqual(expect.arrayContaining(["structure", "design", "canvas"]))
    const server = await createProjectMcpServer({ chatId: "schema-chat" }) as unknown as { tools: { name: string }[] }
    expect(server.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["structure", "design", "canvas"]))
    expect(server.tools.map((t) => t.name)).not.toContain("project_tasks")
    expect(Object.keys(createProjectAcpTools({ chatId: "plain-chat" }))).not.toContain("design")
  })
  it("a Task child gets the map, the design system and the canvas of its parent's chat, and nothing else", async () => {
    const own = ["structure", "design", "canvas"]
    expect(Object.keys(createChildDesignAcpTools({ chatId: "schema-chat", runId: "child" }))).toEqual(own)
    const server = await createChildDesignMcpServer({ chatId: "schema-chat", runId: "child" }) as unknown as { name: string; tools: { name: string }[] }
    expect(server.name).toBe("gora-project")
    expect(server.tools.map((t) => t.name)).toEqual(own)
    expect(createChildDesignAcpTools({ chatId: "plain-chat" })).toEqual({})
    expect(await createChildDesignMcpServer({ chatId: "plain-chat" })).toBeNull()
  })
  it("carry the orchestrator's actions in the project folder and a task's in a working copy", () => {
    expect(schemaToolRole("schema-chat", null)).toBe("orchestrator")
    expect(schemaToolRole("schema-worktree", null)).toBe("task")
    expect(schemaToolRole("schema-chat", "task")).toBe("task")
    expect(schemaToolRole("plain-chat", null)).toBeNull()
  })
})
