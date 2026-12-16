/** The board's server-side activity: which chats work or wait for an answer (runs, child runs, project tasks, restricted devices). */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

describe("kanban activity", () => {
  let profileRoot: string
  let db: typeof import("../../db")
  let mod: typeof import("../activity")
  let kanbanRouter: any
  let headless: any
  const sqlite = () => db.getSqlite()
  const NOW = Date.UTC(2026, 10, 26, 12, 0, 0)
  const sec = Math.floor(NOW / 1000)

  const addChat = (id: string, kind = "workspace") => {
    const at = new Date(NOW)
    db.getDatabase().insert(db.chats).values({ id, name: id, projectId: "p", kind, createdAt: at, updatedAt: at } as never).run()
  }
  const addTask = (taskChatId: string, orchestratorChatId: string, status: string) =>
    sqlite()
      .prepare(
        `INSERT INTO project_tasks (id, project_id, orchestrator_chat_id, task_chat_id, title, provider, status, idempotency_key, created_at, updated_at)
         VALUES (?, 'p', ?, ?, 't', 'claude', ?, ?, ?, ?)`,
      )
      .run(`task-${taskChatId}`, orchestratorChatId, taskChatId, status, `k-${taskChatId}`, sec, sec)
  const deps = (runs: Array<{ id: string; chatId: string; parentRunId: string | null }> = [], finished: typeof runs = []) => ({
    activeRuns: () => runs,
    runById: (id: string) => finished.find((run) => run.id === id) ?? null,
    sqlite: () => sqlite(),
  })
  const sorted = (a: { working: string[]; needsInput: string[] }) => ({ working: [...a.working].sort(), needsInput: [...a.needsInput].sort() })

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-kanban-activity-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    mod = await import("../activity")
    const now = new Date(NOW)
    db.getDatabase().insert(db.projects).values({ id: "p", name: "P", path: "/tmp/p", createdAt: now, updatedAt: now }).run()
    const trpcIndex = await import("../../trpc/index")
    headless = trpcIndex.createHeadlessContext("test")
    kanbanRouter = (await import("../../trpc/routers/kanban")).kanbanRouter
  })

  afterAll(() => {
    db.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    sqlite().exec("DELETE FROM project_tasks; DELETE FROM runs; DELETE FROM sub_chats; DELETE FROM chats")
  })

  it("is empty when nothing runs", () => {
    expect(mod.computeKanbanActivity(deps())).toEqual({ working: [], needsInput: [] })
  })

  it("marks the chat of every active run", () => {
    expect(sorted(mod.computeKanbanActivity(deps([{ id: "r1", chatId: "c1", parentRunId: null }])))).toEqual({ working: ["c1"], needsInput: [] })
  })

  it("marks the root parent's chat for a child run, through a chain, with a finished parent read from the table", () => {
    const active = [
      { id: "child", chatId: "sub-chat", parentRunId: "mid" },
      { id: "mid", chatId: "mid-chat", parentRunId: "root" },
    ]
    const finished = [{ id: "root", chatId: "main", parentRunId: null }]
    expect(sorted(mod.computeKanbanActivity(deps(active, finished))).working).toEqual(["main", "mid-chat", "sub-chat"])
  })

  it("keeps the child's own chat when the parent cannot be found", () => {
    expect(mod.computeKanbanActivity(deps([{ id: "c", chatId: "own", parentRunId: "gone" }])).working).toEqual(["own"])
  })

  it("reads project tasks: queued, running and stalled work, needs_input waits, done does not count", () => {
    for (const id of ["o", "t1", "t2", "t3", "t4", "t5"]) addChat(id)
    addTask("t1", "o", "queued")
    addTask("t2", "o", "running")
    addTask("t3", "o", "stalled")
    addTask("t4", "o", "needs_input")
    addTask("t5", "o", "done")
    expect(sorted(mod.computeKanbanActivity(deps()))).toEqual({ working: ["o", "t1", "t2", "t3"], needsInput: ["t4"] })
  })

  it("does not mark the orchestrator chat for stalled or waiting tasks only", () => {
    for (const id of ["o", "t1", "t2"]) addChat(id)
    addTask("t1", "o", "stalled")
    addTask("t2", "o", "needs_input")
    expect(sorted(mod.computeKanbanActivity(deps()))).toEqual({ working: ["t1"], needsInput: ["t2"] })
  })

  it("a task waiting for its own background job is working, not a question for the owner", async () => {
    for (const id of ["o", "t1", "t2"]) addChat(id)
    addTask("t1", "o", "needs_input")
    addTask("t2", "o", "needs_input")
    const { setTaskWaiting } = await import("../../project-orchestrator/attention-marks")
    const until = NOW + 3_600_000
    setTaskWaiting("task-t1", { reason: "build", until, durable: true, since: NOW, wake: { backgroundJob: true } })
    setTaskWaiting("task-t2", { reason: "other task", until, durable: true, since: NOW, wake: { tasks: ["x"] } })
    try {
      expect(sorted(mod.computeKanbanActivity(deps()))).toEqual({ working: ["t1"], needsInput: ["t2"] })
    } finally {
      sqlite().exec("DELETE FROM hub_runtime WHERE key LIKE 'project-task:waiting:%'")
    }
  })

  it("a chat waiting for an answer is not also working", () => {
    for (const id of ["o", "t1"]) addChat(id)
    addTask("t1", "o", "needs_input")
    const result = mod.computeKanbanActivity(deps([{ id: "r", chatId: "t1", parentRunId: null }]))
    expect(result.working).not.toContain("t1")
    expect(result.needsInput).toEqual(["t1"])
  })

  it("the router leaves hub chats out for a restricted device and gives the owner everything", async () => {
    addChat("o")
    addChat("hubby", "hub")
    addChat("plain")
    addTask("hubby", "o", "running")
    addTask("plain", "o", "needs_input")
    const owner = await kanbanRouter.createCaller(headless).activity()
    expect(owner.working.sort()).toEqual(["hubby", "o"])
    const restricted = { ...headless, deviceRoleValue: { preset: "custom" }, devicePermissions: { areas: { hub: "none" } } }
    const seen = await kanbanRouter.createCaller(restricted).activity()
    expect(seen.working).toEqual(["o"])
    expect(seen.needsInput).toEqual(["plain"])
  })
})
