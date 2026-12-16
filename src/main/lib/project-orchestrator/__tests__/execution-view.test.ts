/**
 * Read-only task projections against the durable runs schema. Run with:
 * ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron node_modules/vitest/vitest.mjs \
 *   run src/main/lib/project-orchestrator/__tests__/execution-view.test.ts
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ProjectTaskView, TaskReport } from "../types"

const state = vi.hoisted(() => ({ sqlite: null as Database.Database | null }))
vi.mock("../../db", () => ({ getSqlite: vi.fn(() => {
  if (!state.sqlite) throw new Error("Unexpected profile database access")
  return state.sqlite
}) }))

import { getSqlite } from "../../db"
import { findTaskForRun, getTaskExecutionView, getTaskExecutionViews } from "../execution-view"

const report: TaskReport = {
  status: "completed", summary: "Previous completed turn", filesChanged: [], tests: [], nextSteps: [],
}

function task(overrides: Partial<ProjectTaskView> = {}): ProjectTaskView {
  return {
    id: "task-a", projectId: "project-a", orchestratorChatId: "project-chat-a",
    taskChatId: "task-chat-a", taskSubChatId: "old-task-tab", title: "Task A",
    brief: { objective: "Finish A", inputFiles: [], constraints: [], successCriteria: [] },
    scopePaths: [], dependsOn: [], provider: "codex", model: "old-model", mode: "agent", status: "done",
    report, lastError: "Previous attempt failed", revision: 4, createdAt: 1_000, updatedAt: 100_000,
    startedAt: 10_000, finishedAt: 90_000, lastActivityAt: 100_000, ...overrides,
  }
}

type RunFixture = {
  id: string; chatId?: string; subChatId?: string; target?: string; parentRunId?: string | null
  status?: string; provider?: string; model?: string; acceptedAt?: number; finishedAt?: number | null
  inputJson?: string
}

function insertRun(input: RunFixture) {
  const sqlite = state.sqlite!
  const subChatId = input.subChatId ?? `tab-${input.id}`
  sqlite.prepare("INSERT OR IGNORE INTO sub_chats (id, messages) VALUES (?, ?)")
    .run(subChatId, '[{"role":"user","content":"transcript must stay intact"}]')
  const acceptedAt = input.acceptedAt ?? 200_000
  sqlite.prepare(`INSERT INTO runs
    (id, client_message_id, request_hash, sub_chat_id, chat_id, target, provider, status,
     owner_epoch, input_json, accepted_at, finished_at, created_at, updated_at, parent_run_id)
    VALUES (?, ?, 'fixture', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`)
    .run(input.id, `message-${input.id}`, subChatId, input.chatId ?? "task-chat-a",
      input.target ?? "workspace", input.provider ?? "claude-code", input.status ?? "running",
      input.inputJson ?? JSON.stringify({ runtimeKind: "desktop", input: {
        model: input.model ?? "claude-sonnet-4-6", prompt: "PRIVATE PROMPT: must never leave SQLite",
      } }), acceptedAt, input.finishedAt ?? null, acceptedAt, acceptedAt,
      input.parentRunId ?? null)
}

describe.skipIf(!process.versions.electron)("task execution view (real SQLite)", () => {
  beforeEach(() => {
    state.sqlite = new Database(":memory:")
    state.sqlite.exec("CREATE TABLE sub_chats (id text PRIMARY KEY, messages text NOT NULL)")
    state.sqlite.exec(`CREATE TABLE project_tasks (
      id text PRIMARY KEY, project_id text NOT NULL, orchestrator_chat_id text NOT NULL,
      task_chat_id text NOT NULL, status text NOT NULL, report text
    )`)
    for (const migration of ["0039_durable_runs.sql", "0040_run_lineage.sql", "0044_run_resolved_model.sql"]) {
      state.sqlite.exec(readFileSync(resolve(process.cwd(), "drizzle", migration), "utf8"))
    }
    vi.mocked(getSqlite).mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    state.sqlite?.close()
    state.sqlite = null
  })

  it("shows a new workspace Claude run and child as running over an old done report without writes", () => {
    insertRun({ id: "old-root", provider: "codex", status: "completed", acceptedAt: 10_000, finishedAt: 90_000 })
    insertRun({ id: "new-root", subChatId: "new-task-tab", acceptedAt: 200_000 })
    insertRun({ id: "child", chatId: "child-chat", target: "subagent", parentRunId: "new-root", status: "accepted", acceptedAt: 210_000 })
    state.sqlite!.prepare("INSERT INTO project_tasks VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-a", "project-a", "project-chat-a", "task-chat-a", "done", JSON.stringify(report))
    const source = task()
    const taskBefore = JSON.stringify(source)
    const runsBefore = state.sqlite!.prepare("SELECT * FROM runs ORDER BY id").all()
    const messagesBefore = state.sqlite!.prepare("SELECT * FROM sub_chats ORDER BY id").all()
    const tasksBefore = state.sqlite!.prepare("SELECT * FROM project_tasks ORDER BY id").all()
    state.sqlite!.pragma("query_only = ON")

    const view = getTaskExecutionView(source, state.sqlite!)

    expect(view).toMatchObject({ status: "running", report: null, previousReport: report,
      provider: "claude-code", model: "claude-sonnet-4-6", lastError: null, finishedAt: null,
      execution: { currentRunId: "new-root", activeRunIds: ["new-root", "child"], reportIsCurrent: false,
        provider: "claude-code", model: "claude-sonnet-4-6" } })
    expect(JSON.stringify(source)).toBe(taskBefore)
    expect(state.sqlite!.prepare("SELECT * FROM runs ORDER BY id").all()).toEqual(runsBefore)
    expect(state.sqlite!.prepare("SELECT * FROM sub_chats ORDER BY id").all()).toEqual(messagesBefore)
    expect(state.sqlite!.prepare("SELECT * FROM project_tasks ORDER BY id").all()).toEqual(tasksBefore)
  })

  it("follows recursive descendants across chats after their root completed", () => {
    insertRun({ id: "root", status: "completed", acceptedAt: 200_000, finishedAt: 230_000 })
    insertRun({ id: "child", target: "subagent", chatId: "another-chat", parentRunId: "root", status: "completed", acceptedAt: 210_000, finishedAt: 220_000 })
    insertRun({ id: "grandchild", target: "subagent", chatId: "third-chat", parentRunId: "child", provider: "codex", acceptedAt: 215_000 })

    expect(getTaskExecutionView(task(), state.sqlite!)).toMatchObject({ status: "running", report: null,
      provider: "claude-code", execution: { currentRunId: "root", activeRunIds: ["grandchild"] } })
  })

  it("ignores another project's active roots and unrelated parents in the task chat", () => {
    insertRun({ id: "own-root", status: "completed", acceptedAt: 10_000, finishedAt: 90_000 })
    insertRun({ id: "other-project-root", chatId: "other-project-chat", acceptedAt: 400_000 })
    insertRun({ id: "unrelated-child", chatId: "task-chat-a", target: "subagent", parentRunId: "other-project-root", acceptedAt: 410_000 })
    insertRun({ id: "unrelated-hub", target: "hub", acceptedAt: 420_000 })

    expect(getTaskExecutionView(task(), state.sqlite!)).toMatchObject({ status: "done", report,
      execution: { currentRunId: "own-root", activeRunIds: [], reportIsCurrent: true } })
  })

  it("projects the latest root failure instead of returning an old success", () => {
    insertRun({ id: "old-root", status: "completed", acceptedAt: 10_000, finishedAt: 90_000 })
    insertRun({ id: "failed-root", status: "failed", acceptedAt: 200_000, finishedAt: 240_000 })

    expect(getTaskExecutionView(task(), state.sqlite!)).toMatchObject({ status: "failed", report: null,
      previousReport: report, finishedAt: 240_000, execution: { currentRunId: "failed-root", activeRunIds: [] } })
  })

  it("shows a task that waits for its own background job as running, with no attention and no owner question", () => {
    state.sqlite!.exec("CREATE TABLE hub_runtime (key text PRIMARY KEY, value text)")
    const put = (id: string, wake: object) => state.sqlite!.prepare("INSERT INTO hub_runtime VALUES (?, ?)")
      .run(`project-task:waiting:${id}`, JSON.stringify({ reason: "ждёт сборку", until: Date.now() + 3_600_000, durable: true, since: 1, wake }))
    put("task-a", { backgroundJob: true })
    put("task-b", { tasks: ["task-a"] })
    const parked = (id: string) => task({ id, taskChatId: `chat-${id}`, status: "needs_input", finishedAt: null, report: null, updatedAt: 100_000 })

    const [own, other] = getTaskExecutionViews([parked("task-a"), parked("task-b")], state.sqlite!)

    expect(own).toMatchObject({ status: "running", attention: null, ownJobWait: true, waitingFor: null, pendingQuestions: 0, waiting: { durable: true, wake: { backgroundJob: true } } })
    // a wait for something else keeps its stored state but never raises the owner either
    expect(other).toMatchObject({ status: "needs_input", attention: null, ownJobWait: false })
  })

  it("batches independent task chats in one metadata-only read", () => {
    insertRun({ id: "root-a" })
    insertRun({ id: "root-b", chatId: "task-chat-b", provider: "kimi", model: "kimi-k2.5" })
    const prepare = vi.spyOn(state.sqlite!, "prepare")
    state.sqlite!.pragma("query_only = ON")

    const views = getTaskExecutionViews([task(), task({ id: "task-b", projectId: "project-b", taskChatId: "task-chat-b" })], state.sqlite!)

    expect(views.map(view => ({ id: view.id, provider: view.provider, run: view.execution?.currentRunId })))
      .toEqual([{ id: "task-a", provider: "claude-code", run: "root-a" }, { id: "task-b", provider: "kimi", run: "root-b" }])
    // One lineage read for every task, one read of the open question counts and one of the owner's open questions of all of them, then one prepared tool-step lookup shared by them.
    expect(prepare).toHaveBeenCalledTimes(4)
    expect(String(prepare.mock.calls[1][0])).toContain("task_questions")
    expect(String(prepare.mock.calls[2][0])).toContain("task_questions")
    expect(String(prepare.mock.calls[3][0])).toContain("run_events")
    const statement = prepare.mock.results[0].value as Database.Statement
    expect(statement.reader).toBe(true)
    expect(statement.columns().map(column => column.name).sort()).toEqual([
      "acceptedAt", "backgroundWake", "chatId", "errorText", "finishedAt", "id", "model", "parentRunId", "provider", "resolvedModel", "status", "subChatId", "target", "taskChatId",
    ].sort())
    expect(JSON.stringify(views)).not.toContain("PRIVATE PROMPT")
  })

  it("preserves queued and historical tasks without runs and opens the default database only when needed", () => {
    expect(getTaskExecutionViews([])).toEqual([])
    expect(getSqlite).not.toHaveBeenCalled()
    const queued = task({ status: "queued", report: null, finishedAt: null })
    const views = getTaskExecutionViews([queued, task({ taskChatId: "historic-chat", taskSubChatId: null })])

    expect(views[0]).toMatchObject({ status: "queued", report: null, finishedAt: null,
      execution: { currentRunId: null, activeRunIds: [] } })
    expect(views[1]).toMatchObject({ status: "done", report, finishedAt: 90_000,
      execution: { currentRunId: null, activeRunIds: [], reportIsCurrent: true } })
    expect(getSqlite).toHaveBeenCalledTimes(1)
  })

  it("tolerates malformed input JSON and clears a stale configured model during a live run", () => {
    insertRun({ id: "root", inputJson: "{not valid json" })

    expect(getTaskExecutionView(task(), state.sqlite!)).toMatchObject({ status: "running", model: null,
      execution: { currentRunId: "root", model: null } })
  })

  it("reads the persisted resolved selection model when a root input has no direct model", () => {
    insertRun({ id: "root", inputJson: JSON.stringify({ input: { selection: { model: "resolved/model/high" }, prompt: "private" } }) })

    expect(getTaskExecutionView(task(), state.sqlite!)).toMatchObject({ model: "resolved/model/high",
      execution: { model: "resolved/model/high" } })
  })

  it("finds a task from its workspace root or a descendant in another chat without writes", () => {
    state.sqlite!.prepare("INSERT INTO project_tasks VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-a", "project-a", "project-chat-a", "task-chat-a", "done", JSON.stringify(report))
    insertRun({ id: "root" })
    insertRun({ id: "child", target: "subagent", chatId: "child-chat", parentRunId: "root" })
    insertRun({ id: "grandchild", target: "subagent", chatId: "grandchild-chat", parentRunId: "child" })
    state.sqlite!.pragma("query_only = ON")

    expect(findTaskForRun("root", state.sqlite!)).toEqual({ id: "task-a", projectId: "project-a", orchestratorChatId: "project-chat-a" })
    expect(findTaskForRun("grandchild", state.sqlite!)).toEqual({ id: "task-a", projectId: "project-a", orchestratorChatId: "project-chat-a" })
  })

  it("does not attribute unrelated or missing runs to a task merely because a child shares its chat", () => {
    state.sqlite!.prepare("INSERT INTO project_tasks VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-a", "project-a", "project-chat-a", "task-chat-a", "done", JSON.stringify(report))
    insertRun({ id: "other-root", chatId: "other-project-chat" })
    insertRun({ id: "unrelated-child", target: "subagent", chatId: "task-chat-a", parentRunId: "other-root" })
    insertRun({ id: "hub", target: "hub" })

    expect(findTaskForRun("unrelated-child", state.sqlite!)).toBeNull()
    expect(findTaskForRun("hub", state.sqlite!)).toBeNull()
    expect(findTaskForRun("missing", state.sqlite!)).toBeNull()
  })

  it("names the tool a live task is on (currentStep) and the last tool of a settled one (lastStep)", () => {
    const addTool = (runId: string, seq: number, toolName: string, input: unknown, at: number) =>
      state.sqlite!.prepare("INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, ?, 'tool-input-available', ?, ?)")
        .run(runId, seq, JSON.stringify({ type: "tool-input-available", toolCallId: `c${seq}`, toolName, input }), at)
    insertRun({ id: "live-root", acceptedAt: 200_000 })
    addTool("live-root", 1, "Read", { file_path: "/a/old.ts" }, 201_000)
    addTool("live-root", 2, "Bash", { command: "npm test\nsecond line" }, 202_000)
    state.sqlite!.prepare("INSERT INTO project_tasks VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-a", "project-a", "project-chat-a", "task-chat-a", "running", null)
    const live = getTaskExecutionView(task({ status: "running", report: null }), state.sqlite!)
    expect(live.currentStep).toEqual({ tool: "Bash", label: "npm test", at: 202_000 })
    expect(live.lastStep).toEqual(live.currentStep)

    state.sqlite!.prepare("UPDATE runs SET status = 'completed', finished_at = 203000 WHERE id = 'live-root'").run()
    const settled = getTaskExecutionView(task({ status: "done" }), state.sqlite!)
    expect(settled.currentStep).toBeNull()
    expect(settled.lastStep).toMatchObject({ tool: "Bash", label: "npm test" })
  })
})
